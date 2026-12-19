// Package rewrite turns an upstream document into one that points back through
// the proxy.
//
// The rewriter streams: each token is rewritten and written out as it arrives,
// so nothing waits for the whole body and the first bytes reach the browser
// while the origin is still talking. That is the whole speed argument against a
// client-side AST rewriter, which has to download the document somewhere, hand
// it to wasm, and walk a full parse tree before the first paint.
package rewrite

import (
	"net/url"
	"strings"
)

// Prefix is the route every rewritten URL is hung off. Keeping it fixed and
// short means the decoder is a string operation, not a heuristic.
const Prefix = "/e/"

// opaque lists schemes that must not be proxied. WebSocket schemes are absent
// because the client patches WebSocket itself and needs them proxied.
var opaque = map[string]bool{
	"data":       true,
	"blob":       true,
	"javascript": true,
	"mailto":     true,
	"tel":        true,
	"about":      true,
	"chrome":     true,
	"file":       true,
	"magnet":     true,
	"intent":     true,
}

// Encode writes the proxy form of an absolute URL.
func Encode(abs *url.URL) string {
	path := abs.EscapedPath()
	if path == "" {
		path = "/"
	}
	var b strings.Builder
	b.Grow(len(path) + len(abs.Host) + 12)
	b.WriteString(Prefix)
	b.WriteString(abs.Scheme)
	b.WriteByte('/')
	b.WriteString(abs.Host)
	b.WriteString(path)
	if abs.RawQuery != "" {
		b.WriteByte('?')
		b.WriteString(abs.RawQuery)
	}
	if abs.Fragment != "" {
		b.WriteByte('#')
		b.WriteString(abs.Fragment)
	}
	return b.String()
}

// Resolve turns one attribute value into its proxy form. The bool is false when
// the value needs no rewrite: empty, a bare fragment, an opaque scheme, or a URL
// that is already ours.
func Resolve(raw string, base *url.URL) (string, bool) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" || strings.HasPrefix(trimmed, "#") {
		return "", false
	}
	if strings.HasPrefix(trimmed, Prefix) {
		return "", false
	}
	ref, err := url.Parse(trimmed)
	if err != nil {
		return "", false
	}
	if ref.Scheme != "" {
		if opaque[ref.Scheme] {
			return "", false
		}
		// A scheme with no authority ("data:", "mailto:") is opaque too.
		if ref.Host == "" && ref.Scheme != "http" && ref.Scheme != "https" {
			return "", false
		}
	}
	abs := base.ResolveReference(ref)
	if abs.Host == "" {
		return "", false
	}
	if abs.Scheme != "http" && abs.Scheme != "https" {
		return "", false
	}
	return Encode(abs), true
}

// Decode splits a proxy path back into the URL it stands for. Anything that is
// not ours returns false, so callers can fall through to a same-origin serve.
func Decode(path string) (*url.URL, bool) {
	if !strings.HasPrefix(path, Prefix) {
		return nil, false
	}
	rest := path[len(Prefix):]
	slash := strings.IndexByte(rest, '/')
	if slash < 0 {
		return nil, false
	}
	scheme := rest[:slash]
	if scheme != "http" && scheme != "https" {
		return nil, false
	}
	rest = rest[slash+1:]
	host := rest
	tail := "/"
	if end := strings.IndexAny(rest, "/?#"); end >= 0 {
		host = rest[:end]
		tail = rest[end:]
	}
	if host == "" {
		return nil, false
	}
	if strings.HasPrefix(tail, "?") || strings.HasPrefix(tail, "#") {
		tail = "/" + tail
	}
	abs, err := url.Parse(scheme + "://" + host + tail)
	if err != nil {
		return nil, false
	}
	return abs, true
}
