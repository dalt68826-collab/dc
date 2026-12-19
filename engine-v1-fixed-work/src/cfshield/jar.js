// Clearance jar.
//
// `cf_clearance` is the whole point of clearing a challenge, and it is bound to
// two things at once: the origin it was issued for, and the IP it was issued
// to. Cloudflare's docs say a challenge solved from a different IP than the one
// it was served to does not count, so a cookie without its egress is worthless.
//
// Hence the key: `${origin}|${egressId}`. Consequences that follow, and are
// enforced below rather than left to the caller:
//
//   * Rotating egress stops while a clearance is live. `isLive(origin)` is what
//     the pinning logic asks before it moves anything.
//   * An egress that dies takes its clearances with it. `dropEgress()` runs from
//     the endisjet failover path.
//   * TTL tracks the real cookie. Cloudflare's is a sliding ~30 minutes, so we
//     expire slightly early rather than present a dead cookie.

const DEFAULT_TTL_MS = 25 * 60 * 1000;
const MAX_ENTRIES = 200;

export class ClearanceJar {
  constructor({ ttl = DEFAULT_TTL_MS, maxEntries = MAX_ENTRIES } = {}) {
    this.ttl = ttl;
    this.maxEntries = maxEntries;
    this.entries = new Map();
    this.issued = 0;
    this.expired = 0;
  }

  #key(origin, egress) {
    return `${origin}|${egress ?? "-"}`;
  }

  set(origin, egress, value, { ttl } = {}) {
    const key = this.#key(origin, egress);
    this.entries.set(key, {
      origin,
      egress,
      value,
      expires: Date.now() + (ttl ?? this.ttl),
    });
    this.issued += 1;
    while (this.entries.size > this.maxEntries) {
      this.entries.delete(this.entries.keys().next().value);
    }
  }

  get(origin, egress) {
    const key = this.#key(origin, egress);
    const entry = this.entries.get(key);
    if (!entry) return null;
    if (entry.expires <= Date.now()) {
      this.entries.delete(key);
      this.expired += 1;
      return null;
    }
    return entry.value;
  }

  /** Cookie header value for an origin on an egress, or null. */
  header(origin, egress) {
    const value = this.get(origin, egress);
    return value ? `cf_clearance=${value}` : null;
  }

  /** Is any clearance live for this origin, on any egress? */
  isLive(origin) {
    for (const [key, entry] of this.entries) {
      if (entry.origin !== origin) continue;
      if (entry.expires > Date.now()) return true;
      this.entries.delete(key);
    }
    return false;
  }

  egressFor(origin) {
    for (const entry of this.entries.values()) {
      if (entry.origin === origin && entry.expires > Date.now()) return entry.egress;
    }
    return null;
  }

  dropOrigin(origin) {
    let dropped = 0;
    for (const [key, entry] of this.entries) {
      if (entry.origin === origin) {
        this.entries.delete(key);
        dropped += 1;
      }
    }
    return dropped;
  }

  /** Called when an egress is removed, banned or fails over. */
  dropEgress(egress) {
    let dropped = 0;
    for (const [key, entry] of this.entries) {
      if (entry.egress !== egress) continue;
      this.entries.delete(key);
      dropped += 1;
    }
    return dropped;
  }

  /** Take a raw Set-Cookie list and store only the clearance ones. */
  absorb(origin, egress, setCookies) {
    let stored = 0;
    for (const raw of setCookies ?? []) {
      const match = raw.match(/^cf_clearance=([^;]+)/i);
      if (!match) continue;
      this.set(origin, egress, match[1]);
      stored += 1;
    }
    return stored;
  }

  prune() {
    const now = Date.now();
    for (const [key, entry] of this.entries) {
      if (entry.expires <= now) {
        this.entries.delete(key);
        this.expired += 1;
      }
    }
  }

  clear() {
    this.entries.clear();
  }

  stats() {
    return {
      live: this.entries.size,
      issued: this.issued,
      expired: this.expired,
      origins: new Set([...this.entries.values()].map((entry) => entry.origin)).size,
    };
  }
}

export default ClearanceJar;
