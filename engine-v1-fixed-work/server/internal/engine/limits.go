package engine

import (
	"net"
	"net/http"
	"sync"
	"time"
)

// Limits caps concurrent work per client address.
//
// A public deployment has no accounts, so an address is the only identity
// available. That is trivially evaded behind a shared NAT or a proxy pool, which
// is why the caps are generous: they are there to stop one script opening ten
// thousand streams, not to police a household.
type Limits struct {
	mu       sync.Mutex
	perIP    int
	active   map[string]int
	lastSeen map[string]time.Time
	maxInUse int
}

// NewLimits builds a limiter allowing perIP concurrent streams per address.
func NewLimits(perIP int) *Limits {
	if perIP <= 0 {
		perIP = 32
	}
	return &Limits{perIP: perIP, active: make(map[string]int), lastSeen: make(map[string]time.Time)}
}

// Acquire reserves a slot for the request's address. The returned func releases
// it and must always be called.
func (l *Limits) Acquire(req *http.Request) (func(), bool) {
	addr := clientAddr(req)
	l.mu.Lock()
	defer l.mu.Unlock()

	if l.active[addr] >= l.perIP {
		return func() {}, false
	}
	l.active[addr]++
	l.lastSeen[addr] = time.Now()
	if l.active[addr] > l.maxInUse {
		l.maxInUse = l.active[addr]
	}
	var once sync.Once
	return func() {
		once.Do(func() {
			l.mu.Lock()
			if l.active[addr] <= 1 {
				delete(l.active, addr)
			} else {
				l.active[addr]--
			}
			l.mu.Unlock()
		})
	}, true
}

// Sweep forgets addresses idle longer than ttl so the map cannot grow without
// bound on a busy host.
func (l *Limits) Sweep(ttl time.Duration) {
	cutoff := time.Now().Add(-ttl)
	l.mu.Lock()
	defer l.mu.Unlock()
	for addr, seen := range l.lastSeen {
		if seen.Before(cutoff) && l.active[addr] == 0 {
			delete(l.lastSeen, addr)
			delete(l.active, addr)
		}
	}
}

// Stats reports the address count and the highest concurrency seen.
func (l *Limits) Stats() (addresses, peak int) {
	l.mu.Lock()
	defer l.mu.Unlock()
	return len(l.lastSeen), l.maxInUse
}

// clientAddr prefers the leftmost forwarding header, since behind Caddy every
// connection is 127.0.0.1 and the per-IP cap would otherwise be per-process.
func clientAddr(req *http.Request) string {
	if forwarded := req.Header.Get("X-Forwarded-For"); forwarded != "" {
		for index := 0; index < len(forwarded); index++ {
			if forwarded[index] == ',' {
				return trimSpace(forwarded[:index])
			}
		}
		return trimSpace(forwarded)
	}
	if real := req.Header.Get("X-Real-Ip"); real != "" {
		return trimSpace(real)
	}
	host, _, err := net.SplitHostPort(req.RemoteAddr)
	if err != nil {
		return req.RemoteAddr
	}
	return host
}

func trimSpace(value string) string {
	start, end := 0, len(value)
	for start < end && (value[start] == ' ' || value[start] == '\t') {
		start++
	}
	for end > start && (value[end-1] == ' ' || value[end-1] == '\t') {
		end--
	}
	return value[start:end]
}
