// Challenge / WAF-block / clean classification.
//
// Cloudflare documents `cf-mitigated: challenge` as the machine readable way to
// recognise a challenge page; `challenge` is its only valid value. That header
// is the primary signal because it needs no body scan, so it works on an
// intercepted response before a single byte is read.
//
// The body signals are the fallback for the cases where the header is stripped
// or absent: the challenge platform script and the __cf_chl_opt object only
// appear on a challenge page.
//
// A 403 or 429 *without* those markers is a WAF block. That distinction is the
// one most proxy stacks get wrong: a block is retried from another egress,
// while a challenge must be rendered and must keep the same egress.

const CHALLENGE_MARKERS = [
  "/cdn-cgi/challenge-platform/",
  "__cf_chl_opt",
  "cf_chl_",
  "_cf_chl_opt",
  "challenge-platform/h/b/orchestrate",
];

const CHALLENGE_STATUSES = new Set([403, 429, 503]);

export const VERDICT = Object.freeze({
  CHALLENGE: "challenge",
  WAF_BLOCK: "wafblock",
  CLEAN: "clean",
});

/**
 * @param {{status:number, headers:Headers, body?:string}} response
 * @returns {"challenge"|"wafblock"|"clean"}
 */
export function classify(response) {
  const headers = response.headers ?? new Headers();
  const mitigated = (headers.get("cf-mitigated") ?? "").toLowerCase();

  if (mitigated === "challenge") return VERDICT.CHALLENGE;

  // A real Response body is a ReadableStream; only a string can be scanned.
  const body = typeof response.body === "string" ? response.body : "";
  if (body) {
    const sample = body.length > 65536 ? body.slice(0, 65536) : body;
    for (const marker of CHALLENGE_MARKERS) {
      if (sample.includes(marker)) return VERDICT.CHALLENGE;
    }
  }

  const hasCf = headers.has("cf-ray") || headers.has("cf-mitigated") || headers.has("server");
  const server = (headers.get("server") ?? "").toLowerCase();

  if (CHALLENGE_STATUSES.has(response.status) && (hasCf || server === "cloudflare")) {
    if (headers.get("cf-mitigated") === "challenge") return VERDICT.CHALLENGE;
    // A 5xx from Cloudflare itself is neither, and retrying it is harmless.
    if (response.status === 503) return VERDICT.WAF_BLOCK;
    return VERDICT.WAF_BLOCK;
  }

  return VERDICT.CLEAN;
}

export function isChallengeResponse(response) {
  return classify(response) === VERDICT.CHALLENGE;
}

/** Extract the turnstile/challenge sitekey so the executor can pre-warm it. */
export function challengeSiteKey(body = "") {
  const match = body.match(/data-sitekey="([^"]+)"/) ?? body.match(/"sitekey":"([^"]+)"/);
  return match ? match[1] : null;
}

/** Should this be retried from a different egress rather than rendered? */
export function shouldRotate(verdict) {
  return verdict === VERDICT.WAF_BLOCK;
}
