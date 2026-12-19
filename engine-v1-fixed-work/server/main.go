// endisjet relay: the server half of vault.
//
// One TLS WebSocket carries many multiplexed streams. The relay dials upstream
// through the endisjet chain with the uTLS/fhttp dialer, streams responses back
// as frames, and never buffers a whole body.
//
// Two properties matter and are deliberate:
//
//   - Keep-alive. Upstream connections stay in the transport pool, so the
//     second request to a host costs a frame round trip, not a handshake.
//   - Content-encoding passthrough. The relay asks for br/zstd and forwards the
//     compressed bytes with their encoding intact. The service worker declares
//     the body already decoded, so nothing pays for a second inflate.
package main

import (
	"context"
	"crypto/tls"
	"encoding/binary"
	"errors"
	"io"
	"log"
	"net/http"
	"os"
	"os/signal"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/endisjet/vault-relay/internal/egress"
	"github.com/endisjet/vault-relay/internal/engine"
	"github.com/gorilla/websocket"
)

type relay struct {
	cfg    *Config
	dns    *dnsCache
	hops   []egress.Hop
	mu     sync.Mutex
	conns  int
	live   map[*session]struct{}
	closed bool

	// Set only in engine mode; nil otherwise.
	engine *engine.Server
	assets http.Handler
}

type session struct {
	id      uint64
	profile egress.Profile
	dialer  *egress.Dialer
	streams sync.Map
	writes  writeLock
}

func main() {
	cfg, err := loadConfig()
	if err != nil {
		log.Fatalf("config: %v", err)
	}
	hops, err := egress.ParseChain(cfg.UpstreamProxy)
	if err != nil {
		log.Fatalf("upstream chain: %v", err)
	}

	app := &relay{cfg: cfg, dns: newDNSCache(30 * time.Second), hops: hops, live: make(map[*session]struct{})}
	go app.sweepLoop()

	server := &http.Server{
		Addr:           cfg.Addr,
		Handler:        buildHandler(app, cfg),
		ReadTimeout:    0,
		WriteTimeout:   0,
		IdleTimeout:    cfg.IdleTimeout,
		MaxHeaderBytes: cfg.MaxHeaderBytes,
	}

	// A redeploy should not kill a page mid-load: stop accepting, let live
	// requests finish, then leave.
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	finished := make(chan error, 1)
	go func() {
		if cfg.TLS() {
			server.TLSConfig = &tls.Config{MinVersion: tls.VersionTLS12}
			log.Printf("endisjet listening on %s (tls)", cfg.Addr)
			finished <- server.ListenAndServeTLS(cfg.CertFile, cfg.KeyFile)
			return
		}
		log.Printf("endisjet listening on %s", cfg.Addr)
		finished <- server.ListenAndServe()
	}()

	select {
	case err := <-finished:
		if err != nil && !errors.Is(err, http.ErrServerClosed) {
			log.Fatalf("listen: %v", err)
		}
	case <-ctx.Done():
		log.Printf("draining")
		shutdown, cancel := context.WithTimeout(context.Background(), 30*time.Second)
		defer cancel()
		if err := server.Shutdown(shutdown); err != nil {
			log.Printf("drain: %v", err)
		}
		if app.engine != nil {
			app.engine.Close()
		}
	}
}

var upgrader = websocket.Upgrader{
	ReadBufferSize:  64 * 1024,
	WriteBufferSize: 64 * 1024,
	Subprotocols:    []string{"vault.v1"},
	CheckOrigin:     func(*http.Request) bool { return true },
}

