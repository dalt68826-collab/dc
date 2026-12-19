package engine

import (
	"bytes"
	"compress/flate"
	"compress/gzip"
	"context"
	"errors"
	"io"
	"log"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/endisjet/vault-relay/internal/egress"
	"github.com/endisjet/vault-relay/internal/rewrite"
)

// Options configures a Server.
type Options struct {
	ProfileID   string
	Hops        []egress.Hop
	DialTimeout time.Duration
	SiteRoot    string
	CacheBytes  int64
	PerIP       int
	BypassHosts []string
	MaxRewrite  int64
	Verbose     bool
}

// Server answers proxied requests.
type Server struct {
	opts    Options
	profile egress.Profile
	dialer  *egress.Dialer
	cache   *Cache
	bypass  *Bypass
	limits  *Limits
	origin  *Origin
}

// New builds a Server. One dialer is shared across requests on purpose: it owns
// the connection pool, so keeping it is what makes a second request to a host
// cost a round trip instead of a handshake.
func New(opts Options) *Server {
	if opts.MaxRewrite <= 0 {
		opts.MaxRewrite = 8 << 20
	}
	return &Server{
		opts:    opts,
		profile: egress.Lookup(opts.ProfileID),
		dialer:  egress.NewDialer(opts.ProfileID, opts.Hops, opts.DialTimeout),
		cache:   NewCache(opts.CacheBytes),
		bypass:  NewBypass(opts.BypassHosts),
		limits:  NewLimits(opts.PerIP),
		origin:  NewOrigin(opts.SiteRoot),
	}
}

// Close releases pooled upstream connections.
func (s *Server) Close() { s.dialer.Close() }

// Cache exposes counters for the health endpoint.
func (s *Server) Cache() *Cache { return s.cache }

// Bypass exposes the host set so the shell can add to it.
func (s *Server) Bypass() *Bypass { return s.bypass }

// Limits exposes the caps for sweeping and stats.
func (s *Server) Limits() *Limits { return s.limits }

// Origin exposes static serving.
func (s *Server) Origin() *Origin { return s.origin }

// stripHeaders are removed so the document survives being framed. The CSP meta
// element is dropped in the rewriter as well; this covers the header form.
var stripHeaders = map[string]bool{
	"content-security-policy":             true,
	"content-security-policy-report-only": true,
	"x-frame-options":                     true,
	"cross-origin-opener-policy":          true,
	"cross-origin-embedder-policy":        true,
	"cross-origin-resource-policy":        true,
	"strict-transport-security":           true,
}

