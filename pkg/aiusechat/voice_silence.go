// Copyright 2026, GuLiN Terminal
// SPDX-License-Identifier: Apache-2.0

package aiusechat

import (
	"strconv"
	"strings"
)

// isSilentTranscript indica si el texto devuelto por un proveedor de ASR
// (MiniMax, Whisper, Gemini) es en realidad la marca de tiempo de un audio
// sin voz.
//
// MiniMax responde 200 con "00:00" y Whisper con "0:00" / "00:00.000" cuando
// no detecta habla. Sin este filtro el terminal insertaria ese texto basura
// en el prompt del usuario como si fuera una frase dictada.
func isSilentTranscript(text string) bool {
	t := strings.ToLower(strings.TrimSpace(text))
	if t == "" {
		return true
	}

	// Quitamos comillas, corchetes, parentesis y puntuacion habitual.
	t = strings.Trim(t, " \t\r\n\"'[](){}<>*_")
	t = strings.TrimSpace(t)

	switch t {
	case "", "silence", "silencio", "silent", "blank_audio", "blank audio",
		"no speech", "no speech detected", "no audio", "sin audio", "sin voz",
		"null", "nil", "none", "n/a", "na", "-", "...", "…":
		return true
	}

	return isZeroTimestamp(t)
}

// isZeroTimestamp detecta timestamps de audio vacio: "00:00", "0:00",
// "00:00.000", "00:00:00". Si algun componente es distinto de cero el
// timestamp describe una posicion real del audio y se conserva.
func isZeroTimestamp(t string) bool {
	parts := strings.Split(t, ":")
	if len(parts) < 2 || len(parts) > 3 {
		return false
	}
	for _, p := range parts {
		p = strings.TrimSpace(p)
		if p == "" {
			return false
		}
		v, err := strconv.ParseFloat(p, 64)
		if err != nil {
			return false
		}
		if v != 0 {
			return false
		}
	}
	return true
}
