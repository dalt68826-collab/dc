// Engine mode: the relay plus the rewriter, on one listener.
//
// VAULT_ENGINE=1 turns the relay into a complete browser proxy. The vault mux
// stays exactly where it was — same path, same framing — and the shell, the
// rewrite route and the static site join it on the same origin. One origin is
// what lets the service worker register and keeps the socket from being a
// cross-origin handshake.
//
// With VAULT_ENGINE unset, this file changes nothing: the relay behaves as it
// always did and "/" still answers with the banner.

package main

import (
	"encoding/json"
	"log"
	"net/http"
	"os"
	"strings"
	"time"

	"github.com/endisjet/vault-relay/internal/engine"
	"github.com/endisjet/vault-relay/internal/web"
)

// engineConfig reads the knobs that only exist in engine mode.
type engineConfig struct {
	SiteRoot   string
	CacheBytes int64
	PerIP      int
	Bypass     []string
	MaxRewrite int64
}

func loadEngineConfig() engineConfig {
	cfg := engineConfig{
		SiteRoot:   env("VAULT_SITE_ROOT", "site"),
		CacheBytes: int64(envInt("VAULT_CACHE_MB", 256)) << 20,
		PerIP:      envInt("VAULT_STREAMS_PER_IP", 24),
		MaxRewrite: int64(envInt("VAULT_MAX_REWRITE_KB", 8192)) << 10,
	}
	if raw := os.Getenv("VAULT_BYPASS"); raw != "" {
		for _, entry := range strings.Split(raw, ",") {
			if trimmed := strings.TrimSpace(entry); trimmed != "" {
				cfg.Bypass = append(cfg.Bypass, trimmed)
			}
		}
	}
	return cfg
}

// buildHandler assembles the route table. Engine mode adds the shell, the rewrite
// route, the bypass endpoint and the static origin; relay mode keeps the banner.
func buildHandler(app *relay, cfg *Config) http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("/vault", app.handleSocket)
	mux.HandleFunc("/healthz", app.health)

	// Browser assets must be reachable even if the host accidentally starts the
	// relay without VAULT_ENGINE. This avoids opaque 404s for the shell's
	// absolute, same-origin script URLs and makes deployment misconfiguration
	// diagnosable. The proxy routes below still require engine mode.
	mux.HandleFunc("/sw.js", func(w http.ResponseWriter, r *http.Request) { serveAsset(w, r, "sw.js") })
	mux.HandleFunc("/bootstrap.js", func(w http.ResponseWriter, r *http.Request) { serveAsset(w, r, "bootstrap.js") })
	mux.HandleFunc("/rewrite-worker.js", func(w http.ResponseWriter, r *http.Request) { serveAsset(w, r, "rewrite-worker.js") })
	mux.HandleFunc("/tokenizer.js", func(w http.ResponseWriter, r *http.Request) { serveAsset(w, r, "tokenizer.js") })
	mux.HandleFunc("/cfshield-detect.js", func(w http.ResponseWriter, r *http.Request) { serveAsset(w, r, "cfshield-detect.js") })
	mux.HandleFunc("/favicon.ico", func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(http.StatusNoContent) })

	if os.Getenv("VAULT_ENGINE") == "" {
		mux.HandleFunc("/", app.banner)
		return mux
	}

	ecfg := loadEngineConfig()
	front := engine.New(engine.Options{
		ProfileID:   cfg.Profile,
		Hops:        app.hops,
		DialTimeout: cfg.DialTimeout,
		SiteRoot:    ecfg.SiteRoot,
		CacheBytes:  ecfg.CacheBytes,
		PerIP:       ecfg.PerIP,
		BypassHosts: ecfg.Bypass,
		MaxRewrite:  ecfg.MaxRewrite,
		Verbose:     cfg.Verbose,
	})
	app.engine = front
	app.assets = web.Handler()

	mux.HandleFunc("/e/", front.ServeProxy)
	mux.HandleFunc("/bypass", func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodPost {
			host := r.URL.Query().Get("host")
			if host == "" {
				http.Error(w, "host required", http.StatusBadRequest)
				return
			}
			front.Bypass().Add(host)
			w.WriteHeader(http.StatusNoContent)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(front.Bypass().List())
	})

	// Static site and shell. Exact asset paths go to the embedded tree, anything
	// else falls through to the origin, then to the shell.
	mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/", "/shell.html":
			serveAsset(w, r, "shell.html")
			return
		}
		if front.Origin().Exists(r.URL.Path) && front.Origin().Serve(w, r) {
			return
		}
		// Unknown path: hand back the shell so a deep link still boots.
		serveAsset(w, r, "shell.html")
	})

	if cfg.Verbose {
		log.Printf("engine mode: site=%s cache=%dMiB perIP=%d bypass=%d", ecfg.SiteRoot, ecfg.CacheBytes>>20, ecfg.PerIP, len(front.Bypass().List()))
	}
	return mux
}

