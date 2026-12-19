// Per-origin egress pinning.
//
// Rotation is the default and pinning is the exception, because rotation is
// what spreads load and evades per-IP rate limits. But a Cloudflare clearance
// belongs to one IP, so while one is live for an origin that origin stops
// moving.
//
// The pin outlives the clearance TTL by a margin. A pin that expired exactly
// with the cookie would move the request at the moment the old cookie stops
// working and hand Cloudflare a fresh IP with no clearance, which reads as a
// brand new visitor and often triggers a harder challenge than the first.
//
// Pins are released by: expiry, an explicit release, the origin being cleared,
// or the pinned egress dying.

const DEFAULT_PIN_MS = 30 * 60 * 1000;
const MARGIN_MS = 5 * 60 * 1000;

export class Pinner {
  constructor({ ttl = DEFAULT_PIN_MS, margin = MARGIN_MS, maxPins = 120 } = {}) {
    this.ttl = ttl;
    this.margin = margin;
    this.maxPins = maxPins;
    this.pins = new Map();
    this.evictions = 0;
  }

  pin(origin, egressId, { reason = "clearance", ttl } = {}) {
    this.pins.set(origin, {
      egressId,
      reason,
      expires: Date.now() + (ttl ?? this.ttl) + this.margin,
    });
    while (this.pins.size > this.maxPins) {
      this.pins.delete(this.pins.keys().next().value);
      this.evictions += 1;
    }
    return this.pins.get(origin);
  }

  get(origin) {
    const pin = this.pins.get(origin);
    if (!pin) return null;
    if (pin.expires <= Date.now()) {
      this.pins.delete(origin);
      return null;
    }
    return pin.egressId;
  }

  release(origin) {
    return this.pins.delete(origin);
  }

  /** An egress died: drop every pin that pointed at it. */
  releaseEgress(egressId) {
    let dropped = 0;
    for (const [origin, pin] of this.pins) {
      if (pin.egressId !== egressId) continue;
      this.pins.delete(origin);
      dropped += 1;
    }
    return dropped;
  }

  /** Keep a pin alive while its clearance is still valid. */
  extend(origin, ttl) {
    const pin = this.pins.get(origin);
    if (!pin) return false;
    pin.expires = Math.max(pin.expires, Date.now() + ttl + this.margin);
    return true;
  }

  prune() {
    const now = Date.now();
    for (const [origin, pin] of this.pins) {
      if (pin.expires <= now) this.pins.delete(origin);
    }
  }

  clear() {
    this.pins.clear();
  }

  stats() {
    return { pins: this.pins.size, evictions: this.evictions };
  }
}

export default Pinner;
