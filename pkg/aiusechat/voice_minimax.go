// Copyright 2026, GuLiN Terminal
// SPDX-License-Identifier: Apache-2.0

package aiusechat

import (
	"bytes"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"mime/multipart"
	"net/http"
	"strings"
	"time"
)

const (
	// minmaxBaseURL es la API global de MiniMax (platform.minimax.io).
	minmaxBaseURL = "https://api.minimax.io"

	// minmaxASRModel es el modelo de transcripcion (speech-to-text).
	minmaxASRModel = "asr-1.0"

	// minmaxTTSModel es el modelo de sintesis por defecto. El plan anual incluye
	// speech-2.8-hd, speech-2.6-hd, speech-02-hd, speech-01-hd y sus variantes turbo.
	minmaxTTSModel = "speech-2.6-hd"

	// minmaxTTSVoice es la voz por defecto. "Spanish_Narrator" es una voz de sistema
	// en espanol; las voces tipo "male-qn-qingse" son chinas y suenan con acento
	// chino al hablar espanol.
	minmaxTTSVoice = "Spanish_Narrator"

	// minmaxMaxTextPerRequest es el limite por peticion de t2a_v2.
	minmaxMaxTextPerRequest = 2000

	// minmaxMaxChunks evita respuestas gigantes en el navegador.
	minmaxMaxChunks = 20
)

// findMiniMaxApiKey busca la API key de MiniMax en el SecretStore, variables de
// entorno y archivos gulinai.json (mismo criterio que findGoogleApiKey).
func findMiniMaxApiKey() string {
	return cachedVoiceCredential("minimax", resolveMiniMaxApiKey)
}

// resolveMiniMaxApiKey busca la clave en el orden mas rapido primero:
// variables de entorno, archivos gulinai.json locales y por ultimo el
// SecretStore (puede tardar 15s por llamada RPC si no hay servidor conectado).
func resolveMiniMaxApiKey() string {
	// 1. Variables de entorno
	if val := voiceCredentialFromEnv("MINIMAX_API_KEY", "MINIMAXAI_API_KEY", "MINIMAX_KEY"); val != "" {
		persistVoiceCredential("MINIMAX_API_KEY", val)
		return val
	}

	// 2. Archivos gulinai.json conocidos (lectura local, instantanea)
	if val := voiceCredentialFromConfig(func(name, provider string) bool {
		return provider == "minimax" || strings.Contains(strings.ToLower(name), "minimax")
	}); val != "" {
		persistVoiceCredential("MINIMAX_API_KEY", val)
		return val
	}

	// 3. SecretStore (ultimo recurso: puede bloquear hasta 15s)
	return voiceCredentialFromSecretStore("MINIMAX_API_KEY", "MINIMAXAI_API_KEY", "MINIMAX_KEY")
}

// minmaxSupportedAudioFormats son los formatos que acepta /v1/speech_to_text.
// Ojo: webm/matroska NO estan soportados (Chrome graba en webm por defecto),
// por eso el frontend convierte el audio a WAV 16k mono antes de enviarlo.
var minmaxSupportedAudioFormats = []string{"wav", "aiff", "flac", "alac", "mp3", "aac", "opus", "ogg"}

// transcribeAudioWithMiniMax transcribe audio usando POST /v1/speech_to_text.
func transcribeAudioWithMiniMax(apiKey, model string, audio []byte, mimeType string) (string, error) {
	if len(audio) == 0 {
		return "", fmt.Errorf("audio vacio")
	}

	ext := strings.TrimPrefix(strings.ToLower(mimeType), "audio/")
	if idx := strings.Index(ext, ";"); idx >= 0 {
		ext = ext[:idx]
	}
	if ext == "" || ext == "webm" || ext == "matroska" {
		// Sin extension usable: se asume WAV, que es lo que produce el frontend.
		ext = "wav"
	}

	body := &bytes.Buffer{}
	writer := multipart.NewWriter(body)
	_ = writer.WriteField("model", model)
	_ = writer.WriteField("response_format", "json")
	_ = writer.WriteField("stream", "false")
	_ = writer.WriteField("timestamp_level", "word")
	part, err := writer.CreateFormFile("file", "audio."+ext)
	if err != nil {
		return "", fmt.Errorf("no se pudo preparar el archivo: %w", err)
	}
	if _, err := part.Write(audio); err != nil {
		return "", fmt.Errorf("no se pudo escribir el archivo: %w", err)
	}
	writer.Close()

	req, err := http.NewRequest(http.MethodPost, minmaxBaseURL+"/v1/speech_to_text", body)
	if err != nil {
		return "", err
	}
	req.Header.Set("Authorization", "Bearer "+apiKey)
	req.Header.Set("Content-Type", writer.FormDataContentType())

	client := &http.Client{Timeout: 120 * time.Second}
	resp, err := client.Do(req)
	if err != nil {
		return "", err
	}
	defer resp.Body.Close()

	raw, err := io.ReadAll(resp.Body)
	if err != nil {
		return "", err
	}

	if resp.StatusCode != http.StatusOK {
		return "", fmt.Errorf("minimax asr http %d: %s", resp.StatusCode, strings.TrimSpace(string(raw)))
	}

	var parsed struct {
		Text     string `json:"text"`
		BaseResp struct {
			StatusCode int    `json:"status_code"`
			StatusMsg  string `json:"status_msg"`
		} `json:"base_resp"`
	}
	if err := json.Unmarshal(raw, &parsed); err != nil {
		return "", fmt.Errorf("respuesta minimax asr invalida: %w", err)
	}
	if parsed.BaseResp.StatusCode != 0 {
		return "", fmt.Errorf("minimax asr error %d: %s", parsed.BaseResp.StatusCode, parsed.BaseResp.StatusMsg)
	}

	transcript := strings.TrimSpace(parsed.Text)
	if isSilentTranscript(transcript) {
		return "", fmt.Errorf("minimax asr no detecto voz en el audio")
	}
	return transcript, nil
}

