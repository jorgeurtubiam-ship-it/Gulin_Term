// Copyright 2026, GuLiN Terminal
// SPDX-License-Identifier: Apache-2.0

package aiusechat

import (
	"encoding/json"
	"net/http"
	"strings"
)

// VoiceTTSRequest es la peticion de sintesis de voz.
type VoiceTTSRequest struct {
	Text          string   `json:"text"`
	Model         string   `json:"model,omitempty"`
	Voice         string   `json:"voice,omitempty"`
	LanguageBoost string   `json:"languageBoost,omitempty"`
	Speed         *float64 `json:"speed,omitempty"`
	Vol           *float64 `json:"vol,omitempty"`
	Pitch         *float64 `json:"pitch,omitempty"`
	MaxChars      int      `json:"maxChars,omitempty"`
}

// VoiceTTSResponse es la respuesta de sintesis de voz.
type VoiceTTSResponse struct {
	Success  bool     `json:"success"`
	Chunks   []string `json:"chunks,omitempty"`
	MimeType string   `json:"mimeType,omitempty"`
	Model    string   `json:"model,omitempty"`
	Voice    string   `json:"voice,omitempty"`
	Provider string   `json:"provider,omitempty"`
	Chars    int      `json:"chars,omitempty"`
	Error    string   `json:"error,omitempty"`
}

// GulinAIVoiceTTSHandler sintetiza la respuesta del asistente usando MiniMax TTS.
// Se expone en el servidor web local (/gulin/voice-tts) para que la API key no
// viaje al navegador y el modelo/voz se puedan cambiar desde la configuracion.
func GulinAIVoiceTTSHandler(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "application/json")

	if r.Method != http.MethodPost {
		http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
		return
	}

	var req VoiceTTSRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		json.NewEncoder(w).Encode(VoiceTTSResponse{
			Success: false,
			Error:   "JSON invalido: " + err.Error(),
		})
		return
	}

	text := strings.TrimSpace(req.Text)
	if text == "" {
		json.NewEncoder(w).Encode(VoiceTTSResponse{
			Success: false,
			Error:   "texto vacio",
		})
		return
	}

	apiKey := findMiniMaxApiKey()
	if apiKey == "" {
		json.NewEncoder(w).Encode(VoiceTTSResponse{
			Success: false,
			Error:   "MiniMax no configurado: define MINIMAX_API_KEY o un proveedor minimax en gulinai.json",
		})
		return
	}

	model := req.Model
	if model == "" {
		model = minmaxTTSModel
	}
	voice := req.Voice
	if voice == "" {
		voice = minmaxTTSVoice
	}
	langBoost := req.LanguageBoost
	if langBoost == "" {
		langBoost = "Spanish"
	}

	speed := 1.0
	if req.Speed != nil && *req.Speed > 0 {
		speed = *req.Speed
	}
	vol := 1.0
	if req.Vol != nil && *req.Vol > 0 {
		vol = *req.Vol
	}
	pitch := 0.0
	if req.Pitch != nil {
		pitch = *req.Pitch
	}

	maxChars := req.MaxChars
	if maxChars <= 0 {
		maxChars = minmaxMaxTextPerRequest
	}

	chunks := chunkTextForSpeech(text, maxChars)
	if len(chunks) == 0 {
		json.NewEncoder(w).Encode(VoiceTTSResponse{
			Success: false,
			Error:   "texto vacio",
		})
		return
	}

	audioChunks := make([]string, 0, len(chunks))
	for _, chunk := range chunks {
		audio, err := synthesizeSpeechWithMiniMax(apiKey, model, voice, chunk, langBoost, speed, vol, pitch)
		if err != nil {
			json.NewEncoder(w).Encode(VoiceTTSResponse{
				Success:  false,
				Provider: "minimax",
				Model:    model,
				Voice:    voice,
				Chars:    len(text),
				Error:    "minimax tts: " + err.Error(),
			})
			return
		}
		audioChunks = append(audioChunks, audioBytesToBase64(audio))
	}

	json.NewEncoder(w).Encode(VoiceTTSResponse{
		Success:  true,
		Chunks:   audioChunks,
		MimeType: "audio/mpeg",
		Model:    model,
		Voice:    voice,
		Provider: "minimax",
		Chars:    len(text),
	})
}
