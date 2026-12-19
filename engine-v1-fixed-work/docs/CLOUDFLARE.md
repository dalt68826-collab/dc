# Cloudflare

What this clears, what it does not, and why the architecture is shaped around
the difference.

## Why a proxy alone fails

Cloudflare decides most of this before your page exists. Its bot score is fed by
the TLS ClientHello and the HTTP/2 fingerprint of the connection, and its
heuristics engine has rule sets written specifically from "HTTP/2 fingerprints
and Client Hello extensions". When one of those fires, no amount of clean page
behaviour recovers it.

Under a proxy the handshake terminates at the relay, so the origin sees Go's
`crypto/tls` ClientHello instead of Chrome's. That is the whole problem.

## What endisjet does about it

`server/internal/egress` forges the handshake with `bogdanfinn/utls` and orders
headers, pseudo-headers and HTTP/2 SETTINGS with `bogdanfinn/fhttp`. One profile
owns all of it at once: UA string, `Sec-CH-UA`, `Accept-Language`, ClientHello
id, header order, H2 settings. A Chrome UA on a Firefox handshake scores worse
than no spoofing, so the profile is pinned per session and cannot drift
mid-page.

`tools/test-profiles.js` asserts the two profile tables (JS and Go) agree field
for field.

## The routing rules

| Signal | Verdict | Action |
| --- | --- | --- |
| `cf-mitigated: challenge` | challenge | divert to the executor, never the rewriter |
| body contains `__cf_chl_opt` or `/cdn-cgi/challenge-platform/` | challenge | same |
| 403/429/503 with Cloudflare headers and no markers | WAF block | keep egress lock rules, retry from another egress |
| anything else | clean | normal path |

Conflating a block with a challenge is why most stacks loop: a block wants a new
IP, a challenge wants the *same* IP while it renders.

## Clearance and IP are joined at the hip

Cloudflare's own docs say a challenge solved from a different IP than the one it
was served to does not count. So:

* `cf_clearance` is stored keyed to `origin|egress`.
* Rotation stops for an origin while a clearance is live, and the pin outlives
  the cookie by five minutes so the expiry does not hand Cloudflare a fresh IP
  with no clearance.
* An egress that dies takes its clearances with it.
* `/cdn-cgi/**` is never rewritten. `cf_clearance` is minted by code at that
  path; rewrite it and the challenge can never complete.

## Where it stops

Honest list:

* **Under Attack Mode at high security level** is not solved by code. The
  interactive badge is the answer; click once.
* **Datacenter IP reputation** is a fixed penalty no fingerprint buys back.
  Hence the home agent: run it on your own line and the relay exits through a
  residential IP, which is the strongest single signal there is.
* **HTTP/3.** Real Chrome uses QUIC; the relay speaks HTTP/2. Cloudflare can see
  the difference.
* **The weights are unpublished.** Cloudflare changes signals and the profile
  table is a maintenance item, not a fixed answer.

## Debugging

The badge shows `checking`, then `solve`, then `cleared` or `failed`. `checking`
is the automatic attempt; if it sits there the challenge script is not running,
which almost always means `/cdn-cgi/**` is being rewritten somewhere. `failed`
means the egress is bad and rotation would help.
