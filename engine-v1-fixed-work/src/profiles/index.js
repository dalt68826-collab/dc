// Canonical browser identity table.
//
// This file is the single source of truth for every identifying string vault
// and endisjet put on the wire. The Go relay mirrors it in
// server/internal/egress/profile.go; tools/test-profiles.js asserts the two
// tables agree, so they cannot silently drift.
//
// The rule: one profile owns everything. UA string, client hints,
// Accept-Language, the TLS ClientHello id and the header order all come from
// the same struct. A Chrome UA on a Firefox handshake scores worse than no
// spoofing at all, so mixing is the one thing to avoid.
//
// `h2` carries the HTTP/2 SETTINGS and window values the relay applies to the
// connection. `order` is the header order the relay emits; it is written out
// because header order is itself a signal and net/http will not preserve one.

export const PROFILES = Object.freeze({
  chrome_131: {
    id: "chrome_131",
    family: "chrome",
    ua: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
    chUa: '"Chromium";v="131", "Not_A Brand";v="24"',
    chUaFull:
      '"Chromium";v="131.0.0.0", "Not_A Brand";v="24.0.0.0"',
    chUaMobile: "?0",
    chUaPlatform: '"macOS"',
    accept:
      "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8",
    acceptLanguage: "en-US,en;q=0.9",
    acceptEncoding: "gzip, deflate, br, zstd",
    secFetchSite: "none",
    secFetchMode: "navigate",
    secFetchDest: "document",
    secFetchUser: "?1",
    tlsProfile: "HelloChrome_131",
    h2: {
      headerTableSize: 65536,
      enablePush: 0,
      initialWindowSize: 6291456,
      maxHeaderListSize: 262144,
      connectionWindow: 15663105,
    },
    order: [
      "host",
      "connection",
      "content-length",
      "cache-control",
      "sec-ch-ua",
      "sec-ch-ua-mobile",
      "sec-ch-ua-platform",
      "upgrade-insecure-requests",
      "user-agent",
      "accept",
      "sec-fetch-site",
      "sec-fetch-mode",
      "sec-fetch-user",
      "sec-fetch-dest",
      "referer",
      "accept-encoding",
      "accept-language",
      "cookie",
      "priority",
    ],
  },

  safari_18_2: {
    id: "safari_18_2",
    family: "safari",
    ua: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.2 Safari/605.1.15",
    // Safari ships no Sec-CH-UA at all. Sending client hints with a Safari UA
    // is itself a giveaway, so this profile keeps them empty.
    chUa: "",
    chUaFull: "",
    chUaMobile: "",
    chUaPlatform: "",
    accept:
      "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
    acceptLanguage: "en-US,en;q=0.9",
    acceptEncoding: "gzip, deflate, br",
    secFetchSite: "none",
    secFetchMode: "navigate",
    secFetchDest: "document",
    secFetchUser: "?1",
    tlsProfile: "HelloSafari_18_2",
    h2: {
      headerTableSize: 4096,
      enablePush: 0,
      initialWindowSize: 2097152,
      maxHeaderListSize: 262144,
      connectionWindow: 10485760,
    },
    order: [
      "host",
      "accept",
      "sec-fetch-site",
      "sec-fetch-mode",
      "sec-fetch-dest",
      "sec-fetch-user",
      "user-agent",
      "accept-language",
      "accept-encoding",
      "referer",
      "cookie",
      "priority",
    ],
  },

  firefox_133: {
    id: "firefox_133",
    family: "firefox",
    ua: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:133.0) Gecko/20100101 Firefox/133.0",
    chUa: "",
    chUaFull: "",
    chUaMobile: "",
    chUaPlatform: "",
    accept:
      "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/png,image/svg+xml,*/*;q=0.8",
    acceptLanguage: "en-US,en;q=0.5",
    acceptEncoding: "gzip, deflate, br, zstd",
    secFetchSite: "none",
    secFetchMode: "navigate",
    secFetchDest: "document",
    secFetchUser: "?1",
    tlsProfile: "HelloFirefox_133",
    h2: {
      headerTableSize: 65536,
      enablePush: 0,
      initialWindowSize: 131072,
      maxHeaderListSize: 262144,
      connectionWindow: 12517377,
    },
    order: [
      "host",
      "user-agent",
      "accept",
      "accept-language",
      "accept-encoding",
      "sec-fetch-dest",
      "sec-fetch-mode",
      "sec-fetch-site",
      "sec-fetch-user",
      "upgrade-insecure-requests",
      "referer",
      "cookie",
      "priority",
    ],
  },
});

export const DEFAULT_PROFILE = "safari_18_2";

export function getProfile(id) {
  const profile = PROFILES[id];
  if (!profile) {
    throw new Error(
      `vault: unknown browser profile "${id}". Known: ${Object.keys(PROFILES).join(", ")}`,
    );
  }
  return profile;
}

// Hints a profile wants the browser side to agree with. Empty fields are left
// out entirely rather than sent blank.
export function identityHeaders(profileId, { referer } = {}) {
  const profile = typeof profileId === "string" ? getProfile(profileId) : profileId;
  const headers = {
    "user-agent": profile.ua,
    accept: profile.accept,
    "accept-language": profile.acceptLanguage,
    "accept-encoding": profile.acceptEncoding,
    "sec-fetch-site": profile.secFetchSite,
    "sec-fetch-mode": profile.secFetchMode,
    "sec-fetch-dest": profile.secFetchDest,
    "sec-fetch-user": profile.secFetchUser,
    "upgrade-insecure-requests": "1",
  };
  if (profile.chUa) {
    headers["sec-ch-ua"] = profile.chUa;
    headers["sec-ch-ua-mobile"] = profile.chUaMobile;
    headers["sec-ch-ua-platform"] = profile.chUaPlatform;
  }
  if (referer) headers.referer = referer;
  return headers;
}

// Order a header object the way the profile says, leaving anything unknown at
// the end so nothing is dropped.
export function orderHeaders(profileId, headers) {
  const profile = typeof profileId === "string" ? getProfile(profileId) : profileId;
  const seen = new Set();
  const out = [];
  const lower = new Map();
  for (const [name, value] of Object.entries(headers)) {
    if (value === undefined || value === null) continue;
    lower.set(name.toLowerCase(), [name, value]);
  }
  for (const name of profile.order) {
    const hit = lower.get(name);
    if (!hit) continue;
    seen.add(name);
    out.push(hit);
  }
  for (const [name, pair] of lower) {
    if (seen.has(name)) continue;
    out.push(pair);
  }
  return out;
}
