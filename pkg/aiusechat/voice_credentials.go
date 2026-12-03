// Copyright 2026, GuLiN Terminal
// SPDX-License-Identifier: Apache-2.0

package aiusechat

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/gulindev/gulin/pkg/secretstore"
)

const (
	// voiceCredentialTTL evita repetir la resolucion de credenciales en cada
	// peticion de voz. Resolver una credencial puede tardar hasta 15s cuando el
	// SecretStore no tiene servidor RPC conectado (EncryptionTimeout).
	voiceCredentialTTL = 10 * time.Minute
)

type voiceCredential struct {
	value   string
	expires time.Time
}

var (
	voiceCredentialMu    sync.Mutex
	voiceCredentialCache = map[string]voiceCredential{}
)

// cachedVoiceCredential resuelve la credencial una sola vez y la reutiliza
// durante voiceCredentialTTL. Es clave para que el panel de voz responda al
// instante en vez de bloquearse 15-60s por cada intento de transcripcion.
func cachedVoiceCredential(name string, resolve func() string) string {
	voiceCredentialMu.Lock()
	if c, ok := voiceCredentialCache[name]; ok && time.Now().Before(c.expires) {
		voiceCredentialMu.Unlock()
		return c.value
	}
	voiceCredentialMu.Unlock()

	value := resolve()

	voiceCredentialMu.Lock()
	voiceCredentialCache[name] = voiceCredential{value: value, expires: time.Now().Add(voiceCredentialTTL)}
	voiceCredentialMu.Unlock()
	return value
}

// invalidateVoiceCredentialCache limpia la cache (usado por los tests).
func invalidateVoiceCredentialCache() {
	voiceCredentialMu.Lock()
	voiceCredentialCache = map[string]voiceCredential{}
	voiceCredentialMu.Unlock()
}

// voiceCredentialFromEnv devuelve la primera variable de entorno no vacia.
func voiceCredentialFromEnv(names ...string) string {
	for _, envVar := range names {
		if val := strings.TrimSpace(os.Getenv(envVar)); val != "" {
			return val
		}
	}
	return ""
}

// voiceCredentialFromConfig busca el token en los archivos gulinai.json conocidos.
// La lectura es local y por lo tanto instantanea (a diferencia del SecretStore).
func voiceCredentialFromConfig(matcher func(name, provider string) bool) string {
	homeDir, _ := os.UserHomeDir()
	candidatePaths := []string{
		filepath.Join(homeDir, "Gulin_Workspace", "config", "gulinai.json"),
		filepath.Join(homeDir, ".gulin", "gulinai.json"),
		filepath.Join(homeDir, ".config", "gulin", "gulinai.json"),
	}

	for _, path := range candidatePaths {
		content, err := os.ReadFile(path)
		if err != nil {
			continue
		}
		var configMap map[string]map[string]interface{}
		if err := json.Unmarshal(content, &configMap); err != nil {
			continue
		}
		for key, val := range configMap {
			provider, _ := val["ai:provider"].(string)
			token, _ := val["ai:apitoken"].(string)
			if token == "" {
				continue
			}
			if matcher(key, provider) {
				return token
			}
		}
	}
	return ""
}

// persistVoiceCredential guarda la credencial en el SecretStore sin bloquear la
// peticion: la escritura cifra y sincroniza con el servidor RPC, lo que puede
// tardar segundos si no hay servidor conectado.
func persistVoiceCredential(name, value string) {
	go func() {
		_ = secretstore.SetSecret(name, value)
	}()
}

// voiceCredentialFromSecretStore consulta el SecretStore. Es el ultimo recurso
// porque puede bloquear hasta EncryptionTimeout si no hay servidor RPC.
func voiceCredentialFromSecretStore(names ...string) string {
	for _, name := range names {
		if key, exists, _ := secretstore.GetSecret(name); exists && key != "" {
			return key
		}
	}
	return ""
}
