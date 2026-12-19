// Egress chain parsing and validation.
//
// endisjet accepts proxies in the forms people actually have: a SOCKS5 line
// from a provider, an HTTP CONNECT line, or a plain host:port. Everything is
// normalised into one descriptor shape, because the relay dials from the
// descriptor and nothing downstream should be guessing at string formats.
//
// Supported:
//   socks5://user:pass@host:port
//   socks5h://host:port          (DNS resolved at the proxy, not locally)
//   http://user:pass@host:port
//   https://user:pass@host:port
//   host:port                    (assumed SOCKS5)
//
// A chain is an ordered list. The relay dials through them in order, so the
// first is the entry point and each further hop is reached through the last.
// Two hops is the practical ceiling before latency stops being worth it.

export const SCHEMES = Object.freeze(["socks5", "socks5h", "http", "https"]);

const DEFAULT_PORTS = { socks5: 1080, socks5h: 1080, http: 8080, https: 8443 };

export class ChainError extends Error {}

export function parseProxy(raw) {
  if (!raw) throw new ChainError("endisjet: empty proxy entry");
  let text = String(raw).trim();
  if (!text) throw new ChainError("endisjet: empty proxy entry");

  if (!text.includes("://")) text = `socks5://${text}`;

  let url;
  try {
    url = new URL(text);
  } catch {
    throw new ChainError(`endisjet: cannot parse proxy "${raw}"`);
  }

  const scheme = url.protocol.replace(":", "");
  if (!SCHEMES.includes(scheme)) {
    throw new ChainError(
      `endisjet: unsupported scheme "${scheme}" (use ${SCHEMES.join(", ")})`,
    );
  }
  if (!url.hostname) throw new ChainError(`endisjet: proxy "${raw}" has no host`);

  const port = Number(url.port || DEFAULT_PORTS[scheme]);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new ChainError(`endisjet: proxy "${raw}" has an invalid port`);
  }

  const username = url.username ? decodeURIComponent(url.username) : "";
  const password = url.password ? decodeURIComponent(url.password) : "";

  return {
    scheme,
    host: url.hostname,
    port,
    username,
    password,
    // socks5h means resolve at the proxy. With no local resolver in a service
    // worker this is the only correct default for a hostname target.
    remoteDns: scheme === "socks5h",
    id: `${scheme}://${username ? `${username}@` : ""}${url.hostname}:${port}`,
    hash: simpleHash(`${scheme}|${url.hostname}|${port}|${username}`),
  };
}

export function parseChain(entries) {
  const list = Array.isArray(entries) ? entries : String(entries ?? "").split(/[\n,]+/);
  const chain = [];
  const seen = new Set();
  for (const entry of list) {
    const trimmed = String(entry ?? "").trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const proxy = parseProxy(trimmed);
    if (seen.has(proxy.id)) continue;
    seen.add(proxy.id);
    chain.push(proxy);
  }
  if (chain.length === 0) throw new ChainError("endisjet: chain is empty");
  if (chain.length > 3) {
    chain.length = 3;
  }
  return chain;
}

export function serialise(chain) {
  return chain
    .map((proxy) => {
      const auth = proxy.username ? `${proxy.username}${proxy.password ? `:${proxy.password}` : ""}@` : "";
      return `${proxy.scheme}://${auth}${proxy.host}:${proxy.port}`;
    })
    .join("\n");
}

/** Redacted form for logs and the status badge. */
export function describe(proxy) {
  return `${proxy.scheme}://${proxy.host}:${proxy.port}`;
}

function simpleHash(text) {
  let hash = 2166136261;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(36);
}

/** Stable id for a whole chain, used to key pins and clearances. */
export function chainId(chain) {
  return chain.map((proxy) => proxy.hash).join(".");
}
