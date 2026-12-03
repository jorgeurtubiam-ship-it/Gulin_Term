// Copyright 2025, Command Line Inc.
// SPDX-License-Identifier: Apache-2.0

import { globalStore } from "@/app/store/global";
import { getWebServerEndpoint } from "@/util/endpoints";
import { GulinAIModel } from "../gulinai-model";
import {
    audioLevelAtom,
    finalTranscriptAtom,
    googleAudioModelAtom,
    interimTranscriptAtom,
    isTTSEnabledAtom,
    lastQueryWasVoiceAtom,
    recordingDurationAtom,
    voiceConfigAtom,
    voiceStateAtom,
} from "./voice-atoms";
import { isTranscriptHallucination, transcribeAudio } from "./voice-transcribe-client";

export class VoiceService {
    private static instance: VoiceService | null = null;

    private mediaStream: MediaStream | null = null;
    private mediaRecorder: MediaRecorder | null = null;
    private audioChunks: Blob[] = [];
    private audioContext: AudioContext | null = null;
    private analyser: AnalyserNode | null = null;
    private animationFrameId: number | null = null;
    private timerIntervalId: any = null;
    private recordingStartTime: number = 0;
    private isRecording: boolean = false;
    private onTranscriptReadyCallback: ((text: string) => void) | null = null;

    // Estado del TTS en curso. speakGeneration permite cancelar un speak
    // anterior cuando el usuario interrumpe (incremental y cada speak compara
    // su generacion con la actual para abortar).
    private speakGeneration: number = 0;
    private currentAudio: HTMLAudioElement | null = null;
    private currentUtterance: SpeechSynthesisUtterance | null = null;

    private constructor() {}

    public static getInstance(): VoiceService {
        if (!VoiceService.instance) {
            VoiceService.instance = new VoiceService();
        }
        return VoiceService.instance;
    }

    /**
     * Inicia la captura de audio y análisis de volumen para la onda sonora
     */
    public async startRecording(onTranscriptReady?: (text: string) => void): Promise<boolean> {
        if (this.isRecording) return true;

        this.stopSpeaking();

        this.onTranscriptReadyCallback = onTranscriptReady || null;
        this.audioChunks = [];
        globalStore.set(interimTranscriptAtom, "");
        globalStore.set(finalTranscriptAtom, "");
        globalStore.set(recordingDurationAtom, 0);
        globalStore.set(audioLevelAtom, 0);

        try {
            this.mediaStream = await navigator.mediaDevices.getUserMedia({ audio: true });

            const mimeType = MediaRecorder.isTypeSupported("audio/webm;codecs=opus")
                ? "audio/webm;codecs=opus"
                : MediaRecorder.isTypeSupported("audio/webm")
                ? "audio/webm"
                : "audio/mp4";

            this.mediaRecorder = new MediaRecorder(this.mediaStream, { mimeType });
            this.mediaRecorder.ondataavailable = (e) => {
                if (e.data && e.data.size > 0) {
                    this.audioChunks.push(e.data);
                }
            };
            this.mediaRecorder.start(100);

            // Iniciar analizador Web Audio API para animación de ondas en vivo
            const AudioContextClass = window.AudioContext || (window as any).webkitAudioContext;
            this.audioContext = new AudioContextClass();
            const source = this.audioContext.createMediaStreamSource(this.mediaStream);
            this.analyser = this.audioContext.createAnalyser();
            this.analyser.fftSize = 256;
            source.connect(this.analyser);

            this.startAudioMeter();

            this.isRecording = true;
            globalStore.set(voiceStateAtom, "recording");
            this.playTone(440, 0.08, "sine");

            this.recordingStartTime = Date.now();
            globalStore.set(recordingDurationAtom, 0);

            if (this.timerIntervalId) {
                clearInterval(this.timerIntervalId);
                this.timerIntervalId = null;
            }

            this.timerIntervalId = setInterval(() => {
                if (!this.isRecording) {
                    if (this.timerIntervalId) {
                        clearInterval(this.timerIntervalId);
                        this.timerIntervalId = null;
                    }
                    return;
                }
                const elapsedSeconds = Math.max(0, Math.floor((Date.now() - this.recordingStartTime) / 1000));
                globalStore.set(recordingDurationAtom, elapsedSeconds);
            }, 200);

            return true;
        } catch (err) {
            console.error("No se pudo acceder al micrófono:", err);
            this.cleanupRecording();
            globalStore.set(voiceStateAtom, "idle");
            return false;
        }
    }

