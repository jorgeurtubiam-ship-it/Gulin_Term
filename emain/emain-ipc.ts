// Copyright 2025, Command Line Inc.
// SPDX-License-Identifier: Apache-2.0

import * as electron from "electron";
import { FastAverageColor } from "fast-average-color";
import fs from "fs";
import * as child_process from "node:child_process";
import * as path from "path";
import { PNG } from "pngjs";
import { Readable } from "stream";
import { RpcApi } from "../frontend/app/store/wshclientapi";
import { getWebServerEndpoint } from "../frontend/util/endpoints";
import * as keyutil from "../frontend/util/keyutil";
import { fireAndForget, parseDataUrl } from "../frontend/util/util";
import {
    incrementTermCommandsDurable,
    incrementTermCommandsRemote,
    incrementTermCommandsRun,
    incrementTermCommandsWsl,
} from "./emain-activity";
import { createBuilderWindow, getAllBuilderWindows, getBuilderWindowByWebContentsId } from "./emain-builder";
import { callWithOriginalXdgCurrentDesktopAsync, unamePlatform } from "./emain-platform";
import { getGulinTabViewByWebContentsId } from "./emain-tabview";
import { handleCtrlShiftState } from "./emain-util";
import { getGulinVersion } from "./emain-gulinsrv";
import { createNewGulinWindow, focusedGulinWindow, getGulinWindowByWebContentsId } from "./emain-window";
import { ElectronWshClient } from "./emain-wsh";

const electronApp = electron.app;

let webviewFocusId: number = null;
let webviewKeys: string[] = [];

export function openBuilderWindow(appId?: string) {
    const normalizedAppId = appId || "";
    const existingBuilderWindows = getAllBuilderWindows();
    const existingWindow = existingBuilderWindows.find((win) => win.builderAppId === normalizedAppId);
    if (existingWindow) {
        existingWindow.focus();
        return;
    }
    fireAndForget(() => createBuilderWindow(normalizedAppId));
}

type UrlInSessionResult = {
    stream: Readable;
    mimeType: string;
    fileName: string;
};

function getSingleHeaderVal(headers: Record<string, string | string[]>, key: string): string {
    const val = headers[key];
    if (val == null) {
        return null;
    }
    if (Array.isArray(val)) {
        return val[0];
    }
    return val;
}

function cleanMimeType(mimeType: string): string {
    if (mimeType == null) {
        return null;
    }
    const parts = mimeType.split(";");
    return parts[0].trim();
}

function getFileNameFromUrl(url: string): string {
    try {
        const pathname = new URL(url).pathname;
        const filename = pathname.substring(pathname.lastIndexOf("/") + 1);
        return filename;
    } catch (e) {
        return null;
    }
}

function getUrlInSession(session: Electron.Session, url: string): Promise<UrlInSessionResult> {
    return new Promise((resolve, reject) => {
        if (url.startsWith("data:")) {
            try {
                const parsed = parseDataUrl(url);
                const buffer = Buffer.from(parsed.buffer);
                const readable = Readable.from(buffer);
                resolve({ stream: readable, mimeType: parsed.mimeType, fileName: "image" });
            } catch (err) {
                return reject(err);
            }
            return;
        }
        const request = electron.net.request({
            url,
            method: "GET",
            session,
        });
        const readable = new Readable({
            read() {},
        });
        request.on("response", (response) => {
            const statusCode = response.statusCode;
            if (statusCode < 200 || statusCode >= 300) {
                readable.destroy();
                request.abort();
                reject(new Error(`HTTP request failed with status ${statusCode}: ${response.statusMessage || ""}`));
                return;
            }

            const mimeType = cleanMimeType(getSingleHeaderVal(response.headers, "content-type"));
            const fileName = getFileNameFromUrl(url) || "image";
            response.on("data", (chunk) => {
                readable.push(chunk);
            });
            response.on("end", () => {
                readable.push(null);
                resolve({ stream: readable, mimeType, fileName });
            });
            response.on("error", (err) => {
                readable.destroy(err);
                reject(err);
            });
        });
        request.on("error", (err) => {
            readable.destroy(err);
            reject(err);
        });
        request.end();
    });
}

