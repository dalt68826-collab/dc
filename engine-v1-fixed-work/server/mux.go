package main

import (
	"encoding/binary"
	"errors"
	"fmt"
	"sync"
	"time"

	"github.com/endisjet/vault-relay/internal/egress"
)

// Frame types. Mirrors src/vault/constants.js.
const (
	frameOpen     = 0x01
	frameMeta     = 0x02
	frameData     = 0x03
	frameWindow   = 0x04
	framePriority = 0x05
	frameEnd      = 0x06
	frameRst      = 0x07
	framePing     = 0x08
	frameConfig   = 0x09
	frameGoaway   = 0x0a

	headerSize   = 9
	maxFrameSize = 64 * 1024
)

var errFrameTooLarge = errors.New("frame too large")

// stream is one request or WebSocket tunnel inside a connection. The window is
// the credit the client has granted for DATA we may send; it is the relay-side
// half of the flow control pair.
type stream struct {
	id      uint32
	origin  string
	window  int
	mu      sync.Mutex
	cond    *sync.Cond
	closed  bool
	started time.Time
}

func newStream(id uint32, origin string) *stream {
	s := &stream{id: id, origin: origin, window: 256 * 1024, started: time.Now()}
	s.cond = sync.NewCond(&s.mu)
	return s
}

func (s *stream) credit(n int) {
	s.mu.Lock()
	s.window += n
	s.cond.Broadcast()
	s.mu.Unlock()
}

// take blocks until at least one byte of credit exists, and returns how much
// may be sent. A closed stream returns (0, false).
func (s *stream) take(want int) (int, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	for s.window <= 0 && !s.closed {
		s.cond.Wait()
	}
	if s.closed {
		return 0, false
	}
	grant := want
	if grant > s.window {
		grant = s.window
	}
	s.window -= grant
	return grant, true
}

func (s *stream) release() {
	s.mu.Lock()
	s.closed = true
	s.cond.Broadcast()
	s.mu.Unlock()
}

// writeFrame serialises one frame onto the socket. One mutex per connection is
// enough: frames are already small and the scheduler on the client decides
// order, so the relay does not reorder anything.
func writeFrame(w *writeLock, frameType byte, id uint32, payload []byte) error {
	if len(payload) > maxFrameSize {
		return errFrameTooLarge
	}
	header := make([]byte, headerSize)
	header[0] = frameType
	binary.BigEndian.PutUint32(header[1:5], id)
	binary.BigEndian.PutUint32(header[5:9], uint32(len(payload)))
	w.mu.Lock()
	defer w.mu.Unlock()
	if _, err := w.conn.Write(header); err != nil {
		return err
	}
	if len(payload) > 0 {
		if _, err := w.conn.Write(payload); err != nil {
			return err
		}
	}
	return nil
}

type writeLock struct {
	mu   sync.Mutex
	conn interface{ Write([]byte) (int, error) }
}

// readOpen decodes an OPEN payload: method | url | headers | priority | hint.
func readOpen(payload []byte) (method, target string, headers [][2]string, priority byte, err error) {
	offset := 0
	readString := func() (string, error) {
		if offset+2 > len(payload) {
			return "", fmt.Errorf("truncated string length")
		}
		length := int(binary.BigEndian.Uint16(payload[offset : offset+2]))
		offset += 2
		if offset+length > len(payload) {
			return "", fmt.Errorf("truncated string")
		}
		value := string(payload[offset : offset+length])
		offset += length
		return value, nil
	}

	if method, err = readString(); err != nil {
		return
	}
	if target, err = readString(); err != nil {
		return
	}
	if offset+2 > len(payload) {
		err = fmt.Errorf("truncated header count")
		return
	}
	count := int(binary.BigEndian.Uint16(payload[offset : offset+2]))
	offset += 2
	for i := 0; i < count; i++ {
		var name, value string
		if name, err = readString(); err != nil {
			return
		}
		if value, err = readString(); err != nil {
			return
		}
		headers = append(headers, [2]string{name, value})
	}
	if offset < len(payload) {
		priority = payload[offset]
	}
	return
}

func appendString(buffer []byte, value string) []byte {
	length := make([]byte, 2)
	binary.BigEndian.PutUint16(length, uint16(len(value)))
	return append(append(buffer, length...), value...)
}

func encodeMeta(status int, statusText string, headers [][2]string) []byte {
	payload := make([]byte, 0, 128)
	code := make([]byte, 2)
	binary.BigEndian.PutUint16(code, uint16(status))
	payload = append(payload, code...)
	payload = appendString(payload, statusText)
	count := make([]byte, 2)
	binary.BigEndian.PutUint16(count, uint16(len(headers)))
	payload = append(payload, count...)
	for _, header := range headers {
		payload = appendString(payload, header[0])
		payload = appendString(payload, header[1])
	}
	return payload
}

// readConfig decodes the TLV settings the client sends on connect.
func readConfig(payload []byte) map[string]string {
	settings := make(map[string]string)
	if len(payload) < 2 {
		return settings
	}
	count := int(binary.BigEndian.Uint16(payload[0:2]))
	offset := 2
	for i := 0; i < count; i++ {
		if offset+2 > len(payload) {
			return settings
		}
		nameLen := int(binary.BigEndian.Uint16(payload[offset : offset+2]))
		offset += 2
		if offset+nameLen > len(payload) {
			return settings
		}
		name := string(payload[offset : offset+nameLen])
		offset += nameLen
		if offset+2 > len(payload) {
			return settings
		}
		valueLen := int(binary.BigEndian.Uint16(payload[offset : offset+2]))
		offset += 2
		if offset+valueLen > len(payload) {
			return settings
		}
		settings[name] = string(payload[offset : offset+valueLen])
		offset += valueLen
	}
	return settings
}

var _ = egress.Lookup
