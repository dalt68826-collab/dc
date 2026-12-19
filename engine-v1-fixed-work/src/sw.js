// vault service worker.
//
// Request order, deliberately fixed:
//
//   1. kill switch        -> straight to the network, no vault involved
//   2. passthrough rules  -> transport, verbatim, no cache, no rewriter
//   3. rewrite cache      -> hit serves, stale hit serves and revalidates
//   4. in-flight dedupe   -> one upstream fetch shared by every waiter
//   5. transport          -> the only path that reaches endisjet
//   6. classify           -> challenge / WAF block / clean
//   7. rewrite            -> clean HTML, CSS and JS only
//
// The classify step sits *after* the transport on purpose. Cloudflare decides
// before the page exists, so the verdict only arrives with the response, and
// the response must be diverted before the rewriter sees it.

import { requestPassthroughReason, responsePassthroughReason } from "./rewriter/passthrough.js";
import { Coalescer, KeyedCache, freeze, parseVary, thaw } from "./rewriter/fastpath.js";

const cache = new KeyedCache();
const coalescer = new Coalescer();

const state = {
  transport: null,
  cfshield: null,
  rewriter: null,
  killSwitch: false,
  cacheEnabled: true,
  stats: { served: 0, cached: 0, passthrough: 0, challenged: 0, wafblocked: 0, rewritten: 0 },
};

/** Called by the controller, or by the worker itself when self-hosted. */
export function configure(options) {
  Object.assign(state, options);
  return getState();
}

export function getState() {
  return {
    killSwitch: state.killSwitch,
    hasTransport: Boolean(state.transport),
    hasRewriter: Boolean(state.rewriter),
    cache: { ...cache.stats(), enabled: state.cacheEnabled },
    coalescer: coalescer.stats(),
    stats: { ...state.stats },
  };
}

export function setKillSwitch(on) {
  state.killSwitch = Boolean(on);
  if (state.killSwitch) cache.clear();
  return state.killSwitch;
}

export function clearCache() {
  cache.clear();
}

/**
 * RemoteTransport: the service worker never owns a transport in Scramjet 2.x -
 * the controller does. This shim forwards request/connect over a MessagePort
 * handed over during the handshake, so one transport instance and one socket
 * serve the page, the frames and the worker.
 */
export class RemoteTransport {
  constructor(port) {
    this.port = port;
    this.pending = new Map();
    this.nextId = 1;
    this.ready = true;
    port.onmessage = ({ data }) => this.onMessage(data);
  }

  onMessage(message) {
    if (message.type === "response-head") {
      const entry = this.pending.get(message.id);
      if (!entry) return;
      entry.resolve(entry.build(message));
      return;
    }
    if (message.type === "chunk") {
      this.pending.get(message.id)?.push(message.bytes);
      return;
    }
    if (message.type === "end") {
      const entry = this.pending.get(message.id);
      entry?.finish();
      this.pending.delete(message.id);
      return;
    }
    if (message.type === "error") {
      const entry = this.pending.get(message.id);
      entry?.fail(new Error(message.message));
      this.pending.delete(message.id);
    }
  }

  async init() {}

  async request(remote, method, body, headers, signal) {
    const id = this.nextId++;
    const chunks = [];
    let controller;
    let settle;
    let fail;
    const bodyStream = new ReadableStream({
      start: (c) => {
        controller = c;
      },
    });

    const promise = new Promise((resolve, reject) => {
      settle = resolve;
      fail = reject;
    });

    this.pending.set(id, {
      resolve: settle,
      fail,
      push: (bytes) => controller.enqueue(new Uint8Array(bytes)),
      finish: () => {
        try {
          controller.close();
        } catch {}
      },
      build: (message) => ({
        status: message.status,
        statusText: message.statusText ?? "",
        headers: new Headers(message.headers ?? {}),
        body: bodyStream,
        ok: message.status >= 200 && message.status < 300,
        url: String(remote),
        arrayBuffer: async () => new TextEncoder().encode(chunks.join("")).buffer,
        text: async () => new Response(bodyStream).text(),
      }),
    });

    signal?.addEventListener("abort", () => this.port.postMessage({ type: "abort", id }), {
      once: true,
    });
    this.port.postMessage({ type: "request", id, url: String(remote), method, headers, body });
    return promise;
  }

  async connect(...args) {
    const id = this.nextId++;
    const { url, protocols, requestHeaders, handlers } = normaliseConnect(args);
    this.port.postMessage({ type: "connect", id, url: String(url), protocols, headers: requestHeaders });
    return [
      (data) => this.port.postMessage({ type: "send", id, data }),
      () => this.port.postMessage({ type: "close", id }),
    ];
  }
}