    /**
     * Detiene la grabación, transcribe el audio y ejecuta el comando
     */
    public async stopAndSubmit(): Promise<string> {
        if (!this.isRecording) return "";

        globalStore.set(voiceStateAtom, "processing");
        globalStore.set(interimTranscriptAtom, "Transcribiendo en tu Mac...");
        globalStore.set(lastQueryWasVoiceAtom, true);

        this.playTone(880, 0.08, "sine");

        let recordedBlob: Blob | null = null;
        if (this.mediaRecorder && this.mediaRecorder.state !== "inactive") {
            try {
                const mime = this.mediaRecorder.mimeType || "audio/webm";
                await new Promise<void>((resolve) => {
                    if (!this.mediaRecorder) {
                        resolve();
                        return;
                    }
                    this.mediaRecorder.onstop = () => resolve();
                    this.mediaRecorder.stop();
                });

                if (this.audioChunks.length > 0) {
                    recordedBlob = new Blob(this.audioChunks, { type: mime });
                }
            } catch (e) {
                console.warn("Error finalizando MediaRecorder:", e);
            }
        }

        this.cleanupRecording();

        let finalResult = "";

        if (recordedBlob && recordedBlob.size > 200) {
            try {
                // Cadena unica de transcripcion: backend local (/gulin/voice-transcribe ->
                // MiniMax ASR asr-1.0 -> Gemini -> Whisper) con fallback a Whisper directo.
                // El audio se convierte a WAV 16k mono porque MiniMax no acepta webm/matroska
                // (formato que produce Chrome por defecto).
                const outcome = await transcribeAudio(recordedBlob);
                finalResult = outcome.text;
                if (!finalResult && outcome.error) {
                    console.warn("Sin transcripcion de voz:", outcome.error, outcome.attempts);
                }
            } catch (err) {
                console.warn("Error en transcripción de voz:", err);
            }
        }

        // Filtrar alucinaciones de Whisper cuando hay silencio o audio vacío
        if (finalResult && VoiceService.isWhisperHallucination(finalResult)) {
            console.warn("Alucinación de Whisper descartada:", finalResult);
            finalResult = "";
        }

        globalStore.set(interimTranscriptAtom, "");
        globalStore.set(finalTranscriptAtom, finalResult);
        globalStore.set(voiceStateAtom, "idle");

        if (this.onTranscriptReadyCallback && finalResult && finalResult.trim().length > 0) {
            this.onTranscriptReadyCallback(finalResult);
        }

        return finalResult;
    }

    public static isWhisperHallucination(text: string): boolean {
        return isTranscriptHallucination(text);
    }

    public cancelRecording() {
        this.cleanupRecording();
        globalStore.set(voiceStateAtom, "idle");
        globalStore.set(interimTranscriptAtom, "");
        globalStore.set(finalTranscriptAtom, "");
        globalStore.set(audioLevelAtom, 0);
        globalStore.set(recordingDurationAtom, 0);
    }

    private cleanupRecording() {
        this.isRecording = false;

        if (this.timerIntervalId) {
            clearInterval(this.timerIntervalId);
            this.timerIntervalId = null;
        }

        if (this.animationFrameId) {
            cancelAnimationFrame(this.animationFrameId);
            this.animationFrameId = null;
        }

        if (this.mediaStream) {
            this.mediaStream.getTracks().forEach((track) => track.stop());
            this.mediaStream = null;
        }

        if (this.audioContext && this.audioContext.state !== "closed") {
            try {
                this.audioContext.close();
            } catch (e) {}
            this.audioContext = null;
        }

        this.mediaRecorder = null;
        this.analyser = null;
    }

