# vault + endisjet

A Scramjet transport called **vault**, with an egress layer called
**endisjet**.

Drop-in for `EpoxyClient` and `LibcurlClient`: same options, same
`request()`/`connect()`, same default export. Swap the import line and nothing
else changes.

What is different is everything underneath. One request is one stream
multiplexed in a pooled connection, priority scheduled and flow controlled, so a
large image never blocks the stylesheet behind it. Anything that is not HTML,
CSS or JS bypasses the rewriter entirely. Responses are cached in the service
worker with stale-while-revalidate and in-flight coalescing.

It also does the two things the stock transports leave to you: Cloudflare
clearance and a switchable egress IP.

## Layout

```
src/vault/       transport: codec, scheduler, pool, VaultClient
src/rewriter/    passthrough rules and the rewrite cache
src/cfshield/    challenge detection, executor, clearance jar, badge
src/captcha/     captcha hardening patches
src/endisjet/    egress selection, health, pinning, cloaks, regions
server/          Go relay + optional home agent
docs/            what works, what the ceiling is
tools/           profile drift test and benchmark
```

## Wiring it up

```js
const { default: VaultClient } = await import("/vault/index.mjs");
const transport = new VaultClient({ wisp: wispUrl });
const controller = new Controller({ serviceworker, transport });
```

`{ wisp }` is accepted so an existing config keeps working. Use `{ relay }` for
a vault relay; the relay speaks its own protocol, not Wisp.

You need a relay: see `docs/HOSTING.md`. Until one is up, point it at any Wisp
server and only the multiplexed transport is active.

## Status

* Transport: complete, interchangeable with both upstream generations.
* Cloudflare: raises the score, clears ordinary managed challenges, needs a
  click for hard ones. `docs/CLOUDFLARE.md` has the honest list.
* Captcha: hardening, not solving. `docs/CAPTCHA.md`.
* Relay: written and reviewed, not compiled in this session - run `go mod tidy`
  and `go build ./...` before deploying.

## Tests

```
node tools/test-profiles.js   # JS and Go profile tables must agree
node tools/test-regions.js    # regions.json and regions.js must agree
node tools/bench.js           # codec and scheduler throughput
```

## Licence

AGPL-3.0-or-later, matching both upstreams.
