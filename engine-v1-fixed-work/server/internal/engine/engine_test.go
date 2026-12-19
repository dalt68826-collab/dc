package engine

import (
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
)

func TestSetCookieIsNotCached(t *testing.T) {
	cache := NewCache(1 << 20)
	header := http.Header{}
	header.Set("Set-Cookie", "sid=1")
	if cache.Put(Key("p", "u"), 200, header, []byte("<html>")) {
		t.Fatal("cookie response was cached")
	}
	if _, hit := cache.Get(Key("p", "u"), http.Header{}); hit {
		t.Fatal("served from cache")
	}
}

func TestPlainResponseIsCachedAndVaryIsHonoured(t *testing.T) {
	cache := NewCache(1 << 20)
	header := http.Header{}
	header.Set("Vary", "Accept-Language")
	header.Set("Accept-Language", "en")
	if !cache.Put(Key("p", "u"), 200, header, []byte("<html>")) {
		t.Fatal("not cached")
	}
	en := http.Header{}
	en.Set("Accept-Language", "en")
	if _, hit := cache.Get(Key("p", "u"), en); !hit {
		t.Fatal("vary match missed")
	}
	fr := http.Header{}
	fr.Set("Accept-Language", "fr")
	if _, hit := cache.Get(Key("p", "u"), fr); hit {
		t.Fatal("vary mismatch served anyway")
	}
}

func TestCacheEvictsUnderCeiling(t *testing.T) {
	cache := NewCache(4096)
	body := make([]byte, 1500)
	for i := 0; i < 10; i++ {
		cache.Put(Key("p", string(rune('a'+i))), 200, http.Header{}, body)
	}
	_, _, evicted, used := cache.Stats()
	if evicted == 0 {
		t.Fatal("nothing evicted")
	}
	if used > 4096 {
		t.Fatalf("ceiling breached: %d", used)
	}
}

func TestLimitsCapAndRelease(t *testing.T) {
	limits := NewLimits(2)
	req := httptest.NewRequest("GET", "/", nil)
	req.RemoteAddr = "10.0.0.1:1234"

	first, ok := limits.Acquire(req)
	if !ok {
		t.Fatal("first refused")
	}
	if _, ok := limits.Acquire(req); !ok {
		t.Fatal("second refused")
	}
	if _, ok := limits.Acquire(req); ok {
		t.Fatal("third allowed over cap")
	}
	first()
	if _, ok := limits.Acquire(req); !ok {
		t.Fatal("slot not released")
	}
}

func TestBypassMatchesSubdomains(t *testing.T) {
	b := NewBypass([]string{"example.com"})
	for _, host := range []string{"example.com", "www.example.com", "a.b.example.com"} {
		if !b.Contains(host) {
			t.Fatalf("%s not bypassed", host)
		}
	}
	if b.Contains("notexample.com") {
		t.Fatal("false positive")
	}
}

func TestSameOriginIsByteIdentical(t *testing.T) {
	root := t.TempDir()
	game := `<html><body><img src="sprite.png"><script src="/engine.js"></script></body></html>`
	path := filepath.Join(root, "game.html")
	if err := os.WriteFile(path, []byte(game), 0o644); err != nil {
		t.Fatal(err)
	}

	origin := NewOrigin(root)
	recorder := httptest.NewRecorder()
	if !origin.Serve(recorder, httptest.NewRequest("GET", "/game.html", nil)) {
		t.Fatal("not served")
	}
	if recorder.Body.String() != game {
		t.Fatalf("body changed: %s", recorder.Body.String())
	}
	if origin.Exists("/e/https/example.com") {
		t.Fatal("proxy path treated as a file")
	}
}
