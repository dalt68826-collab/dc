package engine

import (
	"container/list"
	"net/http"
	"strings"
	"sync"
)

// Cache holds rewritten documents, keyed on the origin URL and the profile.
//
// On a public deployment this is the whole speed story: the second visitor to a
// URL costs a map lookup instead of a fetch, a TLS handshake and a rewrite. The
// cost is that a cached copy is shared between users, which is why anything
// carrying Set-Cookie is deliberately not stored.
type Cache struct {
	mu      sync.Mutex
	ceiling int64
	used    int64
	items   map[string]*list.Element
	order   *list.List
	hits    int64
	misses  int64
	evicted int64
}

type entry struct {
	key    string
	status int
	header http.Header
	body   []byte
	vary   []string
	values map[string]string
}

// NewCache returns a cache bounded by ceiling bytes. A ceiling of zero disables
// storage but keeps the accounting.
func NewCache(ceiling int64) *Cache {
	return &Cache{
		ceiling: ceiling,
		items:   make(map[string]*list.Element),
		order:   list.New(),
	}
}

// Key builds the storage key. The profile is part of it because the same URL
// under a different fingerprint can produce a different body.
func Key(profile, rawURL string) string {
	return profile + "\x00" + rawURL
}

// Get returns a stored response when it matches the request, including every
// header the stored response varies on.
func (c *Cache) Get(key string, reqHeader http.Header) (*entry, bool) {
	if c.ceiling == 0 {
		return nil, false
	}
	c.mu.Lock()
	defer c.mu.Unlock()

	element, ok := c.items[key]
	if !ok {
		c.misses++
		return nil, false
	}
	found := element.Value.(*entry)
	for _, name := range found.vary {
		if found.values[name] != reqHeader.Get(name) {
			c.misses++
			return nil, false
		}
	}
	c.order.MoveToFront(element)
	c.hits++
	return found, true
}

// Put stores a response. A response that sets cookies is skipped: it is per-user,
// and serving one visitor's session to another is worse than a miss.
func (c *Cache) Put(key string, status int, header http.Header, body []byte) bool {
	if c.ceiling == 0 || status != http.StatusOK || len(body) == 0 {
		return false
	}
	if len(header.Values("Set-Cookie")) > 0 {
		return false
	}
	if strings.EqualFold(header.Get("Cache-Control"), "no-store") {
		return false
	}

	found := &entry{
		key:    key,
		status: status,
		header: header.Clone(),
		body:   body,
	}
	found.header.Del("Set-Cookie")
	if vary := header.Get("Vary"); vary != "" && vary != "*" {
		for _, name := range strings.Split(vary, ",") {
			if trimmed := strings.TrimSpace(name); trimmed != "" {
				found.vary = append(found.vary, trimmed)
			}
		}
	}

	size := int64(len(body)) + 512
	c.mu.Lock()
	defer c.mu.Unlock()

	if existing, ok := c.items[key]; ok {
		old := existing.Value.(*entry)
		c.used -= int64(len(old.body)) + 512
		c.order.Remove(existing)
		delete(c.items, key)
	}
	if size > c.ceiling {
		return false
	}
	for c.used+size > c.ceiling {
		oldest := c.order.Back()
		if oldest == nil {
			break
		}
		c.dropLocked(oldest)
	}
	c.items[key] = c.order.PushFront(found)
	c.used += size
	return true
}

func (c *Cache) dropLocked(element *list.Element) {
	found := element.Value.(*entry)
	c.order.Remove(element)
	delete(c.items, found.key)
	c.used -= int64(len(found.body)) + 512
	c.evicted++
}

// Stats reports counters for /healthz.
func (c *Cache) Stats() (hits, misses, evicted int64, used int64) {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.hits, c.misses, c.evicted, c.used
}
