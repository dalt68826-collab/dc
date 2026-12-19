package egress

import (
	"bufio"
	"context"
	"encoding/base64"
	"fmt"
	"net"
	"net/url"
	"strconv"
	"strings"
	"time"
)

// Hop is one proxy in an egress chain.
type Hop struct {
	Scheme   string
	Host     string
	Port     int
	Username string
	Password string
}

// ParseHop normalises the proxy forms endisjet accepts. A bare host:port is
// read as SOCKS5, which is what a provider line almost always is.
func ParseHop(raw string) (Hop, error) {
	text := strings.TrimSpace(raw)
	if text == "" {
		return Hop{}, fmt.Errorf("empty hop")
	}
	if !strings.Contains(text, "://") {
		text = "socks5://" + text
	}
	parsed, err := url.Parse(text)
	if err != nil {
		return Hop{}, fmt.Errorf("hop %q: %w", raw, err)
	}
	scheme := strings.TrimSuffix(parsed.Scheme, ":")
	switch scheme {
	case "socks5", "socks5h", "http", "https":
	default:
		return Hop{}, fmt.Errorf("hop %q: unsupported scheme %q", raw, scheme)
	}
	port := 0
	if parsed.Port() != "" {
		port, err = strconv.Atoi(parsed.Port())
		if err != nil {
			return Hop{}, fmt.Errorf("hop %q: bad port", raw)
		}
	} else if scheme == "socks5" || scheme == "socks5h" {
		port = 1080
	} else {
		port = 8080
	}
	password, _ := parsed.User.Password()
	return Hop{
		Scheme:   scheme,
		Host:     parsed.Hostname(),
		Port:     port,
		Username: parsed.User.Username(),
		Password: password,
	}, nil
}

func ParseChain(entries []string) ([]Hop, error) {
	hops := make([]Hop, 0, len(entries))
	for _, entry := range entries {
		hop, err := ParseHop(entry)
		if err != nil {
			return nil, err
		}
		hops = append(hops, hop)
	}
	return hops, nil
}

// DialChain opens a TCP connection to target through hops in order. Each hop is
// reached through the previous one, so the list reads entry point first.
func DialChain(ctx context.Context, hops []Hop, target string, timeout time.Duration) (net.Conn, error) {
	if len(hops) == 0 {
		dialer := &net.Dialer{Timeout: timeout}
		return dialer.DialContext(ctx, "tcp", target)
	}
	var conn net.Conn
	var err error
	for index, hop := range hops {
		address := net.JoinHostPort(hop.Host, strconv.Itoa(hop.Port))
		if index == 0 {
			dialer := &net.Dialer{Timeout: timeout}
			conn, err = dialer.DialContext(ctx, "tcp", address)
		} else {
			conn, err = connectVia(ctx, conn, hop, address, timeout)
		}
		if err != nil {
			return nil, fmt.Errorf("hop %d (%s): %w", index, address, err)
		}
	}
	return connectVia(ctx, conn, hops[len(hops)-1], target, timeout)
}

// connectVia negotiates one hop of a chain without closing the underlying
// socket, and returns a connection that can carry the next negotiation.
func connectVia(ctx context.Context, conn net.Conn, hop Hop, target string, timeout time.Duration) (net.Conn, error) {
	if conn == nil {
		return nil, fmt.Errorf("chain: no live connection")
	}
	deadline := time.Now().Add(timeout)
	_ = conn.SetDeadline(deadline)
	defer conn.SetDeadline(time.Time{})

	switch hop.Scheme {
	case "http", "https":
		request := fmt.Sprintf("CONNECT %s HTTP/1.1\r\nHost: %s\r\n", target, target)
		if hop.Username != "" {
			token := base64.StdEncoding.EncodeToString([]byte(hop.Username + ":" + hop.Password))
			request += "Proxy-Authorization: Basic " + token + "\r\n"
		}
		request += "Proxy-Connection: keep-alive\r\n\r\n"
		if _, err := conn.Write([]byte(request)); err != nil {
			return nil, err
		}
		reader := bufio.NewReader(conn)
		line, err := reader.ReadString('\n')
		if err != nil {
			return nil, err
		}
		if !strings.Contains(line, " 200") {
			return nil, fmt.Errorf("CONNECT refused: %s", strings.TrimSpace(line))
		}
		for {
			header, err := reader.ReadString('\n')
			if err != nil {
				return nil, err
			}
			if header == "\r\n" || header == "\n" {
				break
			}
		}
		return &bufferedConn{Conn: conn, reader: reader}, nil
	default:
		return socks5(ctx, conn, hop, target)
	}
}

