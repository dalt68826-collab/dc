// Challenge executor.
//
// A challenge page cannot be proxied like ordinary HTML. Its script insists on
// running as a top-level document with a real origin, then mints cf_clearance
// and reloads. So the executor hands the challenge back as a document, injects
// a small collector that watches document.cookie, and returns the cookie to the
// service worker so the retry can carry it.
//
// Two paths:
//
//   automatic  the challenge runs itself; most managed challenges on a clean
//              egress clear with no interaction at all.
//   interactive everything else. The collector renders the badge with the
//              Turnstile widget intact and the user clicks once. The answer
//              sticks per origin+egress until the cookie expires.
//
// The one thing never done here is pretending: if a challenge does not clear,
// the executor says so instead of retrying forever.

export const CLEARANCE_MESSAGE = "vault:clearance";

const COLLECTOR = (origin, egress) => `
<script data-vault="collector">
(() => {
  const ORIGIN = ${JSON.stringify(origin)};
  const EGRESS = ${JSON.stringify(egress ?? "")};
  const report = (value) => {
    navigator.serviceWorker?.controller?.postMessage({
      type: "vault:clearance", origin: ORIGIN, egress: EGRESS, cookie: value
    });
  };
  const read = () => document.cookie.match(/(?:^|;\\s*)cf_clearance=([^;]+)/);
  let sent = false;
  const tick = () => {
    if (sent) return;
    const match = read();
    if (match) {
      sent = true;
      clearInterval(timer);
      report(match[1]);
      document.documentElement.setAttribute("data-vault-clearance", "1");
    }
  };
  const timer = setInterval(tick, 400);
  addEventListener("load", tick);
})();
</script>`;

export class ChallengeExecutor {
  constructor({ jar, badge, onCleared, maxAutomatic = 2 } = {}) {
    this.jar = jar;
    this.badge = badge;
    this.onCleared = onCleared;
    this.maxAutomatic = maxAutomatic;
    this.attempts = new Map();
    this.cleared = 0;
    this.failed = 0;
  }

  shouldAttach(origin) {
    const count = this.attempts.get(origin) ?? 0;
    return count < this.maxAutomatic;
  }

  /**
   * Turn an intercepted challenge into a document the browser will run.
   * `response` is the raw challenge response, `url` the original target.
   */
  async render(response, url, egress) {
    const origin = url.origin;

    // Decide the mode from the count so far, then advance it, so
    // maxAutomatic grants exactly that many automatic attempts.
    const html = await response.text();
    const interactive = !this.shouldAttach(origin);
    this.attempts.set(origin, (this.attempts.get(origin) ?? 0) + 1);

    let body = html;
    body = this.inject(body, COLLECTOR(origin, egress));

    const headers = new Headers(response.headers);
    headers.set("content-type", "text/html; charset=utf-8");
    headers.delete("content-length");
    headers.set("cache-control", "no-store");
    headers.set("x-vault", "challenge");
    headers.set("x-vault-mode", interactive ? "interactive" : "automatic");

    return {
      response: new Response(body, { status: response.status === 200 ? 200 : 403, headers }),
      interactive,
    };
  }

  inject(html, script) {
    const closingBody = /<\/body\s*>/i;
    if (closingBody.test(html)) {
      return html.replace(closingBody, (match) => `${script}${match}`);
    }
    const closingHtml = /<\/html\s*>/i;
    if (closingHtml.test(html)) {
      return html.replace(closingHtml, (match) => `${script}${match}`);
    }
    return `${html}${script}`;
  }

  /** Service worker message hook. Returns true when a clearance was stored. */
  accept({ origin, egress, cookie }) {
    if (!origin || !cookie) return false;
    this.jar.set(origin, egress, cookie);
    this.attempts.delete(origin);
    this.cleared += 1;
    this.onCleared?.(origin, egress);
    this.badge?.cleared(origin);
    return true;
  }

  giveUp(origin) {
    this.failed += 1;
    this.badge?.failed(origin);
  }

  reset(origin) {
    this.attempts.delete(origin);
  }

  stats() {
    return { cleared: this.cleared, failed: this.failed, pending: this.attempts.size };
  }
}

export default ChallengeExecutor;