// synthesizeSpeechWithMiniMax sintetiza voz con POST /v1/t2a_v2 y devuelve
// los bytes del audio (mp3) ya decodificados desde el hex que devuelve la API.
func synthesizeSpeechWithMiniMax(apiKey, model, voice, text, languageBoost string, speed, vol, pitch float64) ([]byte, error) {
	text = strings.TrimSpace(text)
	if text == "" {
		return nil, fmt.Errorf("texto vacio")
	}
	if model == "" {
		model = minmaxTTSModel
	}
	if voice == "" {
		voice = minmaxTTSVoice
	}
	if languageBoost == "" {
		languageBoost = "Spanish"
	}
	if speed <= 0 {
		speed = 1.0
	}
	if vol <= 0 {
		vol = 1.0
	}

	payload := map[string]interface{}{
		"model":          model,
		"text":           text,
		"stream":         false,
		"language_boost": languageBoost,
		"voice_setting": map[string]interface{}{
			"voice_id": voice,
			"speed":    speed,
			"vol":      vol,
			"pitch":    pitch,
		},
		"audio_setting": map[string]interface{}{
			"sample_rate": 32000,
			"bitrate":     128000,
			"format":      "mp3",
			"channel":     1,
		},
	}

	body, err := json.Marshal(payload)
	if err != nil {
		return nil, err
	}

	req, err := http.NewRequest(http.MethodPost, minmaxBaseURL+"/v1/t2a_v2", bytes.NewReader(body))
	if err != nil {
		return nil, err
	}
	req.Header.Set("Authorization", "Bearer "+apiKey)
	req.Header.Set("Content-Type", "application/json")

	client := &http.Client{Timeout: 180 * time.Second}
	resp, err := client.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()

	raw, err := io.ReadAll(resp.Body)
	if err != nil {
		return nil, err
	}

	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("minimax tts http %d: %s", resp.StatusCode, strings.TrimSpace(string(raw)))
	}

	var parsed struct {
		Data struct {
			Audio string `json:"audio"`
		} `json:"data"`
		BaseResp struct {
			StatusCode int    `json:"status_code"`
			StatusMsg  string `json:"status_msg"`
		} `json:"base_resp"`
	}
	if err := json.Unmarshal(raw, &parsed); err != nil {
		return nil, fmt.Errorf("respuesta minimax tts invalida: %w", err)
	}
	if parsed.BaseResp.StatusCode != 0 {
		return nil, fmt.Errorf("minimax tts error %d: %s", parsed.BaseResp.StatusCode, parsed.BaseResp.StatusMsg)
	}
	if parsed.Data.Audio == "" {
		return nil, fmt.Errorf("minimax tts devolvio audio vacio")
	}

	// La API devuelve el audio en hexadecimal.
	audioBytes, err := hex.DecodeString(parsed.Data.Audio)
	if err != nil {
		return nil, fmt.Errorf("audio minimax invalido: %w", err)
	}
	return audioBytes, nil
}

// chunkTextForSpeech divide el texto en trozos respetando frases y palabras,
// para no romper el limite por peticion de t2a_v2.
func chunkTextForSpeech(text string, maxChars int) []string {
	text = strings.TrimSpace(text)
	if text == "" {
		return nil
	}
	if maxChars <= 0 {
		maxChars = minmaxMaxTextPerRequest
	}

	var chunks []string
	rest := text
	for len(rest) > 0 && len(chunks) < minmaxMaxChunks {
		if len(rest) <= maxChars {
			chunks = append(chunks, rest)
			break
		}

		cut := maxChars
		// Preferimos cortar en el ultimo espacio o salto de linea antes del limite.
		if idx := strings.LastIndex(rest[:maxChars], " "); idx > maxChars/2 {
			cut = idx + 1
		} else if idx := strings.LastIndex(rest[:maxChars], "\n"); idx > maxChars/2 {
			cut = idx + 1
		}

		chunk := strings.TrimSpace(rest[:cut])
		if chunk != "" {
			chunks = append(chunks, chunk)
		}
		rest = strings.TrimSpace(rest[cut:])
	}
	return chunks
}

// audioBytesToBase64 codifica el audio para respuestas JSON.
func audioBytesToBase64(b []byte) string {
	return base64.StdEncoding.EncodeToString(b)
}