func serveAsset(w http.ResponseWriter, r *http.Request, name string) {
	body, err := web.Read(name)
	if err != nil {
		http.NotFound(w, r)
		return
	}
	switch {
	case strings.HasSuffix(name, ".js"):
		w.Header().Set("Content-Type", "text/javascript; charset=utf-8")
	case strings.HasSuffix(name, ".html"):
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		w.Header().Set("Cross-Origin-Opener-Policy", "same-origin")
		w.Header().Set("Cross-Origin-Embedder-Policy", "require-corp")
	default:
		w.Header().Set("Content-Type", "application/octet-stream")
	}
	if name == "sw.js" {
		// A worker must be served from the root scope it claims.
		w.Header().Set("Service-Worker-Allowed", "/")
	}
	w.Header().Set("Cache-Control", "no-cache")
	_, _ = w.Write(body)
}

// health is the liveness probe, and reports the counters worth watching on a
// public host: cache effectiveness, address count, peak concurrency.
func (r *relay) health(w http.ResponseWriter, _ *http.Request) {
	if r.engine == nil {
		_, _ = w.Write([]byte("ok"))
		return
	}
	hits, misses, evicted, used := r.engine.Cache().Stats()
	addresses, peak := r.engine.Limits().Stats()
	w.Header().Set("Content-Type", "text/plain; charset=utf-8")
	_, _ = w.Write([]byte("ok\n"))
	_, _ = w.Write([]byte("cache hits=" + itoa(hits) + " misses=" + itoa(misses) + " evicted=" + itoa(evicted) + " used=" + itoa(used) + "\n"))
	_, _ = w.Write([]byte("addresses=" + itoa(int64(addresses)) + " peak=" + itoa(int64(peak)) + "\n"))
}

// banner is the relay-mode landing page.
func (r *relay) banner(w http.ResponseWriter, _ *http.Request) {
	w.Header().Set("Content-Type", "text/plain; charset=utf-8")
	_, _ = w.Write([]byte("endisjet relay\nprofile=" + r.cfg.Profile + "\nhops=" + itoa(int64(len(r.hops))) + "\n"))
}

func itoa(v int64) string {
	if v == 0 {
		return "0"
	}
	negative := v < 0
	if negative {
		v = -v
	}
	var digits [20]byte
	index := len(digits)
	for v > 0 {
		index--
		digits[index] = byte('0' + v%10)
		v /= 10
	}
	if negative {
		index--
		digits[index] = '-'
	}
	return string(digits[index:])
}

// sweepLoop forgets idle addresses so the limiter map cannot grow forever.
func (r *relay) sweepLoop() {
	if r.engine == nil {
		return
	}
	ticker := time.NewTicker(2 * time.Minute)
	defer ticker.Stop()
	for range ticker.C {
		r.engine.Limits().Sweep(10 * time.Minute)
	}
}