    private startAudioMeter() {
        if (!this.analyser) return;

        const dataArray = new Uint8Array(this.analyser.frequencyBinCount);

        const updateMeter = () => {
            if (!this.isRecording || !this.analyser) return;

            this.analyser.getByteFrequencyData(dataArray);
            let sum = 0;
            for (let i = 0; i < dataArray.length; i++) {
                sum += dataArray[i];
            }
            const average = sum / dataArray.length;
            const normalizedLevel = Math.min(1, Math.max(0, average / 100));

            globalStore.set(audioLevelAtom, normalizedLevel);
            this.animationFrameId = requestAnimationFrame(updateMeter);
        };

        this.animationFrameId = requestAnimationFrame(updateMeter);
    }
    /** Reproduce una cola de chunks de audio (mp3) sin cortarse entre ellos. */
    private async playAudioChunks(chunks: string[], mimeType: string, generation: number): Promise<void> {
        for (const base64 of chunks) {
            if (generation !== this.speakGeneration) {
                return;
            }
            const binary = atob(base64);
            const bytes = new Uint8Array(binary.length);
            for (let i = 0; i < binary.length; i++) {
                bytes[i] = binary.charCodeAt(i);
            }
            const url = URL.createObjectURL(new Blob([bytes], { type: mimeType }));
            const audio = new Audio(url);
            this.currentAudio = audio;
            await new Promise<void>((resolve) => {
                audio.onended = () => {
                    URL.revokeObjectURL(url);
                    if (this.currentAudio === audio) {
                        this.currentAudio = null;
                    }
                    resolve();
                };
                audio.onerror = (e) => {
                    console.warn("Error reproduciendo audio:", e);
                    URL.revokeObjectURL(url);
                    if (this.currentAudio === audio) {
                        this.currentAudio = null;
                    }
                    resolve();
                };
                audio.play().catch((e) => {
                    console.warn("No se pudo reproducir el audio:", e);
                    URL.revokeObjectURL(url);
                    resolve();
                });
            });
        }
        if (generation === this.speakGeneration) {
            globalStore.set(voiceStateAtom, "idle");
        }
    }

    public async speakResponse(text: string) {
        if (typeof window === "undefined") return;

        this.stopSpeaking();
        const generation = ++this.speakGeneration;

        const cleanText = this.cleanMarkdownForSpeech(text);
        if (!cleanText || cleanText.trim().length === 0) return;

        globalStore.set(voiceStateAtom, "speaking");

        const aiConfigs = globalStore.get(GulinAIModel.getInstance().aiModeConfigs) || {};
        let openAiKey = "";
        for (const [k, v] of Object.entries(aiConfigs)) {
            const val = v as any;
            const provider = (val["ai:provider"] || "").toLowerCase();
            const apitoken = val["ai:apitoken"] || "";
            if (provider.includes("openai") || k.toLowerCase().includes("openai")) {
                if (apitoken) openAiKey = apitoken;
            }
        }

        // 1. MiniMax TTS via backend local (/gulin/voice-tts)
        //    - la API key se queda en el servidor (no viaja al navegador)
        //    - el texto se trocea porque t2a_v2 tiene limite por peticion
        //    - se leen los errores de MiniMax (base_resp.status_code) en vez de ignorarlos
        //    - modelo y voz se pueden cambiar sin recompilar:
        //      localStorage.setItem("gulin.voice.ttsModel", "speech-2.8-hd")
        //      localStorage.setItem("gulin.voice.ttsVoice", "Spanish_Narrator")
        const ttsModel = localStorage.getItem("gulin.voice.ttsModel") || "speech-2.6-hd";
        const ttsVoice = localStorage.getItem("gulin.voice.ttsVoice") || "Spanish_Narrator";
        {
            try {
                const resp = await fetch(`${getWebServerEndpoint()}/gulin/voice-tts`, {
                    method: "POST",
                    headers: {
                        "Content-Type": "application/json",
                    },
                    body: JSON.stringify({
                        text: cleanText,
                        model: ttsModel,
                        voice: ttsVoice,
                        languageBoost: "Spanish",
                    }),
                });

                const data = await resp.json().catch(() => null);
                if (data?.success && Array.isArray(data.chunks) && data.chunks.length > 0) {
                    await this.playAudioChunks(data.chunks, data.mimeType || "audio/mpeg", generation);
                    return;
                }
                console.warn("MiniMax TTS sin audio:", data?.error || data);
            } catch (err) {
                console.warn("MiniMax TTS error:", err);
            }
        }

        // 2. Fallback a OpenAI TTS (tts-1)
        if (openAiKey) {
            try {
                const resp = await fetch("https://api.openai.com/v1/audio/speech", {
                    method: "POST",
                    headers: {
                        "Content-Type": "application/json",
                        Authorization: `Bearer ${openAiKey}`,
                    },
                    body: JSON.stringify({
                        model: "tts-1",
                        input: cleanText,
                        voice: "nova",
                    }),
                });

                if (resp.ok) {
                    const blob = await resp.blob();
                    const audioUrl = URL.createObjectURL(blob);
                    const audio = new Audio(audioUrl);
                    this.currentAudio = audio;

                    audio.onplay = () => {
                        globalStore.set(voiceStateAtom, "speaking");
                    };

                    audio.onended = () => {
                        this.currentAudio = null;
                        globalStore.set(voiceStateAtom, "idle");
                        URL.revokeObjectURL(audioUrl);
                    };

                    audio.onerror = (e) => {
                        console.warn("Error reproduciendo audio TTS:", e);
                        this.currentAudio = null;
                        globalStore.set(voiceStateAtom, "idle");
                    };

                    await audio.play();
                    return;
                }
            } catch (err) {
                console.warn("OpenAI TTS error:", err);
            }
        }

        // 2. Fallback a voz nativa de macOS
        const api = (window as any).api;
        if (api && typeof api.nativeSpeak === "function") {
            try {
                await api.nativeSpeak(cleanText);
                globalStore.set(voiceStateAtom, "idle");
                return;
            } catch (e) {
                console.warn("Native speak fallback:", e);
            }
        }

        // 3. Fallback a SpeechSynthesis del navegador
        if (window.speechSynthesis) {
            try {
                if (window.speechSynthesis.paused) {
                    window.speechSynthesis.resume();
                }
            } catch (e) {}

            const utterance = new SpeechSynthesisUtterance(cleanText);
            this.currentUtterance = utterance;
            utterance.lang = "es-ES";
            utterance.rate = 1.05;
            utterance.onend = () => {
                this.currentUtterance = null;
                globalStore.set(voiceStateAtom, "idle");
            };
            utterance.onerror = () => {
                this.currentUtterance = null;
                globalStore.set(voiceStateAtom, "idle");
            };
            window.speechSynthesis.speak(utterance);
        }

        // Timeout de seguridad para resetear voiceState si por cualquier motivo el audio termina silenciosamente
        setTimeout(() => {
            if (globalStore.get(voiceStateAtom) === "speaking") {
                globalStore.set(voiceStateAtom, "idle");
            }
        }, 12000);
    }

