// endisjet-agent: a home egress.
//
// Run it on your own machine and the relay exits through your own line. A
// residential IP is the single strongest signal available to raise a Cloudflare
// bot score, and it beats every ClientHello trick, because a datacenter ASN is
// a bigger penalty than any fingerprint polish can buy back.
//
// Direction of travel is deliberate: the agent dials *out* to the relay and
// keeps one long-lived WebSocket. Nothing has to be port-forwarded, no public
// address is needed, and a consumer NAT or changing IP is fine because the
// agent reconnects on its own.
package main

import (
	"encoding/binary"
	"flag"
	"io"
	"log"
	"net"
	"sync"
	"time"

	"github.com/gorilla/websocket"
)

var (
	relayURL = flag.String("relay", "", "wss:// relay URL, e.g. wss://relay.example.com/vault")
	token    = flag.String("token", "", "shared token, must match VAULT_AGENT_TOKEN on the relay")
)

func main() {
	flag.Parse()
	if *relayURL == "" {
		log.Fatal("--relay is required")
	}
	backoff := time.Second
	for {
		if err := run(); err != nil {
			log.Printf("agent: %v (retrying in %s)", err, backoff)
			time.Sleep(backoff)
			if backoff < 30*time.Second {
				backoff *= 2
			}
			continue
		}
		backoff = time.Second
	}
}

func run() error {
	header := map[string][]string{"X-Endisjet-Agent": {"1"}}
	if *token != "" {
		header["Authorization"] = []string{"Bearer " + *token}
	}
	socket, _, err := websocket.DefaultDialer.Dial(*relayURL, header)
	if err != nil {
		return err
	}
	defer socket.Close()
	log.Printf("agent: connected to %s", *relayURL)

	var writeMu sync.Mutex
	send := func(kind byte, id uint32, payload []byte) error {
		message := make([]byte, 9+len(payload))
		message[0] = kind
		binary.BigEndian.PutUint32(message[1:5], id)
		binary.BigEndian.PutUint32(message[5:9], uint32(len(payload)))
		copy(message[9:], payload)
		writeMu.Lock()
		defer writeMu.Unlock()
		return socket.WriteMessage(websocket.BinaryMessage, message)
	}

	for {
		_, message, err := socket.ReadMessage()
		if err != nil {
			return err
		}
		if len(message) < 9 || message[0] != 0x01 {
			continue
		}
		id := binary.BigEndian.Uint32(message[1:5])
		go func() {
			// The agent dials only. The relay has already decided the target,
			// so there is no routing table to keep in sync.
			conn, err := net.DialTimeout("tcp", targetOf(message[9:]), 15*time.Second)
			if err != nil {
				_ = send(0x07, id, []byte{0, 0, 0, 3})
				return
			}
			defer conn.Close()
			_ = send(0x02, id, []byte{0, 101, 0, 0, 0, 0})
			buffer := make([]byte, 32*1024)
			for {
				read, err := conn.Read(buffer)
				if read > 0 {
					if sendErr := send(0x03, id, buffer[:read]); sendErr != nil {
						return
					}
				}
				if err == io.EOF {
					_ = send(0x06, id, nil)
					return
				}
				if err != nil {
					return
				}
			}
		}()
	}
}

func targetOf(payload []byte) string {
	if len(payload) < 2 {
		return ""
	}
	length := int(binary.BigEndian.Uint16(payload[0:2]))
	if 2+length > len(payload) {
		return ""
	}
	return string(payload[2 : 2+length])
}
