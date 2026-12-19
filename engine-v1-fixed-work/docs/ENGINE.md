# The engine

endisjet does not wrap Scramjet and does not fall back to it. It is a complete
browser proxy with its own rewriter, its own client, and the vault transport and
endisjet egress chain underneath.

## Why it is faster

Scramjet rewrites in the browser. It ships a wasm rewriter, runs an oxc AST parse
over every document on the client's CPU, and only then lets the page render. That
cost is paid per page, on the weakest machine in the path.

endisjet moves the rewrite to the relay. The Go tokeniser streams the document:
each token is rewritten and written out as it arrives. The browser downloads no
wasm and parses no AST, and the first bytes arrive while the origin is still
talking.

Three consequences, taken deliberately:

* **No wasm in the client.** Only `sw.js`, `bootstrap.js` and a small worker.
* **The cache is the real win.** A rewritten document is keyed on URL and profile
  and reused. The second visitor costs a map lookup. Cold first loads are *not*
  faster than Scramjet; repeats are, by a wide margin.
* **Nothing is buffered.** Documents stream; binaries, ranges and non-HTML bodies
  pass through byte for byte.

## What the rewriter touches

Every URL-bearing surface, and nothing else:

`href`, `src`, `srcset`, `imagesrcset`, `action`, `formaction`, `poster`,
`manifest`, `ping`, `xlink:href`, `data-src`, `data-href`, inline `style`, inline
`<style>`, inline `<script>` literals, `<meta http-equiv=refresh>`, and redirect
`Location` headers.

Dropped on the way out: `integrity` (a rewritten body is not the hashed body) and
`crossorigin`. A CSP `<meta>` and the CSP response header are removed so the page
can be framed — see [the CSP note](#the-csp-note).

A `<base>` element is injected pointing at the document's proxy directory, so
runtime-built relative URLs land inside the right host.

## What the client does

`bootstrap.js` patches `fetch`, `XMLHttpRequest`, `WebSocket`, `EventSource`,
`Worker`, `importScripts`, `eval`, `Function`, `document.write`, `postMessage` and
`history`. The repair worker scans only text produced after load, using an offset
walk in `tokenizer.js` that skips comments, strings, regex and templates. No
parser anywhere.

## Flags

| variable | default | meaning |
|---|---|---|
| `VAULT_ENGINE` | unset | any value turns engine mode on |
| `VAULT_SITE_ROOT` | `site` | directory served same-origin, untouched |
| `VAULT_CACHE_MB` | `256` | rewritten-document ceiling, `0` disables |
| `VAULT_STREAMS_PER_IP` | `24` | concurrent requests per address |
| `VAULT_MAX_REWRITE_KB` | `8192` | bodies larger than this stream but are not cached |
| `VAULT_BYPASS` | — | comma separated hosts seeded into the bypass list |

Routing, which is the whole surface: `/` and `/shell.html` are the shell, `/e/` is
the proxy, `/bypass` reads and adds hosts, `/vault` is the socket, `/healthz`
reports counters, everything else is the site root.

## The CSP note

A CSP header refers to the origin's own paths, so inside the frame it blocks
almost everything. It is removed rather than translated. That is a real
loosening: inline script allowed by the origin's policy now runs, and script the
policy would have blocked also runs. It is documented here rather than in a
footnote because it is the one security property this design gives up.

## Cost

CPU moves to the relay, and hit rate decides the size of the win. A cold cache on
a busy host is a slower host, not a faster one.

## Measured

`node tools/bench-engine.js`, on the build machine (Linux, Node 22), through the
shipped files:

| what | figure |
|---|---|
| repair scan, 21 KiB of script | 2,011 ops/s |
| repair scan, 15 KiB of markup | 2,595 ops/s |
| repair rewrite, 15 KiB of markup | 2,329 ops/s |
| `classify`, challenge response | 478,787 ops/s |

The scanner walks roughly 45 MB of script bytes per second, which is the number
that matters: it is the only rewriting left in the browser, and it runs in a
worker.

Not measured here, because there is no Go toolchain in the build sandbox: the
streaming rewriter's token throughput and the cache hit path. Both have benchmarks
in the shipped tests — `go test ./internal/rewrite -bench .` and
`go test ./internal/engine -bench .`. No figure below is invented to fill the gap.

## Layout

The plan sketched the engine under `engine/`. It lives under `server/` instead,
as part of the same Go module, so it can import the vault mux and the endisjet
dialer without a second module and a replace directive:

```
server/engine.go                 route table, health, drain; VAULT_ENGINE turns it on
server/internal/rewrite/         urlmap, attrs, html, css
server/internal/engine/          cache, etag, bypass, limits, sameorigin, proxy
server/internal/web/static/      shell, worker, tokenizer, bootstrap, detector
```

`src/vault/` and `src/endisjet/` are untouched, as promised.