function normaliseConnect(args) {
  const list = [...args];
  const url = new URL(String(list.shift()));
  if (typeof list[0] === "string") list.shift();
  return {
    url,
    protocols: list.shift() ?? [],
    requestHeaders: list.shift() ?? {},
    handlers: {},
  };
}

async function passthrough(request, reason) {
  state.stats.passthrough += 1;
  const response = await state.transport.request(
    new URL(request.url),
    request.method,
    await bodyOf(request),
    [...request.headers.entries()],
    request.signal,
  );
  const headers = new Headers(response.headers);
  headers.set("x-vault", `pass:${reason}`);
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

async function bodyOf(request) {
  if (request.method === "GET" || request.method === "HEAD") return null;
  const buffer = await request.arrayBuffer();
  return buffer.byteLength ? buffer : null;
}

async function upstream(request, url, extraHeaders = {}) {
  const headers = [...request.headers.entries(), ...Object.entries(extraHeaders)];
  return state.transport.request(new URL(url), request.method, await bodyOf(request), headers, request.signal);
}

async function respond(request) {
  const url = new URL(request.url);

  const passReason = requestPassthroughReason(request, url);
  if (passReason) return passthrough(request, passReason);

  const cacheable =
    state.cacheEnabled && (request.method === "GET" || request.method === "HEAD");

  if (cacheable) {
    const varyHeader = request.headers.get("accept-encoding") ? ["accept-encoding"] : [];
    const key = KeyedCache.key(url, varyHeader, request);
    const hit = cache.get(key);
    if (hit) {
      state.stats.cached += 1;
      sessionCacheSet(key);
      if (hit.stale) revalidateInBackground(key, request, url);
      return thaw(hit);
    }
  }

  const key = KeyedCache.key(url, [], request);
  const response = await coalescer.run(key, () => issue(request, url));
  return response;
}

const sessionKeys = new Set();
function sessionCacheSet(key) {
  sessionKeys.add(key);
}

async function revalidateInBackground(key, request, url) {
  coalescer.run(`revalidate:${key}`, async () => {
    try {
      const response = await state.cfshield
        ? state.cfshield.fetch(request, url, () => upstream(request, url))
        : upstream(request, url);
      if (!response.ok) return;
      const frozen = await freeze(response);
      cache.set(key, frozen);
    } catch {}
  });
}

async function issue(request, url) {
  const fetchUpstream = () => upstream(request, url);
  const response = state.cfshield
    ? await state.cfshield.fetch(request, url, fetchUpstream)
    : await fetchUpstream();

  if (response.verdict === "challenge") {
    state.stats.challenged += 1;
    return response.result;
  }
  if (response.verdict === "wafblock") {
    state.stats.wafblocked += 1;
  }

  const passResponse = responsePassthroughReason(response);
  if (passResponse) {
    state.stats.passthrough += 1;
    const headers = new Headers(response.headers);
    headers.set("x-vault", `pass:${passResponse}`);
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  }

  if (!state.rewriter) return response;

  state.stats.rewritten += 1;
  const rewritten = state.rewriter.rewrite(response, url);
  const vary = parseVary(rewritten.headers.get("vary"));
  if (state.cacheEnabled && request.method === "GET" && rewritten.status === 200) {
    try {
      const frozen = await freeze(rewritten.clone());
      cache.set(KeyedCache.key(url, vary, request), frozen);
    } catch {}
  }
  return rewritten;
}

self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()));

self.addEventListener("fetch", (event) => {
  const request = event.request;
  const url = new URL(request.url);
  if (url.protocol !== "https:" && url.protocol !== "http:") return;
  if (state.killSwitch) return;
  if (!state.transport) return;
  state.stats.served += 1;
  event.respondWith(
    respond(request).catch(
      (error) =>
        new Response(`vault: ${error.message}`, {
          status: 502,
          headers: { "content-type": "text/plain; charset=utf-8" },
        }),
    ),
  );
});

self.addEventListener("message", (event) => {
  const message = event.data ?? {};
  if (message.type === "configure") {
    configure(message.options ?? {});
    event.ports[0]?.postMessage(getState());
  } else if (message.type === "killswitch") {
    setKillSwitch(message.on);
    event.ports[0]?.postMessage(getState());
  } else if (message.type === "stats") {
    event.ports[0]?.postMessage(getState());
  } else if (message.type === "clearcache") {
    clearCache();
    event.ports[0]?.postMessage(getState());
  } else if (message.type === "transport" && event.ports[0]) {
    state.transport = new RemoteTransport(event.ports[0]);
    event.ports[0].postMessage({ type: "ready" });
  }
});

export { respond };