function saveImageFileWithNativeDialog(defaultFileName: string, mimeType: string, readStream: Readable) {
    if (defaultFileName == null || defaultFileName == "") {
        defaultFileName = "image";
    }
    const ww = focusedGulinWindow;
    if (ww == null) {
        return;
    }
    const mimeToExtension: { [key: string]: string } = {
        "image/png": "png",
        "image/jpeg": "jpg",
        "image/gif": "gif",
        "image/webp": "webp",
        "image/bmp": "bmp",
        "image/tiff": "tiff",
        "image/heic": "heic",
        "image/svg+xml": "svg",
    };
    function addExtensionIfNeeded(fileName: string, mimeType: string): string {
        const extension = mimeToExtension[mimeType];
        if (!path.extname(fileName) && extension) {
            return `${fileName}.${extension}`;
        }
        return fileName;
    }
    defaultFileName = addExtensionIfNeeded(defaultFileName, mimeType);
    electron.dialog
        .showSaveDialog(ww, {
            title: "Save Image",
            defaultPath: defaultFileName,
            filters: [{ name: "Images", extensions: ["png", "jpg", "jpeg", "gif", "webp", "bmp", "tiff", "heic"] }],
        })
        .then((file) => {
            if (file.canceled) {
                return;
            }
            const writeStream = fs.createWriteStream(file.filePath);
            readStream.pipe(writeStream);
            writeStream.on("finish", () => {
                console.log("saved file", file.filePath);
            });
            writeStream.on("error", (err) => {
                console.log("error saving file (writeStream)", err);
                readStream.destroy();
            });
            readStream.on("error", (err) => {
                console.error("error saving file (readStream)", err);
                writeStream.destroy();
            });
        })
        .catch((err) => {
            console.log("error trying to save file", err);
        });
}

