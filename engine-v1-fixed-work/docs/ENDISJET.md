# endisjet

The egress layer. Every IP a request leaves from is decided here.

## Naming and credit

endisjet sits strictly below vault: it never appears in code a Scramjet build
imports. Credit for the Endis line of work belongs to AJ H (1ajh) and this layer
is named to match; where Endis code is reused it is noted below rather than
relabelled as original.

## Selection order

Fixed, and the order is the design:

1. **kill switch** - direct, no proxy, no vault.
2. **pin** - an origin with a live clearance stays where it is.
3. **health** - best score from the monitor.
4. **failover** - a dead egress is parked and its clearances are dropped.

Rotation is the default only for origins with nothing to lose.

## Scoring

Probes go to Cloudflare's `/cdn-cgi/trace`, which echoes the egress IP and
geolocation. Because it is a Cloudflare endpoint, a blocked egress fails it too,
so a proxy that connects fine but is hated still scores low. Score is an EWMA
over the last five samples: reachability, then latency, then whether the canary
let it through, then a country match. A dead egress is parked for 90 seconds
rather than removed.

The trace result also feeds the cloaks, so the timezone, locale and coordinates
agree with the IP instead of contradicting it.

## Chains

`socks5://`, `socks5h://`, `http://`, `https://`, bare `host:port` (read as
SOCKS5). Comma or newline separated, up to three hops. Hops dial in order, entry
point first. `socks5h` resolves at the proxy, which is the only correct default
with no local resolver in a worker.

## Cloaks

WebRTC host-candidate only (server-reflexive candidates carry the real public
IP), timezone, locale, geolocation. All reversible, none touch the network.

## Pinning

`Pinner` outlives the clearance TTL by five minutes. A pin dies on expiry,
explicit release, or its egress dying. Rotation is refused while a clearance is
live unless forced, because the cookie dies with the IP anyway.

## Kill switch

`kill(true)` clears the jar, the pins and the cloaks and routes direct. Use it
when a proxy is misbehaving and you would rather be exposed than broken.
