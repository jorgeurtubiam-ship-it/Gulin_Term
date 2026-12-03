// Copyright 2026, GuLiN Terminal
// SPDX-License-Identifier: Apache-2.0

package aiusechat

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"strings"
	"time"

	"github.com/gulindev/gulin/pkg/secretstore"
)

type VoiceTranscribeRequest struct {
	AudioBase64 string `json:"audioBase64"`
	MimeType    string `json:"mimeType"`
	Model       string `json:"model,omitempty"`
	ApiKey      string `json:"apiKey,omitempty"`
}

type VoiceTranscribeResponse struct {
	Success    bool     `json:"success"`
	Transcript string   `json:"transcript"`
	Provider   string   `json:"provider,omitempty"`
	Attempts   []string `json:"attempts,omitempty"`
	Error      string   `json:"error,omitempty"`
}

// Proveedores de transcripcion inyectables.
//
// El handler usa estas variables en lugar de llamar directamente a las
// funciones: asi los tests pueden sustituir los proveedores por dobles
// deterministas. Sin esto, el test dependeria de las APIs reales, que ante
// audio mudo pueden "alucinar" una frase (por ejemplo "00:00" o un texto
// inventado) y hacer que CI falle de forma aleatoria.
var (
	voiceFindMiniMaxKey = findMiniMaxApiKey
	voiceFindGoogleKey  = findGoogleApiKey
	voiceFindOpenAIKey  = findOpenAIApiKey

	voiceTranscribeMiniMax = transcribeAudioWithMiniMax
	voiceTranscribeGemini  = transcribeAudioWithGemini
	voiceTranscribeWhisper = transcribeAudioWithWhisper
)

// GulinAIVoiceTranscribeHandler maneja la transcripción de audio usando Google Gemini Flash Lite y GOOGLE_AI_KEY
func GulinAIVoiceTranscribeHandler(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "application/json")

	if r.Method != http.MethodPost {
		http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
		return
	}

	var req VoiceTranscribeRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		json.NewEncoder(w).Encode(VoiceTranscribeResponse{
			Success: false,
			Error:   "Error decodificando payload JSON: " + err.Error(),
		})
		return
	}

	if req.AudioBase64 == "" {
		json.NewEncoder(w).Encode(VoiceTranscribeResponse{
			Success: false,
			Error:   "audioBase64 es requerido",
		})
		return
	}

	mimeType := req.MimeType
	if mimeType == "" {
		mimeType = "audio/webm"
	}

	// Decodificamos el audio una sola vez para reutilizarlo entre proveedores.
	audioBytes, err := base64.StdEncoding.DecodeString(req.AudioBase64)
	if err != nil {
		json.NewEncoder(w).Encode(VoiceTranscribeResponse{
			Success: false,
			Error:   "Error decodificando audio base64: " + err.Error(),
		})
		return
	}

	var transcript string
	var provider string
	var lastErr error
	var attempts []string

	// 1. MiniMax speech-to-text (asr-1.0): el plan anual lo incluye y es el mas rapido.
	//    No acepta webm/matroska, por eso el frontend envia WAV 16k mono.
	if mmKey := voiceFindMiniMaxKey(); mmKey != "" {
		mmTranscript, err := voiceTranscribeMiniMax(mmKey, minmaxASRModel, audioBytes, mimeType)
		switch {
		case err != nil:
			lastErr = err
			attempts = append(attempts, "minimax: "+err.Error())
		case isSilentTranscript(mmTranscript):
			// MiniMax responde 200 con "00:00" (o texto vacio) cuando el audio no contiene voz.
			// No es un fallo de red: se registra y se prueba el siguiente proveedor.
			lastErr = fmt.Errorf("minimax: no se detecto voz en el audio")
			attempts = append(attempts, "minimax: no se detecto voz en el audio")
		default:
			transcript = strings.TrimSpace(mmTranscript)
			provider = "minimax"
		}
	} else {
		attempts = append(attempts, "minimax: MINIMAX_API_KEY no configurada")
	}

	// 2. Google Gemini (fallback)
	if transcript == "" {
		apiKey := strings.TrimSpace(req.ApiKey)
		if apiKey == "" {
			// Clave descubierta desde SecretStore, variables de entorno o archivos gulinai.json
			apiKey = voiceFindGoogleKey()
		} else {
			_ = secretstore.SetSecret("GOOGLE_AI_KEY", apiKey)
		}

		if apiKey == "" {
			attempts = append(attempts, "google: GOOGLE_AI_KEY no encontrada")
		} else {
			modelsToTry := []string{
				"gemini-3.1-flash-lite",
				"gemini-2.5-flash",
				"gemini-2.5-flash-lite",
				"gemini-1.5-flash",
				"gemini-flash-latest",
			}
			if req.Model != "" && req.Model != "gemini-2.0-flash-lite" {
				modelsToTry = append([]string{req.Model}, modelsToTry...)
			}

			for _, m := range modelsToTry {
				t, err := voiceTranscribeGemini(apiKey, m, req.AudioBase64, mimeType)
				if err == nil && !isSilentTranscript(t) {
					transcript = strings.TrimSpace(t)
					provider = "gemini:" + m
					break
				}
				if err != nil {
					lastErr = err
					attempts = append(attempts, "gemini:"+m+": "+err.Error())
				} else {
					lastErr = fmt.Errorf("gemini:%s: no se detecto voz en el audio", m)
					attempts = append(attempts, "gemini:"+m+": no se detecto voz en el audio")
				}
			}
		}
	}

	// 3. OpenAI Whisper: ultimo recurso, acepta webm/mp3/mp4 sin convertir a WAV.
	if transcript == "" {
		if oaKey := voiceFindOpenAIKey(); oaKey != "" {
			wTranscript, err := voiceTranscribeWhisper(oaKey, audioBytes, mimeType)
			switch {
			case err != nil:
				lastErr = err
				attempts = append(attempts, "openai-whisper: "+err.Error())
			case isSilentTranscript(wTranscript):
				lastErr = fmt.Errorf("openai-whisper: no se detecto voz en el audio")
				attempts = append(attempts, "openai-whisper: no se detecto voz en el audio")
			default:
				transcript = strings.TrimSpace(wTranscript)
				provider = "openai-whisper"
			}
		} else {
			attempts = append(attempts, "openai-whisper: OPENAI_API_KEY no configurada")
		}
	}

	if transcript == "" {
		errMsg := "Error transcribiendo audio"
		if lastErr != nil {
			errMsg += ": " + lastErr.Error()
		}
		json.NewEncoder(w).Encode(VoiceTranscribeResponse{
			Success:  false,
			Provider: provider,
			Attempts: attempts,
			Error:    errMsg,
		})
		return
	}

	json.NewEncoder(w).Encode(VoiceTranscribeResponse{
		Success:    true,
		Transcript: transcript,
		Provider:   provider,
		Attempts:   attempts,
	})
}

