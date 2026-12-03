// Copyright 2026, GuLiN Terminal
// SPDX-License-Identifier: Apache-2.0

/**
 * Cliente de transcripcion de voz compartido por el boton de microfono y por el
 * modo "Manos Libres" (wake word).
 *
 * Antes cada consumidor implementaba su propio camino:
 *  - el boton de microfono usaba el backend local (MiniMax ASR -> Gemini)
 *  - el modo manos libres usaba unicamente OpenAI Whisper desde el navegador
 *
 * Eso hacia que "hablarle a Gulin" fallara cuando el usuario no tiene clave de
 * OpenAI configurada (por ejemplo, solo MiniMax). Ahora ambos caminos usan la
 * misma cadena: backend local (MiniMax -> Gemini -> Whisper) con fallback a
 * Whisper directo en el navegador.
 */

import { globalStore } from "@/app/store/global";
import { getWebServerEndpoint } from "@/util/endpoints";
import { GulinAIModel } from "../gulinai-model";

export interface TranscribeOutcome {
    /** Texto transcrito (vacio si no se detecto voz). */
    text: string;
    /** Proveedor que genero la transcripcion: minimax, gemini, openai-whisper, none. */
    provider: string;
    /** Descripcion del error cuando no se pudo transcribir. */
    error?: string;
    /** Detalle de los proveedores que se intentaron. */
    attempts?: string[];
}

/** Codifica samples float en un WAV PCM16 mono. */
export function encodeWav(samples: Float32Array, sampleRate: number): ArrayBuffer {
    const buffer = new ArrayBuffer(44 + samples.length * 2);
    const view = new DataView(buffer);
    const writeString = (offset: number, str: string) => {
        for (let i = 0; i < str.length; i++) {
            view.setUint8(offset + i, str.charCodeAt(i));
        }
    };
    writeString(0, "RIFF");
    view.setUint32(4, 36 + samples.length * 2, true);
    writeString(8, "WAVE");
    writeString(12, "fmt ");
    view.setUint32(16, 16, true);
    view.setUint16(20, 1, true); // PCM
    view.setUint16(22, 1, true); // mono
    view.setUint32(24, sampleRate, true);
    view.setUint32(28, sampleRate * 2, true);
    view.setUint16(32, 2, true);
    view.setUint16(34, 16, true);
    writeString(36, "data");
    view.setUint32(40, samples.length * 2, true);
    let offset = 44;
    for (let i = 0; i < samples.length; i++) {
        const s = Math.max(-1, Math.min(1, samples[i]));
        view.setInt16(offset, s < 0 ? s * 0x8000 : s * 0x7fff, true);
        offset += 2;
    }
    return buffer;
}

/**
 * Convierte el audio grabado (webm/opus en Chrome) a WAV 16k mono.
 * MiniMax ASR no acepta webm/matroska y el resto de proveedores agradece el PCM simple.
 */
export async function blobToWav16k(blob: Blob): Promise<Blob> {
    const targetRate = 16000;
    try {
        const arrayBuffer = await blob.arrayBuffer();
        const AudioCtx = window.AudioContext || (window as any).webkitAudioContext;
        const decodeCtx = new AudioCtx();
        let decoded: AudioBuffer;
        try {
            decoded = await decodeCtx.decodeAudioData(arrayBuffer.slice(0));
        } finally {
            try {
                await decodeCtx.close();
            } catch (e) {}
        }

        const frames = Math.max(1, Math.ceil(decoded.duration * targetRate));
        const offline = new OfflineAudioContext(1, frames, targetRate);
        const source = offline.createBufferSource();
        source.buffer = decoded;
        source.connect(offline.destination);
        source.start();
        const rendered = await offline.startRendering();
        const pcm = rendered.getChannelData(0);
        return new Blob([encodeWav(pcm, targetRate)], { type: "audio/wav" });
    } catch (e) {
        console.warn("No se pudo convertir el audio a WAV 16k, se envia el original:", e);
        return blob;
    }
}

/** Convierte un Blob a base64 (sin el prefijo data:...). */
export function blobToBase64(blob: Blob): Promise<string> {
    return new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => {
            const result = String(reader.result || "");
            const comma = result.indexOf(",");
            resolve(comma >= 0 ? result.slice(comma + 1) : result);
        };
        reader.onerror = () => reject(reader.error || new Error("no se pudo leer el audio"));
        reader.readAsDataURL(blob);
    });
}

/** Transcribe el audio contra el backend local: MiniMax ASR -> Gemini -> Whisper. */
export async function transcribeViaBackend(audioBase64: string, mimeType: string): Promise<TranscribeOutcome> {
    try {
        const resp = await fetch(`${getWebServerEndpoint()}/gulin/voice-transcribe`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ audioBase64, mimeType }),
        });
        if (!resp.ok) {
            const body = await resp.text().catch(() => "");
            return { text: "", provider: "none", error: `voice-transcribe HTTP ${resp.status}: ${body.slice(0, 200)}` };
        }
        const data = await resp.json();
        if (data?.success && data?.transcript) {
            console.log("Voz transcrita por:", data.provider);
            return {
                text: String(data.transcript).trim(),
                provider: String(data.provider || "backend"),
                attempts: data.attempts || undefined,
            };
        }
        return {
            text: "",
            provider: String(data?.provider || "none"),
            error: String(data?.error || "sin transcripcion"),
            attempts: data?.attempts || undefined,
        };
    } catch (e) {
        return { text: "", provider: "none", error: String(e) };
    }
}

