// Copyright 2026, GuLiN Terminal
// SPDX-License-Identifier: Apache-2.0

package aiusechat

import (
	"bytes"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
)

// silenceWAV16k genera un WAV PCM 16kHz mono con un segundo de silencio.
func silenceWAV16k() []byte {
	const rate = 16000
	const secs = 1
	samples := rate * secs

	var buf bytes.Buffer
	buf.WriteString("RIFF")
	_ = binary.Write(&buf, binary.LittleEndian, uint32(36+2*samples))
	buf.WriteString("WAVE")
	buf.WriteString("fmt ")
	_ = binary.Write(&buf, binary.LittleEndian, uint32(16))
	_ = binary.Write(&buf, binary.LittleEndian, uint16(1))      // PCM
	_ = binary.Write(&buf, binary.LittleEndian, uint16(1))      // mono
	_ = binary.Write(&buf, binary.LittleEndian, uint32(rate))   // sample rate
	_ = binary.Write(&buf, binary.LittleEndian, uint32(rate*2)) // byte rate
	_ = binary.Write(&buf, binary.LittleEndian, uint16(2))      // block align
	_ = binary.Write(&buf, binary.LittleEndian, uint16(16))     // bits per sample
	buf.WriteString("data")
	_ = binary.Write(&buf, binary.LittleEndian, uint32(2*samples))
	buf.Write(make([]byte, 2*samples))
	return buf.Bytes()
}

// stubVoiceProviders sustituye los proveedores de transcripcion por dobles
// deterministas y devuelve una funcion para restaurar los originales.
func stubVoiceProviders(
	t *testing.T,
	minimaxKey string,
	googleKey string,
	openaiKey string,
	minimax func(string, string, []byte, string) (string, error),
	gemini func(string, string, string, string) (string, error),
	whisper func(string, []byte, string) (string, error),
) func() {
	t.Helper()

	origKeyMM, origKeyG, origKeyO := voiceFindMiniMaxKey, voiceFindGoogleKey, voiceFindOpenAIKey
	origMM, origG, origW := voiceTranscribeMiniMax, voiceTranscribeGemini, voiceTranscribeWhisper

	voiceFindMiniMaxKey = func() string { return minimaxKey }
	voiceFindGoogleKey = func() string { return googleKey }
	voiceFindOpenAIKey = func() string { return openaiKey }
	voiceTranscribeMiniMax = minimax
	voiceTranscribeGemini = gemini
	voiceTranscribeWhisper = whisper

	return func() {
		voiceFindMiniMaxKey, voiceFindGoogleKey, voiceFindOpenAIKey = origKeyMM, origKeyG, origKeyO
		voiceTranscribeMiniMax, voiceTranscribeGemini, voiceTranscribeWhisper = origMM, origG, origW
	}
}

func postSilence(t *testing.T, srv *httptest.Server) VoiceTranscribeResponse {
	t.Helper()
	body := map[string]string{
		"audioBase64": base64.StdEncoding.EncodeToString(silenceWAV16k()),
		"mimeType":    "audio/wav",
	}
	buf, _ := json.Marshal(body)
	resp, err := http.Post(srv.URL+"/voice/transcribe", "application/json", bytes.NewReader(buf))
	if err != nil {
		t.Fatalf("POST fallido: %v", err)
	}
	defer resp.Body.Close()

	var out VoiceTranscribeResponse
	if err := json.NewDecoder(resp.Body).Decode(&out); err != nil {
		t.Fatalf("respuesta no decodificable: %v", err)
	}
	return out
}

