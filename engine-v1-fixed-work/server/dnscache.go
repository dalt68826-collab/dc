package main

import (
	"context"
	"net"
	"sync"
	"time"
)

// dnsCache keeps a short-lived host -> addresses map so a page with forty
// subresources on one host performs one lookup instead of forty. Failures are
// cached too, briefly, so a dead host does not stall every stream behind it.
type dnsCache struct {
	mu      sync.Mutex
	entries map[string]*dnsEntry
	ttl     time.Duration
	failTTL time.Duration
	resolve func(ctx context.Context, host string) ([]string, error)
}

type dnsEntry struct {
	addrs   []string
	expires time.Time
	err     error
}

func newDNSCache(ttl time.Duration) *dnsCache {
	return &dnsCache{
		entries: make(map[string]*dnsEntry),
		ttl:     ttl,
		failTTL: 5 * time.Second,
		resolve: func(ctx context.Context, host string) ([]string, error) {
			return net.DefaultResolver.LookupHost(ctx, host)
		},
	}
}

func (c *dnsCache) lookup(ctx context.Context, host string) ([]string, error) {
	c.mu.Lock()
	if entry, ok := c.entries[host]; ok && entry.expires.After(time.Now()) {
		c.mu.Unlock()
		return entry.addrs, entry.err
	}
	c.mu.Unlock()

	addrs, err := c.resolve(ctx, host)

	c.mu.Lock()
	defer c.mu.Unlock()
	ttl := c.ttl
	if err != nil {
		ttl = c.failTTL
	}
	c.entries[host] = &dnsEntry{addrs: addrs, err: err, expires: time.Now().Add(ttl)}
	if len(c.entries) > 2048 {
		now := time.Now()
		for host, entry := range c.entries {
			if entry.expires.Before(now) {
				delete(c.entries, host)
			}
		}
	}
	return addrs, err
}