/** Devuelve la API key de OpenAI configurada en el panel de IA (si existe). */
export function getOpenAIApiKey(): string {
    try {
        const aiConfigs = globalStore.get(GulinAIModel.getInstance().aiModeConfigs) || {};
        for (const [k, v] of Object.entries(aiConfigs)) {
            const cfg = v as any;
            if (cfg?.["ai:provider"] === "openai" || k.toLowerCase().includes("openai")) {
                if (cfg?.["ai:apitoken"]) {
                    return String(cfg["ai:apitoken"]);
                }
            }
        }
    } catch (e) {
        console.warn("No se pudo leer la configuracion de IA:", e);
    }
    return "";
}

/** Fallback directo a OpenAI Whisper (acepta webm/mp4 sin convertir). */
export async function transcribeViaWhisper(blob: Blob): Promise<TranscribeOutcome> {
    const openAiKey = getOpenAIApiKey();
    if (!openAiKey) {
        return { text: "", provider: "none", error: "sin OPENAI_API_KEY configurada" };
    }
    try {
        const isWebm = blob.type?.includes("webm") || !blob.type?.includes("mp4");
        const ext = isWebm ? "webm" : "mp4";
        const mime = isWebm ? "audio/webm" : "audio/mp4";
        const formData = new FormData();
        formData.append("file", new Blob([blob], { type: mime }), `audio.${ext}`);
        formData.append("model", "whisper-1");
        formData.append("language", "es");

        const resp = await fetch("https://api.openai.com/v1/audio/transcriptions", {
            method: "POST",
            headers: {
                Authorization: `Bearer ${openAiKey}`,
            },
            body: formData,
        });

        if (!resp.ok) {
            const err = await resp.text().catch(() => "");
            return { text: "", provider: "none", error: `whisper HTTP ${resp.status}: ${err.slice(0, 200)}` };
        }
        const data = await resp.json();
        if (data?.text) {
            return { text: String(data.text).trim(), provider: "openai-whisper" };
        }
        return { text: "", provider: "openai-whisper", error: "whisper devolvio texto vacio" };
    } catch (err) {
        return { text: "", provider: "none", error: String(err) };
    }
}

/**
 * Transcribe un blob de audio usando la cadena completa de proveedores:
 * backend local (MiniMax -> Gemini -> Whisper) y, si no hay texto, Whisper directo.
 */
export async function transcribeAudio(blob: Blob): Promise<TranscribeOutcome> {
    if (!blob || blob.size <= 200) {
        return { text: "", provider: "none", error: "audio vacio" };
    }

    const attempts: string[] = [];
    let lastError = "";

    // 1. Backend local: MiniMax ASR (asr-1.0) -> Gemini -> Whisper.
    //    El audio se convierte a WAV 16k mono porque MiniMax no acepta webm/matroska
    //    (formato que produce Chrome por defecto) y el resto de proveedores lo agradece.
    try {
        const wavBlob = await blobToWav16k(blob);
        const wavBase64 = await blobToBase64(wavBlob);
        const backend = await transcribeViaBackend(wavBase64, wavBlob.type || "audio/wav");
        if (backend.text) {
            return backend;
        }
        lastError = backend.error || "sin transcripcion";
        if (backend.attempts?.length) {
            attempts.push(...backend.attempts);
        }
    } catch (e) {
        console.warn("Fallo transcribiendo via backend:", e);
        lastError = String(e);
    }

    // 2. Fallback a Whisper (OpenAI) solo si el backend local no devolvio texto.
    try {
        const whisper = await transcribeViaWhisper(blob);
        if (whisper.text) {
            return whisper;
        }
        if (whisper.error) {
            attempts.push(`openai-whisper: ${whisper.error}`);
        }
    } catch (e) {
        console.warn("Error conectando con Whisper fallback:", e);
    }

    return { text: "", provider: "none", error: lastError, attempts };
}

/**
 * Detecta transcripciones que no son voz real: alucinaciones clasicas de Whisper,
 * timecodes ("00:00") que devuelve MiniMax con audio en silencio y textos sin letras.
 */
export function isTranscriptHallucination(text: string): boolean {
    if (!text || !text.trim()) return true;
    const lower = text.toLowerCase().trim();
    const hallucinations = [
        "amara.org",
        "amara",
        "subtítulos realizados",
        "subtitulos realizados",
        "subtítulo realizado",
        "subtitulo realizado",
        "comunidad de amara",
        "sous-titres",
        "subtitles by",
        "translated by",
        "thank you for watching",
        "thanks for watching",
        "gracias por ver",
        "suscríbete a mi canal",
        "suscribete a mi canal",
        "suscríbete al canal",
        "suscribete al canal",
        "suscríbete",
        "suscribete",
        "¡suscríbete!",
        "like y suscríbete",
        "hasta la próxima",
        "hasta la proxima",
        "bye bye",
        "mbc 뉴스",
        "un subtítulo",
    ];
    for (const h of hallucinations) {
        if (lower.includes(h)) return true;
    }
    // Timecodes: MiniMax devuelve "00:00" cuando el audio no contiene voz.
    if (/^[\d\s:.,]+$/.test(lower)) return true;
    const alphaNumericOnly = lower.replace(/[^a-záéíóúüñ0-9]/gi, "").trim();
    if (alphaNumericOnly.length < 2) {
        return true;
    }
    return false;
}