func (r *relay) handleSocket(w http.ResponseWriter, req *http.Request) {
	socket, err := upgrader.Upgrade(w, req, nil)
	if err != nil {
		return
	}
	defer socket.Close()

	r.mu.Lock()
	if r.conns >= r.cfg.MaxConns {
		r.mu.Unlock()
		socket.WriteMessage(websocket.CloseMessage, websocket.FormatCloseMessage(1013, "busy"))
		return
	}
	r.conns++
	r.mu.Unlock()
	defer func() {
		r.mu.Lock()
		r.conns--
		r.mu.Unlock()
	}()

	profileID := r.cfg.Profile
	if hint := socket.Subprotocol(); hint == "" {
		_ = hint
	}
	sess := &session{id: uint64(time.Now().UnixNano()), profile: egress.Lookup(profileID)}
	sess.writes.conn = &wsWriter{socket: socket}
	sess.dialer = egress.NewDialer(profileID, r.hops, r.cfg.DialTimeout)
	defer sess.dialer.Close()

	r.mu.Lock()
	r.live[sess] = struct{}{}
	r.mu.Unlock()
	defer func() {
		r.mu.Lock()
		delete(r.live, sess)
		r.mu.Unlock()
		sess.streams.Range(func(key, _ any) bool {
			if s, ok := key.(*stream); ok {
				s.release()
			}
			return true
		})
	}()

	socket.SetReadLimit(8 * 1024 * 1024)
	for {
		kind, payload, err := socket.ReadMessage()
		if err != nil {
			return
		}
		if kind != websocket.BinaryMessage || len(payload) < headerSize {
			continue
		}
		frameType := payload[0]
		id := binary.BigEndian.Uint32(payload[1:5])
		length := int(binary.BigEndian.Uint32(payload[5:9]))
		if headerSize+length > len(payload) {
			return
		}
		body := payload[headerSize : headerSize+length]

		switch frameType {
		case frameOpen:
			go r.openStream(sess, id, body)
		case frameData:
			if value, ok := sess.streams.Load(id); ok {
				if s, ok := value.(*stream); ok {
					s.credit(len(body))
				}
			}
		case frameWindow:
			if len(body) >= 4 {
				if value, ok := sess.streams.Load(id); ok {
					if s, ok := value.(*stream); ok {
						s.credit(int(binary.BigEndian.Uint32(body)))
					}
				}
			}
		case frameRst:
			if value, ok := sess.streams.LoadAndDelete(id); ok {
				if s, ok := value.(*stream); ok {
					s.release()
				}
			}
		case framePing:
			_ = writeFrame(&sess.writes, framePing, 0, body)
		case frameConfig:
			settings := readConfig(body)
			if profile, ok := settings["profile"]; ok {
				if _, known := egress.Profiles[profile]; known {
					sess.dialer = egress.NewDialer(profile, r.hops, r.cfg.DialTimeout)
				}
			}
		case frameGoaway:
			return
		}
	}
}

func (r *relay) openStream(sess *session, id uint32, payload []byte) {
	method, target, headers, _, err := readOpen(payload)
	if err != nil {
		_ = writeFrame(&sess.writes, frameRst, id, encodeRstBody(0x04))
		return
	}

	host := hostOf(target)
	if host == "" {
		_ = writeFrame(&sess.writes, frameRst, id, encodeRstBody(0x05))
		return
	}

	// Resolve through the cache, so forty subresources on one host are one
	// lookup. A literal IP skips it.
	if _, perr := r.dns.lookup(context.Background(), host); perr != nil && !isIP(host) {
		_ = writeFrame(&sess.writes, frameRst, id, encodeRstBody(0x03))
		return
	}

	s := newStream(id, originOf(target))
	sess.streams.Store(id, s)
	defer sess.streams.Delete(s.id)

	ctx, cancel := context.WithTimeout(context.Background(), r.cfg.DialTimeout)
	defer cancel()

	if strings.EqualFold(method, "CONNECT") {
		r.tunnel(ctx, sess, s, target, headers)
		return
	}

	response, err := sess.dialer.RoundTrip(ctx, method, target, headers, nil)
	if err != nil {
		_ = writeFrame(&sess.writes, frameRst, s.id, encodeRstBody(0x03))
		return
	}
	defer response.Body.Close()

	out := make([][2]string, 0, len(response.Header))
	for name, values := range response.Header {
		for _, value := range values {
			out = append(out, [2]string{name, value})
		}
	}
	if err := writeFrame(&sess.writes, frameMeta, s.id, encodeMeta(response.StatusCode, response.Status, out)); err != nil {
		return
	}

	buffer := make([]byte, r.cfg.BodyBufferBytes)
	for {
		read, readErr := response.Body.Read(buffer)
		if read > 0 {
			grant, ok := s.take(min(read, maxFrameSize))
			if !ok {
				return
			}
			if err := writeFrame(&sess.writes, frameData, s.id, buffer[:grant]); err != nil {
				return
			}
			if grant < read {
				remaining := buffer[grant:read]
				for len(remaining) > 0 {
					size, ok := s.take(min(len(remaining), maxFrameSize))
					if !ok {
						return
					}
					if err := writeFrame(&sess.writes, frameData, s.id, remaining[:size]); err != nil {
						return
					}
					remaining = remaining[size:]
				}
			}
		}
		if readErr != nil {
			if !errors.Is(readErr, io.EOF) && r.cfg.Verbose {
				log.Printf("stream %d: %v", s.id, readErr)
			}
			break
		}
	}
	_ = writeFrame(&sess.writes, frameEnd, s.id, nil)
}

