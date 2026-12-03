// Copyright 2026, GuLiN Terminal
// SPDX-License-Identifier: Apache-2.0

package aiusechat

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"mime/multipart"
	"net/http"
	"strings"
	"time"
)

const (
	// openaiWhisperBaseURL es el endpoint de transcripcion de OpenAI.
	openaiWhisperBaseURL = "https://api.openai.com/v1/audio/transcriptions"
	// openaiWhisperModel es el modelo de transcripcion por defecto.
	openaiWhisperModel = "whisper-1"
)

// findOpenAIApiKey busca la API key de OpenAI en el SecretStore, variables de
// entorno y archivos gulinai.json (mismo criterio que findMiniMaxApiKey).
func findOpenAIApiKey() string {
	return cachedVoiceCredential("openai", resolveOpenAIApiKey)
}

// resolveOpenAIApiKey busca la clave en el orden mas rapido primero:
// variables de entorno, archivos gulinai.json locales y por ultimo el
// SecretStore (puede tardar 15s por llamada RPC si no hay servidor conectado).
func resolveOpenAIApiKey() string {
	// 1. Variables de entorno
	if val := voiceCredentialFromEnv("OPENAI_API_KEY", "OPENAI_KEY"); val != "" {
		persistVoiceCredential("OPENAI_API_KEY", val)
		return val
	}

	// 2. Archivos gulinai.json conocidos (lectura local, instantanea)
	if val := voiceCredentialFromConfig(func(name, provider string) bool {
		return provider == "openai" || strings.Contains(strings.ToLower(name), "openai")
	}); val != "" {
		persistVoiceCredential("OPENAI_API_KEY", val)
		return val
	}

	// 3. SecretStore (ultimo recurso: puede bloquear hasta 15s)
	return voiceCredentialFromSecretStore("OPENAI_API_KEY", "OPENAI_KEY")
}

// transcribeAudioWithWhisper transcribe audio usando POST /v1/audio/transcriptions.
// Acepta webm/mp3/mp4/wav, por eso sirve como ultimo recurso cuando el resto
// de proveedores fallan.
func transcribeAudioWithWhisper(apiKey string, audio []byte, mimeType string) (string, error) {
	if len(audio) == 0 {
		return "", fmt.Errorf("audio vacio")
	}
	if strings.TrimSpace(apiKey) == "" {
		return "", fmt.Errorf("OPENAI_API_KEY no configurada")
	}

	ext := strings.TrimPrefix(strings.ToLower(mimeType), "audio/")
	if idx := strings.Index(ext, ";"); idx >= 0 {
		ext = ext[:idx]
	}
	switch ext {
	case "", "webm", "matroska":
		ext = "webm"
	case "mpeg", "mpga":
		ext = "mp3"
	case "x-m4a":
		ext = "m4a"
	}

	var body bytes.Buffer
	writer := multipart.NewWriter(&body)
	if err := writer.WriteField("model", openaiWhisperModel); err != nil {
		return "", err
	}
	if err := writer.WriteField("response_format", "json"); err != nil {
		return "", err
	}
	part, err := writer.CreateFormFile("file", "audio."+ext)
	if err != nil {
		return "", err
	}
	if _, err := part.Write(audio); err != nil {
		return "", err
	}
	if err := writer.Close(); err != nil {
		return "", err
	}

	req, err := http.NewRequest(http.MethodPost, openaiWhisperBaseURL, &body)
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
		msg := strings.TrimSpace(string(raw))
		if len(msg) > 400 {
			msg = msg[:400]
		}
		return "", fmt.Errorf("whisper HTTP %d: %s", resp.StatusCode, msg)
	}

	var out struct {
		Text string `json:"text"`
	}
	if err := json.Unmarshal(raw, &out); err != nil {
		return "", fmt.Errorf("respuesta whisper invalida: %w", err)
	}
	text := strings.TrimSpace(out.Text)
	if isSilentTranscript(text) {
		return "", fmt.Errorf("whisper no detecto voz en el audio")
	}
	return text, nil
}
