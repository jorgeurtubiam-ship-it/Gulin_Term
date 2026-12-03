// Copyright 2026, GuLiN Terminal
// SPDX-License-Identifier: Apache-2.0

package aiusechat

import "testing"

func TestIsSilentTranscript(t *testing.T) {
	silent := []string{
		"",
		"   ",
		"00:00",
		"0:00",
		"00:00.000",
		"00:00:00",
		"[BLANK_AUDIO]",
		"(silencio)",
		"Silence",
		"no speech",
		"null",
		"...",
	}
	for _, s := range silent {
		if !isSilentTranscript(s) {
			t.Errorf("isSilentTranscript(%q) = false, se esperaba true", s)
		}
	}

	spoken := []string{
		"hola mundo",
		"00:00:12",
		"01:23",
		"las 3 de la tarde",
		"12:00",
	}
	for _, s := range spoken {
		if isSilentTranscript(s) {
			t.Errorf("isSilentTranscript(%q) = true, se esperaba false", s)
		}
	}
}