type bufferedConn struct {
	net.Conn
	reader *bufio.Reader
}

func (c *bufferedConn) Read(p []byte) (int, error) { return c.reader.Read(p) }

// socks5 performs a no-auth or user/pass SOCKS5 handshake on an open conn.
func socks5(ctx context.Context, conn net.Conn, hop Hop, target string) (net.Conn, error) {
	methods := []byte{0x00}
	if hop.Username != "" {
		methods = append(methods, 0x02)
	}
	greeting := append([]byte{0x05, byte(len(methods))}, methods...)
	if _, err := conn.Write(greeting); err != nil {
		return nil, err
	}
	reply := make([]byte, 2)
	if _, err := readFull(conn, reply); err != nil {
		return nil, err
	}
	if reply[0] != 0x05 {
		return nil, fmt.Errorf("socks5: bad version %d", reply[0])
	}
	if reply[1] == 0x02 {
		user := []byte(hop.Username)
		pass := []byte(hop.Password)
		auth := append([]byte{0x01, byte(len(user))}, user...)
		auth = append(auth, byte(len(pass)))
		auth = append(auth, pass...)
		if _, err := conn.Write(auth); err != nil {
			return nil, err
		}
		if _, err := readFull(conn, reply); err != nil {
			return nil, err
		}
		if reply[1] != 0x00 {
			return nil, fmt.Errorf("socks5: auth rejected")
		}
	} else if reply[1] != 0x00 {
		return nil, fmt.Errorf("socks5: no acceptable auth method")
	}

	host, portText, err := net.SplitHostPort(target)
	if err != nil {
		return nil, err
	}
	port, err := strconv.Atoi(portText)
	if err != nil {
		return nil, err
	}
	request := []byte{0x05, 0x01, 0x00}
	if ip := net.ParseIP(host); ip != nil && ip.To4() != nil {
		request = append(request, 0x01)
		request = append(request, ip.To4()...)
	} else {
		request = append(request, 0x03, byte(len(host)))
		request = append(request, host...)
	}
	request = append(request, byte(port>>8), byte(port&0xff))
	if _, err := conn.Write(request); err != nil {
		return nil, err
	}
	head := make([]byte, 4)
	if _, err := readFull(conn, head); err != nil {
		return nil, err
	}
	if head[1] != 0x00 {
		return nil, fmt.Errorf("socks5: connect failed with code %d", head[1])
	}
	var skip int
	switch head[3] {
	case 0x01:
		skip = 4
	case 0x03:
		length := make([]byte, 1)
		if _, err := readFull(conn, length); err != nil {
			return nil, err
		}
		skip = int(length[0])
	case 0x04:
		skip = 16
	default:
		return nil, fmt.Errorf("socks5: unknown address type %d", head[3])
	}
	if _, err := readFull(conn, make([]byte, skip+2)); err != nil {
		return nil, err
	}
	return conn, nil
}

func readFull(conn net.Conn, buffer []byte) (int, error) {
	total := 0
	for total < len(buffer) {
		read, err := conn.Read(buffer[total:])
		total += read
		if err != nil {
			return total, err
		}
	}
	return total, nil
}
