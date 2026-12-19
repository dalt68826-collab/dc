# vault API

vault implements **both** transport generations, because Scramjet 2.x and
bare-mux era builds disagree on the shape.

| Generation | Interface | Used by |
| --- | --- | --- |
| proxy-transports | `ready`, `init()`, `request()`, `connect(url, protocols, headers, handlers)` | Scramjet 2.x |
| bare-mux | the same plus `origin` as connect's second argument and `meta()` | Ultraviolet 3.x |

`connect()` detects whether the second argument is a string and treats it as an
origin when it is. `meta()` is always present, so the bare-mux superset is the
implemented one and proxy-transports gets a valid subset.

## Constructing

```js
const { default: VaultClient } = await import("/vault/index.mjs");
const transport = new VaultClient({ wisp: wispUrl });
```

Options: `relay` or `relays` (array), or `wisp` for compatibility. All three
feed the same relay list. `profile` picks a browser identity. `egress` attaches
an endisjet instance. Pool tuning: `minConnections`, `maxConnections`,
`maxStreamsPerConnection`, `idleTimeoutMs`, `connectTimeoutMs`.

## request

```js
const response = await transport.request(
  new URL("https://example.com/"), "GET", null, [["accept", "text/html"]], signal
);
```

Resolves to an object with `status`, `statusText`, `headers` (a `Headers`), `ok`,
`url`, `body` (a `ReadableStream`), `text()`, `json()` and `arrayBuffer()`.
`clone()` throws, deliberately: the body is a live stream and a silent second
read would surprise more than it helps.

Pass an `AbortSignal` to cancel. Cancelling sends an `RST` and frees the window.

## connect

```js
const [send, close] = await transport.connect(new URL("wss://echo.example"), [], {}, {
  onopen(protocol) {},
  onmessage(data) {},
  onclose(code, reason) {},
  onerror(message) {},
});
```

`onmessage` receives an `ArrayBuffer`.

## Egress

```js
const { Endisjet } = await import("@endisjet/vault/endisjet");
const egress = new Endisjet({ probe });
await egress.configure("socks5://host:1080");
```

`id()`, `pick(origin)`, `pin(origin)`, `release(origin)`, `rotate(origin)`,
`failover(origin)`, `kill(on)`, `status()`.

## cfshield

```js
const { CfShield } = await import("@endisjet/vault/cfshield");
const shield = new CfShield({ badge, egress, onRotate });
const { verdict, result } = await shield.fetch(request, url, doFetch);
```

`verdict` is `challenge`, `wafblock` or `clean`. On `challenge`, `result` is a
document to hand back, never a rewriter input.

## service worker

`configure({ transport, cfshield, rewriter })`, `setKillSwitch(bool)`,
`clearCache()`, `getState()`. Messages accepted: `configure`, `killswitch`,
`stats`, `clearcache`, `transport` (with a port).

## Codec

`encodeFrame`, `Decoder`, `encodeOpen`, `decodeOpen`, `encodeMeta`,
`decodeMeta`. Header is nine bytes: type, stream (u32), length (u32).
