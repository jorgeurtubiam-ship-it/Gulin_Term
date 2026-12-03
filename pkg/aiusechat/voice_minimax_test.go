//go:build voiceintegration

// Copyright 2026, GuLiN Terminal
// SPDX-License-Identifier: Apache-2.0

// Test de integración de voz contra las APIs reales de MiniMax.
// No se ejecuta por defecto (requiere el tag voiceintegration) porque consume
// la API key del usuario y hace llamadas de red:
//
//	go test -tags voiceintegration ./pkg/aiusechat/ -run TestVoice -v
package aiusechat

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
)

func postJSON(t *testing.T, handler http.HandlerFunc, payload interface{}) map[string]interface{} {
	t.Helper()
	body, err := json.Marshal(payload)
	if err != nil {
		t.Fatalf("marshal: %v", err)
	}
	req := httptest.NewRequest(http.MethodPost, "/", bytes.NewReader(body))
	rec := httptest.NewRecorder()
	handler(rec, req)

	var out map[string]interface{}
	if err := json.Unmarshal(rec.Body.Bytes(), &out); err != nil {
		t.Fatalf("respuesta no JSON: %v (body=%s)", err, rec.Body.String())
	}
	return out
}

func TestVoiceTTSMiniMax(t *testing.T) {
	if findMiniMaxApiKey() == "" {
		t.Skip("MINIMAX_API_KEY no configurada")
	}

	out := postJSON(t, GulinAIVoiceTTSHandler, map[string]interface{}{
		"text":  "Hola, esto es una prueba de voz en espanol para GuLin Term.",
		"model": "speech-2.6-hd",
		"voice": "Spanish_Narrator",
	})

	if ok, _ := out["success"].(bool); !ok {
		t.Fatalf("TTS fallo: %v", out["error"])
	}
	chunks, _ := out["chunks"].([]interface{})
	if len(chunks) == 0 {
		t.Fatal("TTS sin chunks")
	}
	raw, err := base64.StdEncoding.DecodeString(chunks[0].(string))
	if err != nil {
		t.Fatalf("chunk no es base64 valido: %v", err)
	}
	if len(raw) < 1000 {
		t.Fatalf("audio demasiado corto: %d bytes", len(raw))
	}
	t.Logf("TTS ok: provider=%v model=%v voice=%v chunks=%d bytes=%d",
		out["provider"], out["model"], out["voice"], len(chunks), len(raw))
}

func TestVoiceTranscribeMiniMax(t *testing.T) {
	if findMiniMaxApiKey() == "" {
		t.Skip("MINIMAX_API_KEY no configurada")
	}

	path := os.Getenv("GULIN_TEST_WAV")
	if path == "" {
		path = "/tmp/prueba.wav"
	}
	audio, err := os.ReadFile(path)
	if err != nil {
		t.Skipf("sin wav de prueba (%s): %v", path, err)
	}

	out := postJSON(t, GulinAIVoiceTranscribeHandler, map[string]interface{}{
		"audioBase64": base64.StdEncoding.EncodeToString(audio),
		"mimeType":    "audio/wav",
	})

	if ok, _ := out["success"].(bool); !ok {
		t.Fatalf("transcripcion fallo: %v (attempts=%v)", out["error"], out["attempts"])
	}
	transcript, _ := out["transcript"].(string)
	if !strings.Contains(strings.ToLower(transcript), "prueba") {
		t.Fatalf("transcripcion inesperada: %q (provider=%v)", transcript, out["provider"])
	}
	t.Logf("STT ok: provider=%v transcript=%q", out["provider"], transcript)
}
