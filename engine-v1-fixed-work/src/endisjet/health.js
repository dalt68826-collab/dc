// Egress health and reputation probing.
//
// An egress is chosen on three things: does it work, how fast is it, and does
// Cloudflare like it. The third is the one that matters and the one proxy lists
// never tell you.
//
// The canary is Cloudflare's own /cdn-cgi/trace endpoint. It echoes the client
// IP and geolocation, which gives us the real egress IP and lets the cloaks
// agree with it, and because it is a Cloudflare endpoint, a blocked egress
// fails it too. A canary that returns 403 or a challenge is an egress that will
// lose fights later, so it scores low even though it connected fine.
//
// Scores are EWMA over the last few probes. A dead egress is parked for a
// cooldown rather than removed, because proxies do come back.

import { describe } from "./chain.js";

export const CANARY = "https://cloudflare.com/cdn-cgi/trace";

const DEFAULT_TIMEOUT_MS = 6000;
const MAX_SAMPLES = 5;
const PARK_MS = 90_000;

export class HealthMonitor {
  constructor({ probe, canary = CANARY, timeout = DEFAULT_TIMEOUT_MS, region = null } = {}) {
    this.probe = probe;
    this.canary = canary;
    this.timeout = timeout;
    this.region = region;
    this.samples = new Map();
    this.parked = new Map();
    this.checks = 0;
  }

  record(egressId, { ok, latency, blocked, ip, country }) {
    const list = this.samples.get(egressId) ?? [];
    list.push({ ok, latency, blocked, ip, country, at: Date.now() });
    while (list.length > MAX_SAMPLES) list.shift();
    this.samples.set(egressId, list);
    if (!ok) this.parked.set(egressId, Date.now() + PARK_MS);
  }

  score(egressId) {
    const list = this.samples.get(egressId);
    if (!list || list.length === 0) return 0.5;
    let score = 0;
    let weight = 0;
    for (let i = 0; i < list.length; i += 1) {
      const sample = list[i];
      const recency = (i + 1) / list.length;
      let value = sample.ok ? 1 : 0;
      if (sample.ok && sample.blocked) value *= 0.35;
      if (sample.ok) value *= Math.max(0.35, 1 - sample.latency / 3000);
      if (this.region && sample.country === this.region) value = Math.min(1, value + 0.2);
      score += value * recency;
      weight += recency;
    }
    return weight === 0 ? 0.5 : score / weight;
  }

  isParked(egressId) {
    const until = this.parked.get(egressId);
    if (!until) return false;
    if (until <= Date.now()) {
      this.parked.delete(egressId);
      return false;
    }
    return true;
  }

  /** Probe one egress through its chain. Resolves to the sample record. */
  async check(egress) {
    this.checks += 1;
    const started = Date.now();
    let controller = null;
    let timer = null;
    let sample;
    try {
      controller = new AbortController();
      timer = setTimeout(() => controller.abort(), this.timeout);
      const response = await this.probe(this.canary, egress, controller.signal);
      const latency = Date.now() - started;
      const blocked = response.status === 403 || response.status === 429 || response.status === 503;
      let ip = null;
      let country = null;
      if (response.ok && !blocked) {
        const text = await response.text();
        ip = /(?:^|\n)ip=([^\n]+)/.exec(text)?.[1] ?? null;
        country = /(?:^|\n)loc=([^\n]+)/.exec(text)?.[1] ?? null;
      }
      sample = { ok: response.ok || blocked, latency, blocked, ip, country };
    } catch (error) {
      sample = { ok: false, latency: this.timeout, blocked: false, error: error.message };
    } finally {
      clearTimeout(timer);
    }
    this.record(egress.id, sample);
    return { egress: describe(egress), ...sample };
  }

  async checkAll(egresses) {
    const results = [];
    for (const egress of egresses) results.push(await this.check(egress));
    return results;
  }

  best(egresses) {
    let winner = null;
    let bestScore = -1;
    for (const egress of egresses) {
      if (this.isParked(egress.id)) continue;
      const score = this.score(egress.id);
      if (score > bestScore) {
        bestScore = score;
        winner = egress;
      }
    }
    return winner ?? egresses.find((egress) => !this.isParked(egress.id)) ?? egresses[0] ?? null;
  }

  /** Geodata for a live egress, so the cloaks can agree with it. */
  geodata(egressId) {
    const list = this.samples.get(egressId) ?? [];
    for (let i = list.length - 1; i >= 0; i -= 1) {
      if (list[i].country) return { ip: list[i].ip, country: list[i].country };
    }
    return null;
  }

  prune() {
    for (const [id, until] of this.parked) {
      if (until <= Date.now()) this.parked.delete(id);
    }
  }

  stats() {
    const scores = {};
    for (const id of this.samples.keys()) scores[id] = Number(this.score(id).toFixed(3));
    return { checks: this.checks, parked: this.parked.size, scores };
  }
}

export default HealthMonitor;