// tunnel proxies a WebSocket upgrade as a raw byte pipe.
func (r *relay) tunnel(ctx context.Context, sess *session, s *stream, target string, _ [][2]string) {
	conn, err := egress.DialChain(ctx, r.hops, target, r.cfg.DialTimeout)
	if err != nil {
		_ = writeFrame(&sess.writes, frameRst, s.id, encodeRstBody(0x03))
		return
	}
	defer conn.Close()

	_ = writeFrame(&sess.writes, frameMeta, s.id, encodeMeta(101, "Switching Protocols", nil))

	var once sync.Once
	pipe := func(from io.Reader, to io.Writer) {
		buffer := make([]byte, 32*1024)
		for {
			read, err := from.Read(buffer)
			if read > 0 {
				if _, werr := to.Write(buffer[:read]); werr != nil {
					once.Do(s.release)
					return
				}
			}
			if err != nil {
				once.Do(s.release)
				return
			}
		}
	}
	go pipe(conn, &frameWriter{sess: sess, s: s})
	pipe(&frameReader{s: s}, conn)
}

type frameReader struct {
	s     *stream
	queue [][]byte
	mu    sync.Mutex
}

func (f *frameReader) Read(p []byte) (int, error) {
	for {
		f.mu.Lock()
		if len(f.queue) > 0 {
			chunk := f.queue[0]
			if len(chunk) <= len(p) {
				copy(p, chunk)
				f.queue = f.queue[1:]
				size := len(chunk)
				f.mu.Unlock()
				return size, nil
			}
			copy(p, chunk[:len(p)])
			f.queue[0] = chunk[len(p):]
			f.mu.Unlock()
			return len(p), nil
		}
		f.mu.Unlock()
		if f.s.closed {
			return 0, io.EOF
		}
		time.Sleep(2 * time.Millisecond)
	}
}

type frameWriter struct {
	sess *session
	s    *stream
}

func (f *frameWriter) Write(p []byte) (int, error) {
	size, ok := f.s.take(min(len(p), maxFrameSize))
	if !ok {
		return 0, io.EOF
	}
	if err := writeFrame(&f.sess.writes, frameData, f.s.id, p[:size]); err != nil {
		return 0, err
	}
	return size, nil
}

type wsWriter struct{ socket *websocket.Conn }

func (w *wsWriter) Write(p []byte) (int, error) {
	w.socket.SetWriteDeadline(time.Now().Add(30 * time.Second))
	if err := w.socket.WriteMessage(websocket.BinaryMessage, p); err != nil {
		return 0, err
	}
	return len(p), nil
}

func encodeRstBody(code uint32) []byte {
	body := make([]byte, 4)
	binary.BigEndian.PutUint32(body, code)
	return body
}

func hostOf(target string) string {
	rest := target
	if index := strings.Index(rest, "://"); index != -1 {
		rest = rest[index+3:]
	}
	if index := strings.IndexAny(rest, "/?#"); index != -1 {
		rest = rest[:index]
	}
	if index := strings.LastIndex(rest, "@"); index != -1 {
		rest = rest[index+1:]
	}
	if index := strings.LastIndex(rest, ":"); index != -1 && !strings.Contains(rest, "]") {
		rest = rest[:index]
	}
	return strings.Trim(rest, "[]")
}

func originOf(target string) string {
	index := strings.Index(target, "://")
	if index == -1 {
		return hostOf(target)
	}
	scheme := target[:index]
	return scheme + "://" + hostOf(target)
}

func isIP(host string) bool {
	return strings.Count(host, ".") == 3 && !strings.ContainsAny(host, "abcdefghijklmnopqrstuvwxyz-")
}

func min(a, b int) int {
	if a < b {
		return a
	}
	return b
}
