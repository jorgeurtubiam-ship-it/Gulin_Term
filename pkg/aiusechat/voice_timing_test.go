//go:build voiceintegration

// Copyright 2026, GuLiN Terminal
// SPDX-License-Identifier: Apache-2.0

package aiusechat

import (
	"encoding/base64"
	"os"
	"testing"
	"time"
)

func TestVoiceTiming(t *testing.T) {
	start := time.Now()
	key := findMiniMaxApiKey()
	t.Logf("findMiniMaxApiKey: %v (len=%d)", time.Since(start), len(key))

	wav, err := os.ReadFile("/tmp/gulin_prueba.wav")
	if err != nil {
		t.Skip("sin wav de prueba")
	}
	start = time.Now()
	txt, err := transcribeAudioWithMiniMax(key, "asr-1.0", wav, "audio/wav")
	t.Logf("minimax asr: %v err=%v txt=%q", time.Since(start), err, txt)

	start = time.Now()
	wkey := findOpenAIApiKey()
	t.Logf("findOpenAIApiKey: %v (len=%d)", time.Since(start), len(wkey))

	start = time.Now()
	wtxt, werr := transcribeAudioWithWhisper(wkey, wav, "audio/wav")
	t.Logf("whisper: %v err=%v txt=%q", time.Since(start), werr, wtxt)

	_ = base64.StdEncoding
}
