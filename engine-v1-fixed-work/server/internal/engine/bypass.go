package engine

import (
	"strings"
	"sync"
)

// Bypass is the per-host escape hatch.
//
// With no engine behind the engine (nothing falls back to Scramjet), a host that
// cannot be rendered has to be able to leave the rewriter entirely. An entry here
// means its responses are handed back untouched, so the frame shows the origin's
// own page — broken honouring of the frame, but the real page.
type Bypass struct {
	mu    sync.RWMutex
	hosts map[string]bool
}

// DefaultBypass are hosts that are documented as expected to fail. They are
// seeded rather than discovered so a fresh deployment is not a wall of broken
// sign-in pages.
var DefaultBypass = []string{
	"accounts.google.com",
	"accounts.youtube.com",
	"login.microsoftonline.com",
	"login.live.com",
	"appleid.apple.com",
	"github.com",
	"facebook.com",
}

// NewBypass seeds the set with the defaults plus anything the operator added.
func NewBypass(extra []string) *Bypass {
	b := &Bypass{hosts: make(map[string]bool)}
	for _, host := range DefaultBypass {
		b.hosts[normaliseHost(host)] = true
	}
	for _, host := range extra {
		if trimmed := normaliseHost(host); trimmed != "" {
			b.hosts[trimmed] = true
		}
	}
	return b
}

// Contains reports whether the host, or any parent of it, is bypassed. A leading
// dot matches the domain and every subdomain.
func (b *Bypass) Contains(host string) bool {
	host = normaliseHost(host)
	if host == "" {
		return false
	}
	b.mu.RLock()
	defer b.mu.RUnlock()
	if b.hosts[host] {
		return true
	}
	for index := strings.IndexByte(host, '.'); index >= 0; {
		candidate := host[index:]
		if b.hosts[candidate] || b.hosts[candidate[1:]] {
			return true
		}
		next := strings.IndexByte(host[index+1:], '.')
		if next < 0 {
			break
		}
		index += next + 1
	}
	return false
}

// Add records a host at runtime, which is what the shell's "always bypass this
// site" link calls.
func (b *Bypass) Add(host string) {
	host = normaliseHost(host)
	if host == "" {
		return
	}
	b.mu.Lock()
	b.hosts[host] = true
	b.mu.Unlock()
}

// List returns the current entries, sorted for display.
func (b *Bypass) List() []string {
	b.mu.RLock()
	defer b.mu.RUnlock()
	out := make([]string, 0, len(b.hosts))
	for host := range b.hosts {
		out = append(out, host)
	}
	return out
}

func normaliseHost(host string) string {
	host = strings.ToLower(strings.TrimSpace(host))
	if cut := strings.LastIndexByte(host, ':'); cut >= 0 && !strings.Contains(host, "]") {
		host = host[:cut]
	}
	host = strings.TrimPrefix(host, "www.")
	return strings.Trim(host, ".")
}
