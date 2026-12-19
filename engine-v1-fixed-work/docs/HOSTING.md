# Hosting the relay

The relay needs a host with a `wss://` endpoint. It is a small Go binary and
needs about 40 MB of RAM at rest.

## Docker

```
docker build -t endisjet-relay server
docker run -p 8080:8080 -e VAULT_UPSTREAM="socks5://user:pass@host:1080" endisjet-relay
```

Put it behind Caddy, nginx or a platform that terminates TLS, or set
`VAULT_CERT` and `VAULT_KEY` and let it terminate TLS itself. Browsers require
`wss://` for a service worker page, so plain `ws://` is only for local testing.

## Environment

| Key | Default | Meaning |
| --- | --- | --- |
| `VAULT_ADDR` | `:8080` | listen address |
| `VAULT_CERT` / `VAULT_KEY` | - | terminate TLS in-process |
| `VAULT_PROFILE` | `safari_18_2` | browser profile to forge |
| `VAULT_UPSTREAM` | - | comma separated egress chain |
| `VAULT_MAX_CONNS` | 512 | per-process connection ceiling |
| `VAULT_MAX_STREAMS` | 256 | recorded per connection |
| `VAULT_DIAL_TIMEOUT` | 15s | upstream dial timeout |
| `VAULT_IDLE_TIMEOUT` | 90s | idle keep-alive |
| `VAULT_BODY_BUFFER` | 262144 | read buffer per stream |
| `VAULT_VERBOSE` | - | log stream errors |

`/healthz` returns `ok`, for platform probes.

## Free tiers

Railway, Fly and Koyeb all run the Dockerfile. A free tier is a datacenter IP,
so expect Cloudflare to be unimpressed until you point `VAULT_UPSTREAM` at a
residential proxy or run the agent.

## The home agent

`server/cmd/endisjet-agent` dials out to the relay from your own machine, so
nothing needs port forwarding and a changing home IP is fine because the agent
reconnects. Your own line is a residential IP, which is the single strongest
signal available.

```
go run ./cmd/endisjet-agent --relay wss://relay.example.com/vault --token ...
```

The token is checked against `VAULT_AGENT_TOKEN` (the relay reads it; the agent
sends it as a bearer).