// ServeProxy handles one /e/ request.
func (s *Server) ServeProxy(w http.ResponseWriter, req *http.Request) {
	release, ok := s.limits.Acquire(req)
	if !ok {
		http.Error(w, "too many concurrent requests, retry shortly", http.StatusTooManyRequests)
		return
	}
	defer release()

	target, ok := rewrite.Decode(req.URL.Path)
	if !ok {
		http.Error(w, "bad proxy path", http.StatusBadRequest)
		return
	}
	if req.URL.RawQuery != "" && target.RawQuery == "" {
		target.RawQuery = req.URL.RawQuery
	}
	if target.Host == "" {
		http.Error(w, "bad proxy path", http.StatusBadRequest)
		return
	}

	bypassed := s.bypass.Contains(target.Host)

	method := req.Method
	if method == "" {
		method = http.MethodGet
	}
	cacheable := (method == http.MethodGet || method == http.MethodHead) && !bypassed

	key := Key(s.opts.ProfileID, target.String())
	if cacheable {
		if found, hit := s.cache.Get(key, req.Header); hit {
			validator := PickETag(found.header)
			if NotModified(req.Header, validator) {
				for name, values := range found.header {
					if stripHeaders[strings.ToLower(name)] {
						continue
					}
					w.Header()[name] = append([]string(nil), values...)
				}
				w.WriteHeader(http.StatusNotModified)
				return
			}
			for name, values := range found.header {
				if stripHeaders[strings.ToLower(name)] {
					continue
				}
				w.Header()[name] = append([]string(nil), values...)
			}
			w.Header().Set("X-Engine", "hit")
			w.WriteHeader(found.status)
			if method != http.MethodHead {
				_, _ = w.Write(found.body)
			}
			return
		}
	}

	ctx, cancel := context.WithTimeout(req.Context(), s.opts.DialTimeout)
	defer cancel()

	headers := s.outboundHeaders(req, target)
	response, err := s.dialer.RoundTrip(ctx, method, target.String(), headers, nil)
	if err != nil {
		s.fail(w, target, err)
		return
	}
	defer response.Body.Close()

	out := w.Header()
	for name, values := range response.Header {
		if stripHeaders[strings.ToLower(name)] {
			continue
		}
		if strings.EqualFold(name, "Set-Cookie") {
			// Cookies belong to the origin, not to us; the client keeps them
			// keyed on the proxy path.
			out["Set-Cookie"] = append(out["Set-Cookie"], values...)
			continue
		}
		out[name] = append([]string(nil), values...)
	}
	if location := out.Get("Location"); location != "" {
		if base, perr := url.Parse(target.String()); perr == nil {
			if next, ok := rewrite.Resolve(location, base); ok {
				out.Set("Location", next)
			}
		}
	}
	w.Header().Set("X-Engine", "miss")

	contentType := response.Header.Get("Content-Type")
	isHTML := strings.Contains(strings.ToLower(contentType), "text/html")
	cssLike := strings.Contains(strings.ToLower(contentType), "text/css")

	body := response.Body
	if encoding := strings.ToLower(response.Header.Get("Content-Encoding")); encoding == "gzip" {
		reader, gerr := gzip.NewReader(body)
		if gerr == nil {
			defer reader.Close()
			body = reader
			w.Header().Del("Content-Encoding")
		}
	} else if encoding == "deflate" {
		reader := flate.NewReader(body)
		defer reader.Close()
		body = reader
		w.Header().Del("Content-Encoding")
	}

	// A range response or a binary body is forwarded byte for byte.
	if !isHTML && !cssLike || response.StatusCode == http.StatusPartialContent {
		if response.ContentLength > 0 {
			w.Header().Set("Content-Length", itoa(response.ContentLength))
		}
		w.WriteHeader(response.StatusCode)
		if method != http.MethodHead {
			_, _ = io.Copy(w, body)
		}
		return
	}

	w.Header().Del("Content-Length")
	w.WriteHeader(response.StatusCode)
	if method == http.MethodHead {
		return
	}

	sink := &teeWriter{dst: w, limit: s.opts.MaxRewrite}
	if cacheable {
		sink.buffer = &bytes.Buffer{}
	}

	base := target
	if cssLike {
		if err := rewrite.RewriteCSS(sink, readAll(body), base); err != nil && s.opts.Verbose {
			log.Printf("css %s: %v", target, err)
		}
	} else if err := rewrite.Document(sink, body, base); err != nil && s.opts.Verbose {
		log.Printf("html %s: %v", target, err)
	}

	if cacheable && sink.buffer != nil && sink.buffer.Len() > 0 {
		s.cache.Put(key, response.StatusCode, w.Header(), sink.buffer.Bytes())
	}
}

// outboundHeaders builds the upstream request head: the profile's identity
// first, then the browser's own headers, with the profile winning where they
// collide so the UA can never drift from the handshake.
func (s *Server) outboundHeaders(req *http.Request, target *url.URL) [][2]string {
	identity := s.profile.IdentityHeaders(target.String())
	reserved := make(map[string]bool, len(identity))
	out := make([][2]string, 0, len(identity)+len(req.Header))
	for _, header := range identity {
		reserved[strings.ToLower(header[0])] = true
		out = append(out, header)
	}
	for name, values := range req.Header {
		lower := strings.ToLower(name)
		if hopHeaders[lower] || lower == "host" || lower == "accept-encoding" {
			continue
		}
		if reserved[lower] && lower != "cookie" {
			continue
		}
		for _, value := range values {
			out = append(out, [2]string{name, value})
		}
	}
	// Always gzip: the rewriter needs plain text, and offering brotli here would
	// mean shipping a decoder for every document.
	out = append(out, [2]string{"accept-encoding", "gzip"})
	return s.profile.Sort(out)
}

func (s *Server) fail(w http.ResponseWriter, target *url.URL, err error) {
	host := target.Host
	if s.bypass.Contains(host) {
		s.bypass.Add(host)
	}
	status := http.StatusBadGateway
	if errors.Is(err, context.DeadlineExceeded) {
		status = http.StatusGatewayTimeout
	}
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.WriteHeader(status)
	_, _ = io.WriteString(w, failurePage(target.String(), err))
}

func readAll(r io.Reader) []byte {
	data, _ := io.ReadAll(io.LimitReader(r, 16<<20))
	return data
}

// teeWriter streams to the client and, while the body is still small enough,
// keeps a copy for the cache.
type teeWriter struct {
	dst    io.Writer
	buffer *bytes.Buffer
	limit  int64
}

func (t *teeWriter) Write(p []byte) (int, error) {
	if t.buffer != nil && int64(t.buffer.Len()+len(p)) > t.limit {
		t.buffer = nil
	}
	if t.buffer != nil {
		t.buffer.Write(p)
	}
	return t.dst.Write(p)
}

func itoa(value int64) string {
	var digits [20]byte
	index := len(digits)
	if value == 0 {
		return "0"
	}
	for value > 0 {
		index--
		digits[index] = byte('0' + value%10)
		value /= 10
	}
	return string(digits[index:])
}
