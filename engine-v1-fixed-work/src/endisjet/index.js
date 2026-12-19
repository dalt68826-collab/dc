// endisjet - the egress layer.
//
// Everything below the transport that decides which IP a request leaves from.
// It never appears in code a Scramjet build imports; vault owns it and talks to
// it through `egress.id()` and `egress.rotate()`.
//
// Selection order, fixed:
//
//   1. kill switch         direct, no proxy, no vault
//   2. pin                 an origin with a live clearance stays where it is
//   3. best-scoring egress  from the health monitor, which scores on
//                           reachability, latency and whether Cloudflare's own
//                           canary let it through
//   4. failover            an egress that fails mid-flight is parked and the
//                           origin moves, taking its clearance with it
//
// Rotation is the default only for origins with nothing to lose. The jar in
// cfshield is the authority on that: if a clearance is live, the pin wins.

import { ChainError, chainId, describe, parseChain, serialise } from "./chain.js";
import { CANARY, HealthMonitor } from "./health.js";
import { Pinner } from "./pin.js";
import { Cloaker } from "./cloaks.js";
import { REGIONS, DEFAULT_REGION, regionFor } from "./regions.js";

export class Endisjet {
  constructor({ probe, jar, pinner, health, cloaks, region, direct = false } = {}) {
    this.probe = probe ?? null;
    this.jar = jar ?? null;
    this.pinner = pinner ?? new Pinner();
    this.health = health ?? new HealthMonitor({ probe: this.runProbe, region });
    this.cloaks = cloaks ?? ((typeof window !== "undefined") ? new Cloaker({ win: window }) : null);
    this.region = region ?? DEFAULT_REGION;
    this.chain = [];
    this.active = null;
    this.directMode = direct;
    this.killed = false;
    this.rotations = 0;
    this.failovers = 0;
    this.listeners = new Set();
  }

  on(event, handler) {
    if (event !== "rotate") return () => {};
    this.listeners.add(handler);
    return () => this.listeners.delete(handler);
  }

  runProbe(url, egress, signal) {
    if (!this.probe) throw new Error("endisjet: no probe function configured");
    return this.probe(url, egress, signal);
  }

  /** Load a chain from text or an array and probe it. */
  async configure(entries, { region } = {}) {
    const chain = entries instanceof Array ? entries : parseChain(entries);
    this.chain = chain;
    this.id = chainId(chain);
    if (region) this.region = region;
    this.killed = false;

    const results = this.health.probe ? await this.health.checkAll(chain) : [];
    this.active = this.health.best(chain);
    this.applyCloaks(this.active);
    return { id: this.id, active: this.active ? describe(this.active) : null, results };
  }

  setRegion(region) {
    if (!REGIONS[region]) throw new ChainError(`endisjet: unknown region "${region}"`);
    this.region = region;
    this.applyCloaks(this.active);
    return region;
  }

  /** Line the browser up with the egress country. */
  applyCloaks(egress) {
    if (!this.cloaks) return [];
    const geodata = egress ? this.health.geodata(egress.id) : null;
    const code = this.region ?? (geodata ? regionFor(geodata.country) : null) ?? DEFAULT_REGION;
    return this.cloaks.applyRegion(code, geodata);
  }

  id() {
    return this.active ? this.active.id : "direct";
  }

  get name() {
    return this.active ? describe(this.active) : "direct";
  }

  /**
   * Egress for an origin. Honours a pin, otherwise picks the best and pins
   * nothing until a clearance exists.
   */
  pick(origin) {
    if (this.killed || this.directMode) return null;
    const pinned = this.pinner.get(origin);
    if (pinned) {
      const found = this.chain.find((entry) => entry.id === pinned);
      if (found) return found;
      this.pinner.release(origin);
    }
    if (this.jar?.isLive(origin)) {
      const holder = this.jar.egressFor(origin);
      const found = this.chain.find((entry) => entry.id === holder);
      if (found) {
        this.pinner.pin(origin, holder, { reason: "jar" });
        return found;
      }
    }
    return this.active ?? this.health.best(this.chain) ?? null;
  }

  /** A clearance landed. Hold the origin where it is. */
  pin(origin, egressId = null) {
    const id = egressId ?? this.id();
    this.pinner.pin(origin, id, { reason: "clearance" });
    return id;
  }

  release(origin) {
    return this.pinner.release(origin);
  }

  /**
   * Move an origin to a different egress. Refused while a clearance is live
   * unless `force` is set, because the cookie dies with the old IP anyway.
   */
  async rotate(origin, { reason = "manual", force = false } = {}) {
    if (this.chain.length < 2) return false;
    if (!force && this.jar?.isLive(origin)) return false;

    const current = this.pick(origin)?.id ?? this.id();
    const candidates = this.chain.filter((entry) => entry.id !== current);
    const next = this.health.best(candidates);
    if (!next) return false;

    const dropped = this.jar?.dropEgress(current) ?? 0;
    this.pinner.releaseEgress(current);
    this.active = next;
    this.rotations += 1;
    this.applyCloaks(next);
    if (reason === "wafblock" || reason === "error") this.failovers += 1;
    for (const listener of this.listeners) {
      try {
        listener({ origin, from: current, to: next.id, reason, dropped });
      } catch {}
    }
    return true;
  }

  /** Called when a request through an egress failed at the socket level. */
  async failover(origin, failed) {
    const id = failed?.id ?? this.id();
    this.health.record(id, { ok: false, latency: this.health.timeout, blocked: false });
    this.jar?.dropEgress(id);
    this.pinner.releaseEgress(id);
    this.active = this.health.best(this.chain.filter((entry) => entry.id !== id)) ?? this.active;
    this.failovers += 1;
    this.applyCloaks(this.active);
    return this.active?.id ?? null;
  }

  /** Kill switch: bypass everything and go direct. */
  kill(on = true) {
    this.killed = on;
    if (on) {
      this.jar?.clear();
      this.pinner.clear();
      this.cloaks?.clear();
    }
    return this.killed;
  }

  status() {
    return {
      id: this.id(),
      name: this.name,
      region: this.region,
      killed: this.killed,
      hops: this.chain.length,
      chain: this.chain.map(describe),
      rotations: this.rotations,
      failovers: this.failovers,
      health: this.health.stats(),
      pins: this.pinner.stats(),
      cloaks: this.cloaks?.stats() ?? null,
    };
  }

  deadline() {
    this.health.prune();
    this.pinner.prune();
    this.jar?.prune();
  }
}

export { parseChain, parseProxy, serialise, describe, chainId, ChainError } from "./chain.js";
export { HealthMonitor, CANARY } from "./health.js";
export { Pinner } from "./pin.js";
export { Cloaker } from "./cloaks.js";
export { REGIONS, DEFAULT_REGION, regionFor } from "./regions.js";
export default Endisjet;