export function initIpcHandlers() {
    electron.ipcMain.on("open-external", (event, url) => {
        if (url && typeof url === "string") {
            fireAndForget(() =>
                callWithOriginalXdgCurrentDesktopAsync(() =>
                    electron.shell.openExternal(url).catch((err) => {
                        console.error(`Failed to open URL ${url}:`, err);
                    })
                )
            );
        } else {
            console.error("Invalid URL received in open-external event:", url);
        }
    });

    electron.ipcMain.on("webview-image-contextmenu", (event: electron.IpcMainEvent, payload: { src: string }) => {
        const menu = new electron.Menu();
        const win = getGulinWindowByWebContentsId(event.sender.hostWebContents.id);
        if (win == null) {
            return;
        }
        menu.append(
            new electron.MenuItem({
                label: "Save Image",
                click: () => {
                    const resultP = getUrlInSession(event.sender.session, payload.src);
                    resultP
                        .then((result) => {
                            saveImageFileWithNativeDialog(result.fileName, result.mimeType, result.stream);
                        })
                        .catch((e) => {
                            console.log("error getting image", e);
                        });
                },
            })
        );
        menu.popup();
    });

    electron.ipcMain.on("download", (event, payload) => {
        const baseName = encodeURIComponent(path.basename(payload.filePath));
        const streamingUrl =
            getWebServerEndpoint() + "/gulin/stream-file/" + baseName + "?path=" + encodeURIComponent(payload.filePath);
        event.sender.downloadURL(streamingUrl);
    });

    electron.ipcMain.on("get-cursor-point", (event) => {
        const tabView = getGulinTabViewByWebContentsId(event.sender.id);
        if (tabView == null) {
            event.returnValue = null;
            return;
        }
        const screenPoint = electron.screen.getCursorScreenPoint();
        const windowRect = tabView.getBounds();
        const retVal: Electron.Point = {
            x: screenPoint.x - windowRect.x,
            y: screenPoint.y - windowRect.y,
        };
        event.returnValue = retVal;
    });

    electron.ipcMain.handle("capture-screenshot", async (event, rect) => {
        const tabView = getGulinTabViewByWebContentsId(event.sender.id);
        if (!tabView) {
            throw new Error("No tab view found for the given webContents id");
        }
        const image = await tabView.webContents.capturePage(rect);
        const base64String = image.toPNG().toString("base64");
        return `data:image/png;base64,${base64String}`;
    });

    // Browser Agent: Captura solo el webview para enviárselo a la IA
    electron.ipcMain.handle("webview-capture-page", async (event, webContentsId: number) => {
        try {
            const wc = electron.webContents.fromId(webContentsId);
            if (!wc) throw new Error(`No webContents found for id: ${webContentsId}`);
            const image = await wc.capturePage();
            const base64String = image.toPNG().toString("base64");
            return `data:image/png;base64,${base64String}`;
        } catch (e) {
            console.error("webview-capture-page error:", e);
            throw e;
        }
    });

    // Browser Agent: Envía eventos de mouse y teclado al webview
    electron.ipcMain.handle(
        "webview-send-input",
        async (event, webContentsId: number, inputEvent: Electron.MouseInputEvent | Electron.KeyboardInputEvent | Electron.MouseWheelInputEvent) => {
            try {
                const wc = electron.webContents.fromId(webContentsId);
                if (!wc) throw new Error(`No webContents found for id: ${webContentsId}`);
                wc.sendInputEvent(inputEvent as any);
                return true;
            } catch (e) {
                console.error("webview-send-input error:", e);
                throw e;
            }
        }
    );

    // ─── Download Manager ─────────────────────────────────────────────────────
    // Map to track active downloads by tab webContentsId
    const downloadListeners = new Map<number, boolean>();

    electron.ipcMain.on("webview-enable-downloads", (event, webContentsId: number) => {
        if (downloadListeners.has(webContentsId)) return;
        const wc = electron.webContents.fromId(webContentsId);
        if (!wc) return;
        downloadListeners.set(webContentsId, true);
        wc.session.on("will-download", (dlEvent, item) => {
            const downloadId = `dl-${Date.now()}-${Math.random().toString(36).slice(2)}`;
            const senderWc = event.sender;
            senderWc.send("download-started", {
                id: downloadId,
                filename: item.getFilename(),
                url: item.getURL(),
                totalBytes: item.getTotalBytes(),
                state: "progressing",
                startTime: Date.now(),
            });
            item.on("updated", (_e, state) => {
                senderWc.send("download-updated", {
                    id: downloadId,
                    receivedBytes: item.getReceivedBytes(),
                    totalBytes: item.getTotalBytes(),
                    state,
                });
            });
            item.once("done", (_e, state) => {
                senderWc.send("download-done", {
                    id: downloadId,
                    state,
                    savePath: item.getSavePath(),
                    receivedBytes: item.getReceivedBytes(),
                    totalBytes: item.getTotalBytes(),
                });
            });
        });
    });

    electron.ipcMain.on("open-download-file", (event, filePath: string) => {
        fireAndForget(() => electron.shell.openPath(filePath));
    });

    electron.ipcMain.on("show-download-in-finder", (event, filePath: string) => {
        electron.shell.showItemInFolder(filePath);
    });

    // ─── Ad Blocker ───────────────────────────────────────────────────────────
    let adBlockEnabled = false;
    const AD_DOMAINS = [
        "doubleclick.net", "googlesyndication.com", "adnxs.com", "amazon-adsystem.com",
        "googletagmanager.com", "google-analytics.com", "analytics.google.com",
        "outbrain.com", "taboola.com", "criteo.com", "pubmatic.com", "openx.net",
        "rubiconproject.com", "moatads.com", "hotjar.com", "mouseflow.com",
        "scorecardresearch.com", "quantserve.com", "quantcast.com",
        "adobedtm.com", "omtrdc.net", "2mdn.net", "adform.net", "adroll.com",
        "adsrvr.org", "advertising.com", "adtechus.com", "aol.com", "appnexus.com",
        "bidswitch.net", "bluekai.com", "casalemedia.com", "chartbeat.com",
        "cmcore.com", "connexity.net", "convertro.com", "demdex.net",
        "dotomi.com", "exelator.com", "exponential.com", "eyeota.net",
        "facebook.com/tr", "flashtalking.com", "gumgum.com", "iponweb.net",
        "lijit.com", "liveintent.com", "liveramp.com", "lotame.com",
        "mathtag.com", "media.net", "mediaplex.com", "mopub.com",
        "mxptint.net", "narrative.io", "nexac.com", "ntv.io",
        "optimizely.com", "pardot.com", "pixel.facebook.com", "platform.twitter.com",
        "rfihub.net", "rlcdn.com", "rokt.com", "serving-sys.com",
        "shareaholic.com", "sharethrough.com", "simpli.fi", "sizmek.com",
        "skimresources.com", "smartadserver.com", "sojern.com", "sovrn.com",
        "spotxchange.com", "staticice.com.au", "tapad.com", "teads.tv",
        "tiqcdn.com", "tremormedia.com", "tribalfusion.com", "trustarc.com",
        "turn.com", "undertone.com", "vertamedia.com", "videologygroup.com",
        "w55c.net", "wdgserv.com", "xaxis.com", "yieldr.com", "zendesk.com",
        "addthis.com", "adf.ly", "clicksor.com", "contextweb.com",
    ];

    electron.ipcMain.handle("toggle-adblock", async (event, enabled: boolean) => {
        adBlockEnabled = enabled;
        const tabView = getGulinTabViewByWebContentsId(event.sender.id);
        if (!tabView) return false;
        const session = tabView.webContents.session;
        if (enabled) {
            session.webRequest.onBeforeRequest({ urls: ["*://*/*"] }, (details, callback) => {
                if (!adBlockEnabled) { callback({}); return; }
                try {
                    const hostname = new URL(details.url).hostname;
                    const blocked = AD_DOMAINS.some(d => hostname === d || hostname.endsWith("." + d));
                    callback(blocked ? { cancel: true } : {});
                } catch {
                    callback({});
                }
            });
        } else {
            session.webRequest.onBeforeRequest(null);
        }
        return true;
    });

    // ─── Session Save/Restore ─────────────────────────────────────────────────
    electron.ipcMain.handle("save-web-session", async (event, sessionData: object) => {
        try {
            const dataDir = electronApp.getPath("userData");
            const sessionFile = path.join(dataDir, "web-session.json");
            fs.writeFileSync(sessionFile, JSON.stringify(sessionData, null, 2), "utf-8");
            return true;
        } catch (e) {
            console.error("save-web-session error:", e);
            return false;
        }
    });

    electron.ipcMain.handle("load-web-session", async (event) => {
        try {
            const dataDir = electronApp.getPath("userData");
            const sessionFile = path.join(dataDir, "web-session.json");
            if (!fs.existsSync(sessionFile)) return null;
            const content = fs.readFileSync(sessionFile, "utf-8");
            return JSON.parse(content);
        } catch (e) {
            console.error("load-web-session error:", e);
            return null;
        }
    });

    // ─── Picture-in-Picture ───────────────────────────────────────────────────
    electron.ipcMain.handle("webview-pip", async (event, webContentsId: number, videoUrl: string) => {
        try {
            const wc = electron.webContents.fromId(webContentsId);
            if (!wc) return false;
            // Trigger browser-native PiP via JS
            await wc.executeJavaScript(`
                (async function() {
                    const video = document.querySelector('video');
                    if (video && document.pictureInPictureEnabled) {
                        if (document.pictureInPictureElement) {
                            await document.exitPictureInPicture();
                        } else {
                            await video.requestPictureInPicture();
                        }
                        return true;
                    }
                    return false;
                })()
            `);
            return true;
        } catch (e) {
            console.error("webview-pip error:", e);
            return false;
        }
    });

    // ========================================================================
    // W3C WebMCP (Web Model Context Protocol) Handlers
    // ========================================================================
    electron.ipcMain.handle("webmcp-get-tools", async (_event, webContentsId: number) => {
        try {
            const wc = electron.webContents.fromId(webContentsId);
            if (!wc) return [];
            const tools = await wc.executeJavaScript(`document.modelContext?.getTools() || []`);
            return tools;
        } catch (e) {
            console.error("webmcp-get-tools error:", e);
            return [];
        }
    });

    electron.ipcMain.handle("webmcp-execute-tool", async (_event, webContentsId: number, toolName: string, params: any) => {
        try {
            const wc = electron.webContents.fromId(webContentsId);
            if (!wc) throw new Error("Webview not found");
            const script = `document.modelContext.executeTool(${JSON.stringify(toolName)}, ${JSON.stringify(params || {})})`;
            return await wc.executeJavaScript(script);
        } catch (e: any) {
            console.error("webmcp-execute-tool error:", e);
            throw new Error(`WebMCP execution error: ${e?.message || e}`);
        }
    });

    electron.ipcMain.on("get-env", (event, varName) => {
        event.returnValue = process.env[varName] ?? null;
    });

    electron.ipcMain.on("get-about-modal-details", (event) => {
        event.returnValue = getGulinVersion() as AboutModalDetails;
    });

    electron.ipcMain.on("get-zoom-factor", (event) => {
        event.returnValue = event.sender.getZoomFactor();
    });

    const hasBeforeInputRegisteredMap = new Map<number, boolean>();

    electron.ipcMain.on("webview-focus", (event: Electron.IpcMainEvent, focusedId: number) => {
        webviewFocusId = focusedId;
        console.log("webview-focus", focusedId);
        if (focusedId == null) {
            return;
        }
        const parentWc = event.sender;
        const webviewWc = electron.webContents.fromId(focusedId);
        if (webviewWc == null) {
            webviewFocusId = null;
            return;
        }
        if (!hasBeforeInputRegisteredMap.get(focusedId)) {
            hasBeforeInputRegisteredMap.set(focusedId, true);
            webviewWc.on("before-input-event", (e, input) => {
                let gulinEvent = keyutil.adaptFromElectronKeyEvent(input);
                handleCtrlShiftState(parentWc, gulinEvent);
                if (webviewFocusId != focusedId) {
                    return;
                }
                if (input.type != "keyDown") {
                    return;
                }
                for (let keyDesc of webviewKeys) {
                    if (keyutil.checkKeyPressed(gulinEvent, keyDesc)) {
                        e.preventDefault();
                        parentWc.send("reinject-key", gulinEvent);
                        console.log("webview reinject-key", keyDesc);
                        return;
                    }
                }
            });
            webviewWc.on("destroyed", () => {
                hasBeforeInputRegisteredMap.delete(focusedId);
            });
        }
    });

    electron.ipcMain.on("register-global-webview-keys", (event, keys: string[]) => {
        webviewKeys = keys ?? [];
    });

    electron.ipcMain.on("set-keyboard-chord-mode", (event) => {
        event.returnValue = null;
        const tabView = getGulinTabViewByWebContentsId(event.sender.id);
        tabView?.setKeyboardChordMode(true);
    });

    const fac = new FastAverageColor();
    electron.ipcMain.on("update-window-controls-overlay", async (event, rect: Dimensions) => {
        if (unamePlatform === "darwin") return;
        try {
            const fullConfig = await RpcApi.GetFullConfigCommand(ElectronWshClient);
            if (fullConfig?.settings?.["window:nativetitlebar"] && unamePlatform !== "win32") return;

            const zoomFactor = event.sender.getZoomFactor();
            const electronRect: Electron.Rectangle = {
                x: rect.left * zoomFactor,
                y: rect.top * zoomFactor,
                height: rect.height * zoomFactor,
                width: rect.width * zoomFactor,
            };
            const overlay = await event.sender.capturePage(electronRect);
            const overlayBuffer = overlay.toPNG();
            const png = PNG.sync.read(overlayBuffer);
            const color = fac.prepareResult(fac.getColorFromArray4(png.data));
            const ww = getGulinWindowByWebContentsId(event.sender.id);
            ww.setTitleBarOverlay({
                color: unamePlatform === "linux" ? color.rgba : "#00000000",
                symbolColor: color.isDark ? "white" : "black",
            });
        } catch (e) {
            console.error("Error updating window controls overlay:", e);
        }
    });

    electron.ipcMain.on("quicklook", (event, filePath: string) => {
        if (unamePlatform !== "darwin") return;
        child_process.execFile("/usr/bin/qlmanage", ["-p", filePath], (error, stdout, stderr) => {
            if (error) {
                console.error(`Error opening Quick Look: ${error}`);
            }
        });
    });

    electron.ipcMain.handle("clear-webview-storage", async (event, webContentsId: number) => {
        try {
            const wc = electron.webContents.fromId(webContentsId);
            if (wc && wc.session) {
                await wc.session.clearStorageData();
                console.log("Cleared cookies and storage for webContentsId:", webContentsId);
            }
        } catch (e) {
            console.error("Failed to clear cookies and storage:", e);
            throw e;
        }
    });

    electron.ipcMain.on("open-native-path", (event, filePath: string) => {
        console.log("open-native-path", filePath);
        filePath = filePath.replace("~", electronApp.getPath("home"));
        fireAndForget(() =>
            callWithOriginalXdgCurrentDesktopAsync(() =>
                electron.shell.openPath(filePath).then((excuse) => {
                    if (excuse) console.error(`Failed to open ${filePath} in native application: ${excuse}`);
                })
            )
        );
    });

    electron.ipcMain.on("set-window-init-status", (event, status: "ready" | "gulin-ready") => {
        const tabView = getGulinTabViewByWebContentsId(event.sender.id);
        if (tabView != null && tabView.initResolve != null) {
            if (status === "ready") {
                tabView.initResolve();
                if (tabView.savedInitOpts) {
                    console.log("savedInitOpts calling gulin-init", tabView.gulinTabId);
                    tabView.webContents.send("gulin-init", tabView.savedInitOpts);
                }
            } else if (status === "gulin-ready") {
                tabView.gulinReadyResolve();
            }
            return;
        }

        const builderWindow = getBuilderWindowByWebContentsId(event.sender.id);
        if (builderWindow != null) {
            if (status === "ready") {
                if (builderWindow.savedInitOpts) {
                    console.log("savedInitOpts calling builder-init", builderWindow.savedInitOpts.builderId);
                    builderWindow.webContents.send("builder-init", builderWindow.savedInitOpts);
                }
            }
            return;
        }

        console.log("set-window-init-status: no window found for webContentsId", event.sender.id);
    });

    electron.ipcMain.on("fe-log", (event, logStr: string) => {
        console.log("fe-log", logStr);
    });

    electron.ipcMain.on(
        "increment-term-commands",
        (event, opts?: { isRemote?: boolean; isWsl?: boolean; isDurable?: boolean }) => {
            incrementTermCommandsRun();
            if (opts?.isRemote) {
                incrementTermCommandsRemote();
            }
            if (opts?.isWsl) {
                incrementTermCommandsWsl();
            }
            if (opts?.isDurable) {
                incrementTermCommandsDurable();
            }
        }
    );

    electron.ipcMain.on("native-paste", (event) => {
        event.sender.paste();
    });

    electron.ipcMain.on("open-builder", (event, appId?: string) => {
        openBuilderWindow(appId);
    });

    electron.ipcMain.on("set-builder-window-appid", (event, appId: string) => {
        const bw = getBuilderWindowByWebContentsId(event.sender.id);
        if (bw == null) {
            return;
        }
        bw.builderAppId = appId;
        console.log("set-builder-window-appid", bw.builderId, appId);
    });

    electron.ipcMain.on("open-new-window", () => fireAndForget(createNewGulinWindow));

    electron.ipcMain.on("close-builder-window", async (event) => {
        const bw = getBuilderWindowByWebContentsId(event.sender.id);
        if (bw == null) {
            return;
        }
        const builderId = bw.builderId;
        if (builderId) {
            try {
                await RpcApi.SetRTInfoCommand(ElectronWshClient, {
                    oref: `builder:${builderId}`,
                    data: {} as ObjRTInfo,
                    delete: true,
                });
            } catch (e) {
                console.error("Error deleting builder rtinfo:", e);
            }
        }
        bw.destroy();
    });

    electron.ipcMain.on("do-refresh", (event) => {
        event.sender.reloadIgnoringCache();
    });

    electron.ipcMain.handle("save-text-file", async (event, fileName: string, content: string) => {
        const ww = focusedGulinWindow;
        if (ww == null) {
            return false;
        }
        const result = await electron.dialog.showSaveDialog(ww, {
            title: "Save Scrollback",
            defaultPath: fileName || "session.log",
            filters: [{ name: "Text Files", extensions: ["txt", "log"] }],
        });
        if (result.canceled || !result.filePath) {
            return false;
        }
        try {
            await fs.promises.writeFile(result.filePath, content, "utf-8");
            console.log("saved scrollback to", result.filePath);
            return true;
        } catch (err) {
            console.error("error saving scrollback file", err);
            return false;
        }
    });

    electron.ipcMain.handle("read-text-file", async (event, filePath: string) => {
        try {
            const content = await fs.promises.readFile(filePath, "utf-8");
            return { success: true, content };
        } catch (err: any) {
            return { success: false, error: err.message };
        }
    });

    electron.ipcMain.handle("open-file-dialog", async (event, options?: { filters?: electron.FileFilter[]; title?: string }) => {
        const ww = focusedGulinWindow;
        const result = await electron.dialog.showOpenDialog(ww, {
            title: options?.title || "Open File",
            properties: ["openFile"],
            filters: options?.filters || [
                { name: "HTML & Web Files", extensions: ["html", "htm", "xhtml", "svg", "xml", "mhtml"] },
                { name: "All Files", extensions: ["*"] },
            ],
        });
        if (result.canceled || !result.filePaths || result.filePaths.length === 0) {
            return null;
        }
        return result.filePaths[0];
    });

    electron.ipcMain.handle("write-text-file", async (event, filePath: string, content: string) => {
        try {
            await fs.promises.writeFile(filePath, content, "utf-8");
            return { success: true };
        } catch (err: any) {
            console.error("error writing file", err);
            return { success: false, error: err.message };
        }
    });

    electron.ipcMain.handle("fetch-api", async (event, url: string, options: any) => {
        try {
            const resp = await fetch(url, options);
            const headers: Record<string, string> = {};
            resp.headers.forEach((value, key) => {
                headers[key] = value;
            });
            const text = await resp.text();
            return {
                ok: resp.ok,
                status: resp.status,
                statusText: resp.statusText,
                headers,
                text
            };
        } catch (err: any) {
            return { error: err.message };
        }
    });

    electron.ipcMain.handle(
        "gulin-voice-transcribe-local",
        async (event, { audioBase64, mimeType }: { audioBase64: string; mimeType: string }) => {
            try {
                if (!audioBase64) {
                    return { success: false, error: "No se recibió audio" };
                }

                const ext = mimeType?.includes("wav") ? "wav" : mimeType?.includes("mp4") ? "mp4" : "webm";
                const tempFilePath = path.join(electron.app.getPath("temp"), `gulin_speech_${Date.now()}.${ext}`);
                const buffer = Buffer.from(audioBase64, "base64");
                await fs.promises.writeFile(tempFilePath, buffer);

                // Un binario CLI no puede obtener la autorizacion de reconocimiento de voz
                // de macOS (SFSpeechRecognizer queda en .notDetermined y la tarea nunca
                // devuelve), por eso este camino es experimental y el flujo principal usa
                // MiniMax ASR / Gemini desde /gulin/voice-transcribe.
                const possibleBinPaths = [
                    path.resolve(__dirname, "../../bin/gulin-transcribe"),
                    path.resolve(process.cwd(), "bin/gulin-transcribe"),
                ];

                const binPath = possibleBinPaths.find((p) => fs.existsSync(p));
                if (!binPath) {
                    return { success: false, error: "Binario gulin-transcribe no encontrado en tu Mac" };
                }

                return new Promise((resolve) => {
                    child_process.execFile(binPath, [tempFilePath], { timeout: 3000 }, (error, stdout, stderr) => {
                        try {
                            fs.unlinkSync(tempFilePath);
                        } catch (e) {}

                        if (error) {
                            return resolve({ success: false, error: error.message || stderr });
                        }

                        try {
                            const parsed = JSON.parse(stdout.trim());
                            return resolve(parsed);
                        } catch (e) {
                            return resolve({ success: true, transcript: stdout.trim() });
                        }
                    });
                });
            } catch (err: any) {
                return { success: false, error: err.message };
            }
        }
    );

    let currentSayProcess: child_process.ChildProcess | null = null;

    electron.ipcMain.handle("gulin-native-tts-say", async (event, text: string) => {
        try {
            if (!text || !text.trim()) return false;

            if (currentSayProcess) {
                try {
                    currentSayProcess.kill();
                } catch (e) {}
                currentSayProcess = null;
            }

            if (process.platform === "darwin") {
                currentSayProcess = child_process.spawn("/usr/bin/say", [text.trim()], {
                    stdio: "ignore",
                });
                currentSayProcess.on("exit", () => {
                    currentSayProcess = null;
                });
                return true;
            }
            return false;
        } catch (err: any) {
            console.error("Error en native TTS say:", err);
            return false;
        }
    });

    electron.ipcMain.handle("gulin-native-tts-stop", async () => {
        try {
            if (currentSayProcess) {
                try {
                    currentSayProcess.kill();
                } catch (e) {}
                currentSayProcess = null;
            }
            if (process.platform === "darwin") {
                try {
                    child_process.exec("killall say");
                } catch (e) {}
            }
            return true;
        } catch (err: any) {
            return false;
        }
    });
}