// TestVoiceTranscribeHandlerSilencioNoPanica verifica que un audio mudo
// devuelto por el proveedor como "00:00" NO se inserta como transcripcion
// valida (el caso real que rompia el terminal: el prompt recibia "00:00").
func TestVoiceTranscribeHandlerSilencioNoPanica(t *testing.T) {
	restore := stubVoiceProviders(t,
		"key-minimax", "", "",
		func(string, string, []byte, string) (string, error) { return "00:00", nil },
		func(string, string, string, string) (string, error) { return "", fmt.Errorf("sin voz") },
		func(string, []byte, string) (string, error) { return "", fmt.Errorf("sin voz") },
	)
	defer restore()

	srv := httptest.NewServer(http.HandlerFunc(GulinAIVoiceTranscribeHandler))
	defer srv.Close()

	out := postSilence(t, srv)
	if out.Success {
		t.Fatalf("se esperaba success=false, se obtuvo true con transcript=%q", out.Transcript)
	}
	if out.Transcript != "" {
		t.Fatalf("se esperaba transcript vacio, se obtuvo %q", out.Transcript)
	}
	if len(out.Attempts) == 0 {
		t.Fatal("se esperaba al menos un intento registrado")
	}
	joined := strings.Join(out.Attempts, " | ")
	if !strings.Contains(joined, "no se detecto voz") {
		t.Fatalf("los intentos deberian reportar ausencia de voz, se obtuvo: %s", joined)
	}
}

// TestVoiceTranscribeHandlerMiniMaxOK verifica el camino feliz: el proveedor
// devuelve texto real y el handler lo devuelve sin tocarlo.
func TestVoiceTranscribeHandlerMiniMaxOK(t *testing.T) {
	restore := stubVoiceProviders(t,
		"key-minimax", "", "",
		func(string, string, []byte, string) (string, error) { return "hola guilin, que tal", nil },
		func(string, string, string, string) (string, error) { return "", fmt.Errorf("no debe llamarse") },
		func(string, []byte, string) (string, error) { return "", fmt.Errorf("no debe llamarse") },
	)
	defer restore()

	srv := httptest.NewServer(http.HandlerFunc(GulinAIVoiceTranscribeHandler))
	defer srv.Close()

	out := postSilence(t, srv)
	if !out.Success {
		t.Fatalf("se esperaba success=true, error=%q", out.Error)
	}
	if out.Transcript != "hola guilin, que tal" {
		t.Fatalf("transcript inesperado: %q", out.Transcript)
	}
	if out.Provider != "minimax" {
		t.Fatalf("provider inesperado: %q", out.Provider)
	}
}

// TestVoiceTranscribeHandlerFallbackWhisper verifica que, si MiniMax falla,
// se prueba el siguiente proveedor y el resultado se atribuye a el.
func TestVoiceTranscribeHandlerFallbackWhisper(t *testing.T) {
	restore := stubVoiceProviders(t,
		"key-minimax", "", "key-openai",
		func(string, string, []byte, string) (string, error) { return "", fmt.Errorf("timeout") },
		func(string, string, string, string) (string, error) { return "", fmt.Errorf("no debe llamarse") },
		func(string, []byte, string) (string, error) { return "texto de whisper", nil },
	)
	defer restore()

	srv := httptest.NewServer(http.HandlerFunc(GulinAIVoiceTranscribeHandler))
	defer srv.Close()

	out := postSilence(t, srv)
	if !out.Success {
		t.Fatalf("se esperaba success=true, error=%q", out.Error)
	}
	if out.Transcript != "texto de whisper" {
		t.Fatalf("transcript inesperado: %q", out.Transcript)
	}
	if out.Provider != "openai-whisper" {
		t.Fatalf("provider inesperado: %q", out.Provider)
	}
}

// TestVoiceTranscribeLive es opt-in: solo corre con GULIN_TEST_VOICE_LIVE=1 y
// credenciales reales. Verifica que el handler no entra en panic contra las
// APIs de verdad, sin depender del texto devuelto (el ASR puede alucinar
// frases sobre audio mudo y volver el test flaky).
func TestVoiceTranscribeLive(t *testing.T) {
	if os.Getenv("GULIN_TEST_VOICE_LIVE") != "1" {
		t.Skip("requiere GULIN_TEST_VOICE_LIVE=1 y credenciales reales")
	}
	if findMiniMaxApiKey() == "" && findGoogleApiKey() == "" && findOpenAIApiKey() == "" {
		t.Skip("no hay credenciales de ASR configuradas")
	}

	srv := httptest.NewServer(http.HandlerFunc(GulinAIVoiceTranscribeHandler))
	defer srv.Close()

	out := postSilence(t, srv)
	if out.Success && strings.TrimSpace(out.Transcript) == "" {
		t.Fatal("success=true con transcript vacio")
	}
	t.Logf("live: success=%v provider=%q transcript=%q", out.Success, out.Provider, out.Transcript)
}
