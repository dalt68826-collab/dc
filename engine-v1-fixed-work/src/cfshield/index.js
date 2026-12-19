// CfShield.
//
// Sits between the transport and the rewriter and decides what a response
// actually is before anything else touches it.
//
//   challenge  divert to the executor, never the rewriter. A challenge body is
//              HTML with a script that has to run, and the rewriter would strip
//              the origin context it depends on.
//   wafblock   keep the same response, but tell the caller to retry from a
//              different egress. A block is about IP reputation, and a fresh IP
//              is the whole fix.
//   clean      absorb any clearance cookie into the jar and hand the response
//              back for normal processing.
//
// Egress pinning rides on the jar. While a clearance is live for an origin, the
// shield refuses a rotation for that origin, because the cookie dies with the
// IP it was minted on.

import { VERDICT, classify, shouldRotate } from "./detect.js";
import { ClearanceJar } from "./jar.js";
import { ChallengeExecutor } from "./executor.js";
import { Pacer } from "./pace.js";

export class CfShield {
  constructor({ jar, executor, pacer, badge, egress, onRotate } = {}) {
    this.jar = jar ?? new ClearanceJar();
    this.executor = executor ?? new ChallengeExecutor({ jar: this.jar, badge });
    this.pacer = pacer ?? new Pacer();
    this.badge = badge ?? null;
    this.egress = egress ?? null;
    this.onRotate = onRotate ?? null;
    this.lastVerdict = VERDICT.CLEAN;
    this.rotations = 0;
    this.matches = 0;
  }

  /** Current egress id, as endisjet knows it. */
  currentEgress() {
    return this.egress?.id?.() ?? this.egress?.current ?? null;
  }

  /**
   * Does this origin need to stay on its current egress?
   * True while a challenge is in flight or a clearance is live.
   */
  isPinned(origin) {
    return this.jar.isLive(origin) || this.executor.attempts.has(origin);
  }

  /** Add the clearance cookie, if any, to an outgoing header list. */
  decorate(origin, headers) {
    const egress = this.currentEgress();
    const cookie = this.jar.header(origin, egress);
    if (!cookie) return headers;
    const existing = headers.findIndex(([name]) => name.toLowerCase() === "cookie");
    if (existing === -1) headers.push(["cookie", cookie]);
    else headers[existing][1] = `${headers[existing][1]}; ${cookie}`;
    return headers;
  }

  /**
   * Wrap an upstream fetch. Returns either a raw Response for the clean path or
   * `{ verdict, result }` when the shield has handled the response itself.
   */
  async fetch(request, url, doFetch) {
    const origin = url.origin;

    if (this.pacer.blockedFor(origin) > 0) await this.pacer.wait(origin);

    let response = await doFetch();
    const body = await this.peek(response);
    const verdict = classify({ status: response.status, headers: response.headers, body });
    this.lastVerdict = verdict;

    if (verdict === VERDICT.CHALLENGE) {
      this.matches += 1;
      this.pacer.clear(origin);
      const rendered = await this.executor.render(response, url, this.currentEgress());
      this.badge?.show(rendered.interactive ? "solve" : "checking");
      return { verdict, result: rendered.response, interactive: rendered.interactive };
    }

    if (shouldRotate(verdict)) {
      this.pacer.note(origin, response.headers.get("retry-after"));
      // Never move an origin away from an egress that holds its clearance.
      if (!this.isPinned(origin) && this.onRotate) {
        const moved = await this.onRotate(origin, { reason: "wafblock" });
        if (moved) {
          this.rotations += 1;
          this.executor.reset(origin);
          response = await doFetch();
          const retryBody = await this.peek(response);
          const retryVerdict = classify({
            status: response.status,
            headers: response.headers,
            body: retryBody,
          });
          if (retryVerdict === VERDICT.CHALLENGE) {
            const rendered = await this.executor.render(response, url, this.currentEgress());
            this.badge?.show(rendered.interactive ? "solve" : "checking");
            return { verdict: VERDICT.CHALLENGE, result: rendered.response };
          }
          return { verdict: retryVerdict, result: response };
        }
      }
      return { verdict, result: response };
    }

    this.pacer.clear(origin);
    this.absorb(response, origin);
    return { verdict, result: response };
  }

  /**
   * Read up to 64 KiB of a candidate body and put it back so the response stays
   * consumable. HTML and challenge pages need inspection; binaries skip it.
   */
  async peek(response) {
    const type = (response.headers.get("content-type") ?? "").toLowerCase();
    if (!type.startsWith("text/html") && !type.includes("text/plain")) return "";
    if (response.status >= 200 && response.status < 300 && !response.headers.has("cf-mitigated")) {
      // A 2xx with no interception header is only worth reading when the body
      // is small enough that the clone is free.
      const length = Number(response.headers.get("content-length") ?? 0);
      if (length > 2_000_000) return "";
    }
    try {
      const clone = response.clone();
      if (!clone.body) return "";
      const reader = clone.body.getReader();
      const decoder = new TextDecoder();
      let text = "";
      let remaining = 65536;
      try {
        while (remaining > 0) {
          const { value, done } = await reader.read();
          if (done) break;
          const chunk = decoder.decode(value, { stream: true });
          if (chunk.length >= remaining) {
            text += chunk.slice(0, remaining);
            remaining = 0;
            break;
          }
          text += chunk;
          remaining -= chunk.length;
        }
        if (remaining > 0) text += decoder.decode();
      } finally {
        // The clone is only for inspection. Cancel it once enough data is read.
        try { await reader.cancel(); } catch {}
      }
      return text;
    } catch {
      return "";
    }
  }

  absorb(response, origin) {
    const cookies = response.headers.getSetCookie?.() ?? [];
    if (cookies.length === 0) return;
    const stored = this.jar.absorb(origin, this.currentEgress(), cookies);
    if (stored > 0) this.badge?.cleared();
  }

  onEgressDeath(egressId) {
    return this.jar.dropEgress(egressId);
  }

  stats() {
    return {
      verdict: this.lastVerdict,
      rotations: this.rotations,
      matches: this.matches,
      jar: this.jar.stats(),
      executor: this.executor.stats(),
      pacer: this.pacer.stats(),
    };
  }
}

export { ClearanceJar } from "./jar.js";
export { ChallengeExecutor } from "./executor.js";
export { Badge } from "./badge.js";
export { Pacer } from "./pace.js";
export { VERDICT, classify } from "./detect.js";
export default CfShield;
