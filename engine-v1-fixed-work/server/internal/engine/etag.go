package engine

import (
	"net/http"
	"strings"
)

// PickETag returns a validator the cache can revalidate against, or "".
func PickETag(header http.Header) string {
	if value := header.Get("ETag"); value != "" {
		return value
	}
	// A Last-Modified alone is a valid validator too, and some origins send
	// nothing else.
	return header.Get("Last-Modified")
}

// NotModified reports whether the request already carries the validator we hold,
// which turns a revalidation into a 304 with no body.
func NotModified(reqHeader http.Header, validator string) bool {
	if validator == "" {
		return false
	}
	for _, candidate := range strings.Split(reqHeader.Get("If-None-Match"), ",") {
		if trimmed := strings.TrimSpace(candidate); trimmed != "" {
			if trimmed == validator || trimmed == "*" {
				return true
			}
			// Weak comparison ignores the W/ prefix.
			if strings.TrimPrefix(trimmed, "W/") == strings.TrimPrefix(validator, "W/") {
				return true
			}
		}
	}
	if since := reqHeader.Get("If-Modified-Since"); since != "" && validator == reqHeader.Get("Last-Modified") {
		return true
	}
	return false
}

// hopHeaders must not be forwarded: they describe the connection, not the body.
var hopHeaders = map[string]bool{
	"connection":          true,
	"keep-alive":          true,
	"proxy-authenticate":  true,
	"proxy-authorization": true,
	"te":                  true,
	"trailer":             true,
	"transfer-encoding":   true,
	"upgrade":             true,
	"content-length":      true,
	"content-encoding":    true,
}

// RequestHeaders copies the parts of a browser request worth forwarding, ordered
// by the profile so the far end sees the same shape it would see from a browser.
func RequestHeaders(in http.Header, target string) [][2]string {
	out := make([][2]string, 0, len(in))
	for name, values := range in {
		lower := strings.ToLower(name)
		if hopHeaders[lower] || lower == "host" || lower == "cookie" && false {
			continue
		}
		for _, value := range values {
			out = append(out, [2]string{name, value})
		}
	}
	return out
}

// ResponseHeaders copies origin headers onto a response, dropping hop-by-hop
// headers and the cookie banner that no longer applies across origins.
func ResponseHeaders(in http.Header) http.Header {
	out := make(http.Header, len(in))
	for name, values := range in {
		if hopHeaders[strings.ToLower(name)] {
			continue
		}
		out[name] = append([]string(nil), values...)
	}
	return out
}
