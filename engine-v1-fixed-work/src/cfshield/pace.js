// Retry-After pacing.
//
// Cloudflare hands out `retry-after` on a 429, and hammering through it is what
// turns a soft rate limit into a hard block. This holds one deadline per origin
// and makes callers wait it out instead of firing immediately.
//
// Only one retry per origin is allowed per cooldown, so a page with twenty
// assets queued behind a 429 does not produce twenty retries the moment the
// deadline passes.

const MAX_WAIT_MS = 30_000;

export function parseRetryAfter(value) {
  if (!value) return 1000;
  const seconds = Number(value);
  if (Number.isFinite(seconds)) return Math.min(Math.max(seconds * 1000, 250), MAX_WAIT_MS);
  const date = Date.parse(value);
  if (!Number.isNaN(date)) return Math.min(Math.max(date - Date.now(), 250), MAX_WAIT_MS);
  return 1000;
}

export class Pacer {
  constructor({ maxWait = MAX_WAIT_MS } = {}) {
    this.maxWait = maxWait;
    this.deadlines = new Map();
    this.waits = 0;
  }

  note(origin, retryAfter) {
    const wait = Math.min(parseRetryAfter(retryAfter), this.maxWait);
    const previous = this.deadlines.get(origin) ?? 0;
    this.deadlines.set(origin, Math.max(previous, Date.now() + wait));
    return wait;
  }

  blockedFor(origin) {
    const deadline = this.deadlines.get(origin);
    if (!deadline) return 0;
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      this.deadlines.delete(origin);
      return 0;
    }
    return remaining;
  }

  async wait(origin) {
    const remaining = this.blockedFor(origin);
    if (remaining <= 0) return 0;
    this.waits += 1;
    await new Promise((resolve) => setTimeout(resolve, remaining));
    this.deadlines.delete(origin);
    return remaining;
  }

  clear(origin) {
    this.deadlines.delete(origin);
  }

  stats() {
    return { throttled: this.deadlines.size, waits: this.waits };
  }
}

export default Pacer;
