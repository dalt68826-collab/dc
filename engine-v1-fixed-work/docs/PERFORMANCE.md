# Performance

What vault changes, and how to check it rather than believe it.

## Where the time actually went

A proxy that opens one connection per request pays, for every request: TCP
handshake, TLS handshake, HTTP request, close. Under a `wss://` relay the TLS
handshake is the expensive part and it happens in the relay, on every resource,
for every frame of your page.

vault removes that cost three ways and the third one is the one people forget.

## 1. Multiplexing instead of concurrency

One connection carries many streams. Streams are interleaved by frame, so a
large image does not sit on the socket ahead of a stylesheet. A connection takes
up to `maxStreamsPerConnection` (128 by default) and the pool tops out at
`maxConnections` (8), so the ceiling is 1024 concurrent streams from at most 8
sockets.

Upstream, the relay keeps a `http.Transport` with `MaxIdleConnsPerHost: 16`, so
the second request to a host reuses the socket the first one opened. That is
where the handshake savings land.

## 2. Priority scheduling

Classes run document, style, script, fetch, image, media with weights
16:12:8:6:2:1. Deficit round robin means every class gets a turn per round, so
scripts beat images 4:1 without starving them. Per-stream flow control caps
unacknowledged bytes at 256 KiB, so a slow consumer parks its own stream instead
of filling memory.

## 3. Never rewriting bytes that are not text

Images, fonts, wasm, video, `206` ranges and all of `/cdn-cgi/**` bypass the
rewriter entirely. The rewriter buffers and scans; for a wasm module that is
pure cost. Passthrough also keeps `Content-Length` truthful, because the bytes
are untouched.

The service worker adds a rewrite cache keyed on URL plus `Vary`, with
stale-while-revalidate, ETag revalidation and in-flight coalescing (ten frames
asking for one script produce one upstream fetch).

## Measuring it

`tools/bench.js` measures the three hot paths in isolation, no network needed:

```
node tools/bench.js
```

It reports frames per second for encode and decode, and scheduler dispatches per
second. Run it before and after any change to the codec or scheduler; a
regression there costs time on every byte.

For end-to-end numbers, load a heavy page through a stock transport and through
vault with the same relay, and compare the network panel: request count on the
`wss://` connection, and time to `DOMContentLoaded`. Request count on the socket
is the honest metric for multiplexing; time to first byte on the document is the
honest metric for priority.

## What it costs

A connection warmed at startup is a `wss://` upgrade before the first page
request, so cold start is slightly slower and everything after it is faster.
`minConnections` is 2 by default; set it to 1 if the first paint matters more
than the first burst.

Flow control means a consumer that never reads parks a stream rather than
buffering it. That is the intended behaviour, but a stream that is never read
and never cancelled holds its window until the connection closes.
