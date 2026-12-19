# Deploying

Two containers: the engine and Caddy. One host, one origin, TLS at the edge. The default `server/Dockerfile` enables `VAULT_ENGINE=1`. Browser script assets are also registered before the engine-mode check, so `/bootstrap.js`, `/cfshield-detect.js`, and the worker files remain available even if a host accidentally starts relay-only mode. `/favicon.ico` returns 204 when no icon is bundled.

```bash
docker network create endisjet
docker build -t endisjet/engine -f server/Dockerfile server
docker run -d --name app --network endisjet \
  -v /srv/site:/site:ro \
  -e VAULT_PROFILE=chrome_131 \
  -e VAULT_CACHE_MB=512 \
  endisjet/engine
docker run -d --name caddy --network endisjet -p 443:443 -p 80:80 \
  -e SITE_HOST=proxy.example.com \
  -v "$PWD/Caddyfile:/etc/caddy/Caddyfile:ro" \
  caddy:2
```

`SITE_HOST` is required. Caddy gets a certificate on its own. Until DNS points at
the box, keep the app on loopback and test over `http://localhost`.

## Why the socket must be on the same host

The service worker only registers on a secure origin, and a `ws://` relay is
blocked as mixed content from an https page. Sharing the listener removes both
problems and removes CORS as a concept: nothing crosses an origin.

## Before it is public

* `VAULT_CACHE_MB` sized to the box, not to the traffic. The ceiling is enforced
  by LRU eviction, but a cache larger than RAM is still a page fault per hit.
* `VAULT_STREAMS_PER_IP` down toward 16 if the CPU is small. The cap is per
  address and evaded by a NAT, so it stops accidents, not people.
* `VAULT_DIAL_TIMEOUT` down to 10s. The default of 15s holds a slot through a
  dying proxy for too long.
* Read `/healthz`. `hits`, `misses`, `evicted` and `peak` are the four numbers
  that say whether this deployment is working.

## Upgrades

Send `SIGTERM`. The engine stops accepting, drains for up to 30 seconds, then
exits, so a redeploy does not cut a page mid-download. `docker stop` sends exactly
that.

## Proxies

`VAULT_UPSTREAM` is where endisjet lives. Up to three hops, `socks5h` preferred so
DNS resolves at the proxy. With no proxy set the engine egresses from the host's
own address, which is fine for a home relay and weak from a datacenter — a
datacenter ASN is exactly what Cloudflare penalises.


## Verify the deployed asset routes

After deployment, these should return HTTP 200 with JavaScript content types: `/bootstrap.js`, `/cfshield-detect.js`, `/sw.js`, `/rewrite-worker.js`, and `/tokenizer.js`. `/favicon.ico` should return HTTP 204. If the script URLs still return 404, the request is reaching a different service/release than this binary, or an edge routing rule is intercepting those paths. Check `/healthz` and the container's startup log to confirm which service handled the request.
