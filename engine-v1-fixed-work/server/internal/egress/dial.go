package egress

import (
	"context"
	"net"
	"strings"
	"sync"
	"time"

	http "github.com/bogdanfinn/fhttp"
	"github.com/bogdanfinn/fhttp/http2"
	utls "github.com/bogdanfinn/utls"
)

// Dialer makes upstream requests look like the browser the profile describes,
// down to the TLS handshake. Standard crypto/tls gives an unfixable ClientHello
// and net/http gives no control over header order, so the handshake and the
// transport both come from the fhttp/utls pair here.
//
// One Dialer per session. Profiles are pinned at session start so the handshake,
// the header order and the UA never disagree across the life of a page.
type Dialer struct {
	Profile Profile
	Hops    []Hop
	Timeout time.Duration

	mu      sync.Mutex
	clients map[string]*http.Client
}

func NewDialer(profileID string, hops []Hop, timeout time.Duration) *Dialer {
	return &Dialer{
		Profile: Lookup(profileID),
		Hops:    hops,
		Timeout: timeout,
		clients: make(map[string]*http.Client),
	}
}

// tlsConn dials through the hop chain and runs the forged handshake.
//
// ALPN advertises h2 first: a browser offers it and Cloudflare picks it, and a
// Go client offering only http/1.1 is a signal in itself.
func (d *Dialer) tlsConn(ctx context.Context, addr string) (net.Conn, error) {
	raw, err := DialChain(ctx, d.Hops, addr, d.Timeout)
	if err != nil {
		return nil, err
	}

	host, _, splitErr := net.SplitHostPort(addr)
	if splitErr != nil {
		host = addr
	}

	config := &utls.Config{
		ServerName: host,
		NextProtos: []string{"h2", "http/1.1"},
	}

	// Chrome shuffles its extension order per connection; Safari and Firefox do
	// not. Passing the wrong one here is a fingerprint mismatch of its own.
	randomOrder := d.Profile.Family == "chrome"

	conn := utls.UClient(raw, config, helloFor(d.Profile), randomOrder, false)
	if err := conn.HandshakeContext(ctx); err != nil {
		raw.Close()
		return nil, err
	}
	return conn, nil
}

// client returns a keep-alive client for a scheme, creating it once. Reuse is
// what makes the relay faster than a per-request dial.
func (d *Dialer) client(scheme string) *http.Client {
	d.mu.Lock()
	defer d.mu.Unlock()
	if existing, ok := d.clients[scheme]; ok {
		return existing
	}

	var transport http.RoundTripper

	if scheme == "https" {
		// A bare http2.Transport is used rather than upgrading an http.Transport:
		// the upgrade path type-asserts the connection to *crypto/tls.Conn, and
		// the conn here is a *utls.UConn, so the assertion fails and the upgrade
		// silently falls back to HTTP/1.1. Talking to the h2 transport directly
		// keeps HTTP/2 multiplexing, which is the whole point of the transport.
		h2 := &http2.Transport{
			DialTLS: func(network, addr string, _ *utls.Config) (net.Conn, error) {
				return d.tlsConn(context.Background(), addr)
			},
			// SETTINGS are part of the fingerprint: the defaults are unmistakably
			// Go. Order matters on the wire, so it is pinned too.
			Settings: map[http2.SettingID]uint32{
				http2.SettingHeaderTableSize:   d.Profile.H2.HeaderTableSize,
				http2.SettingEnablePush:        d.Profile.H2.EnablePush,
				http2.SettingInitialWindowSize: d.Profile.H2.InitialWindowSize,
				http2.SettingMaxHeaderListSize: d.Profile.H2.MaxHeaderListSize,
			},
			SettingsOrder: []http2.SettingID{
				http2.SettingHeaderTableSize,
				http2.SettingEnablePush,
				http2.SettingInitialWindowSize,
				http2.SettingMaxHeaderListSize,
			},
			InitialWindowSize: d.Profile.H2.InitialWindowSize,
			HeaderTableSize:   d.Profile.H2.HeaderTableSize,
			ConnectionFlow:    d.Profile.H2.ConnectionWindow,
			PushHandler:       &http2.DefaultPushHandler{},
		}
		transport = h2
	} else {
		transport = &http.Transport{
			DialContext: func(ctx context.Context, network, addr string) (net.Conn, error) {
				return DialChain(ctx, d.Hops, addr, d.Timeout)
			},
			MaxIdleConns:          256,
			MaxIdleConnsPerHost:   16,
			IdleConnTimeout:       90 * time.Second,
			ExpectContinueTimeout: time.Second,
		}
	}

	client := &http.Client{
		Transport: transport,
		CheckRedirect: func(*http.Request, []*http.Request) error {
			// The rewriter wants the 3xx itself, not the follow-up.
			return http.ErrUseLastResponse
		},
	}
	d.clients[scheme] = client
	return client
}

// RoundTrip builds a request with the profile's identity and header order and
// sends it. Identity headers fill in only what the caller did not set, so a
// page's own headers survive while the profile still owns the shape.
func (d *Dialer) RoundTrip(ctx context.Context, method, target string, headers [][2]string, body net.Conn) (*http.Response, error) {
	request, err := http.NewRequestWithContext(ctx, method, target, nil)
	if err != nil {
		return nil, err
	}

	present := make(map[string]bool, len(headers))
	for _, header := range headers {
		present[lower(header[0])] = true
	}
	for _, header := range d.Profile.IdentityHeaders("") {
		if !present[lower(header[0])] {
			headers = append(headers, header)
			present[lower(header[0])] = true
		}
	}

	order := make([]string, 0, len(headers))
	for _, header := range d.Profile.Sort(headers) {
		name := lower(header[0])
		switch name {
		case "connection", "content-length", "header-order:":
			// Written by the transport itself, or it is the order key below.
			continue
		case "host":
			// The transport derives :authority from the URL; a Host header would
			// be emitted twice.
			order = append(order, "host")
			continue
		}
		request.Header.Add(name, header[1])
		order = append(order, name)
	}

	// fhttp reads the emission order from this pseudo header. Without it the
	// headers go out in map order, which is the very thing being disguised.
	if len(order) > 0 {
		request.Header["Header-Order:"] = order
	}

	scheme := "https"
	if strings.HasPrefix(strings.ToLower(target), "http://") {
		scheme = "http"
	}
	return d.client(scheme).Do(request)
}

func helloFor(profile Profile) utls.ClientHelloID {
	switch profile.Family {
	case "chrome":
		return utls.HelloChrome_Auto
	case "firefox":
		return utls.HelloFirefox_Auto
	case "safari":
		return utls.HelloSafari_Auto
	default:
		return utls.HelloRandomizedALPN
	}
}

// Close drops every pooled connection.
func (d *Dialer) Close() {
	d.mu.Lock()
	defer d.mu.Unlock()
	for _, client := range d.clients {
		switch transport := client.Transport.(type) {
		case *http.Transport:
			transport.CloseIdleConnections()
		case *http2.Transport:
			transport.CloseIdleConnections()
		}
	}
	d.clients = make(map[string]*http.Client)
}

// DialTLS satisfies the shape the relay hands to callers that manage their own
// client; kept here so the forged handshake has exactly one implementation.
func (d *Dialer) DialTLS(ctx context.Context, addr string) (net.Conn, error) {
	return d.tlsConn(ctx, addr)
}