func findGoogleApiKey() string {
	return cachedVoiceCredential("google", resolveGoogleApiKey)
}

// resolveGoogleApiKey busca la clave en el orden mas rapido primero:
// variables de entorno, archivos gulinai.json locales y por ultimo el
// SecretStore (puede tardar 15s por llamada RPC si no hay servidor conectado).
func resolveGoogleApiKey() string {
	// 1. Variables de entorno
	if val := voiceCredentialFromEnv("GOOGLE_AI_KEY", "GEMINI_API_KEY", "GOOGLE_APIKEY", "GOOGLE_MASTER_KEY"); val != "" {
		persistVoiceCredential("GOOGLE_AI_KEY", val)
		return val
	}

	// 2. Archivos gulinai.json conocidos (lectura local, instantanea)
	if val := voiceCredentialFromConfig(func(name, provider string) bool {
		return provider == "google" || strings.Contains(strings.ToLower(name), "gemini")
	}); val != "" {
		persistVoiceCredential("GOOGLE_AI_KEY", val)
		return val
	}

	// 3. SecretStore (ultimo recurso: puede bloquear hasta 15s)
	return voiceCredentialFromSecretStore("GOOGLE_AI_KEY", "GEMINI_API_KEY", "GOOGLE_APIKEY")
}

func transcribeAudioWithGemini(apiKey, model, audioBase64, mimeType string) (string, error) {
	endpoint := fmt.Sprintf("https://generativelanguage.googleapis.com/v1beta/models/%s:generateContent", model)

	payload := map[string]interface{}{
		"contents": []map[string]interface{}{
			{
				"parts": []map[string]interface{}{
					{
						"inlineData": map[string]string{
							"mimeType": mimeType,
							"data":     audioBase64,
						},
					},
					{
						"text": "Transcribe this user speech audio verbatim in its original language. Return ONLY the plain transcribed text without quotation marks, markdown formatting, introductory greetings, or commentary.",
					},
				},
			},
		},
	}

	bodyBytes, err := json.Marshal(payload)
	if err != nil {
		return "", err
	}

	client := &http.Client{
		Timeout: 15 * time.Second,
	}

	httpReq, err := http.NewRequest("POST", endpoint, bytes.NewBuffer(bodyBytes))
	if err != nil {
		return "", err
	}
	httpReq.Header.Set("Content-Type", "application/json")
	httpReq.Header.Set("x-goog-api-key", apiKey)

	resp, err := client.Do(httpReq)
	if err != nil {
		return "", err
	}
	defer resp.Body.Close()

	respBytes, err := io.ReadAll(resp.Body)
	if err != nil {
		return "", err
	}

	if resp.StatusCode != http.StatusOK {
		return "", fmt.Errorf("Google API status %d: %s", resp.StatusCode, string(respBytes))
	}

	var geminiResp struct {
		Candidates []struct {
			Content struct {
				Parts []struct {
					Text string `json:"text"`
				} `json:"parts"`
			} `json:"content"`
		} `json:"candidates"`
	}

	if err := json.Unmarshal(respBytes, &geminiResp); err != nil {
		return "", err
	}

	if len(geminiResp.Candidates) == 0 || len(geminiResp.Candidates[0].Content.Parts) == 0 {
		return "", fmt.Errorf("no se recibió transcripción de Google Gemini")
	}

	resultText := strings.TrimSpace(geminiResp.Candidates[0].Content.Parts[0].Text)
	return resultText, nil
}