    public stopSpeaking() {
        this.speakGeneration++;

        if (this.currentAudio) {
            try {
                this.currentAudio.pause();
                this.currentAudio.currentTime = 0;
            } catch (e) {}
            this.currentAudio = null;
        }

        const api = (window as any).api;
        if (api && typeof api.nativeStopSpeak === "function") {
            try {
                api.nativeStopSpeak();
            } catch (e) {}
        }

        if (typeof window !== "undefined" && window.speechSynthesis) {
            try {
                window.speechSynthesis.cancel();
            } catch (e) {}
            this.currentUtterance = null;
        }

        globalStore.set(voiceStateAtom, "idle");
    }

    private cleanMarkdownForSpeech(md: string): string {
        if (!md) return "";

        // Remover bloques de razonamiento/pensamiento interno
        let text = md.replace(/<(?:think|thought)>[\s\S]*?(?:<\/(?:think|thought)>|$)/gi, "");
        text = text.replace(/```[\s\S]*?```/g, " [Código generado en pantalla] ");
        text = text.replace(/`([^`]+)`/g, "$1");
        text = text.replace(/\[([^\]]+)\]\([^)]+\)/g, "$1");
        text = text.replace(/#{1,6}\s+/g, "");
        text = text.replace(/(\*\*|__)(.*?)\1/g, "$2");
        text = text.replace(/(\*|_)(.*?)\1/g, "$2");
        text = text.replace(/\|[^\n]+\|/g, "");
        text = text.replace(/<!--[\s\S]*?-->/g, "");
        text = text.replace(/https?:\/\/\S+/g, "enlace");
        text = text.replace(/^\s*[-*+]\s+/gm, "");
        text = text.replace(/^\s*\d+\.\s+/gm, "");
        text = text.replace(/\n\s*\n/g, ". ");
        text = text.replace(/\n/g, " ");
        text = text.replace(/\s+/g, " ").trim();

        if (text.length > 500) {
            const firstDot = text.indexOf(".", 350);
            if (firstDot !== -1 && firstDot < 500) {
                text = text.substring(0, firstDot + 1);
            } else {
                text = text.substring(0, 450) + "... el resto está visible en pantalla.";
            }
        }

        return text;
    }
    private playTone(freq: number, duration: number, type: OscillatorType = "sine") {
        try {
            const AudioContextClass = window.AudioContext || (window as any).webkitAudioContext;
            const ctx = new AudioContextClass();
            const osc = ctx.createOscillator();
            const gain = ctx.createGain();

            osc.type = type;
            osc.frequency.setValueAtTime(freq, ctx.currentTime);

            gain.gain.setValueAtTime(0.04, ctx.currentTime);
            gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + duration);

            osc.connect(gain);
            gain.connect(ctx.destination);

            osc.start();
            osc.stop(ctx.currentTime + duration);

            setTimeout(() => ctx.close(), duration * 1000 + 100);
        } catch (e) {}
    }
}
