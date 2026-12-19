// endisjet service worker.
//
// Its whole job is routing: keep the shell and the engine's own assets off the
// network path, send everything under /e/ upstream as-is, and let byte ranges and
// binaries through untouched so a video seek is not buffered through the
// rewriter.
//
// Note what is deliberately absent: there is no wasm, and no rewriting happens
// here. The document that arrives is already rewritten.

const PREFIX = "/e/";
const SHELL_CACHE = "endisjet-shell-v1";
const SHELL_ASSETS = ["/", "/shell.html", "/bootstrap.js", "/rewrite-worker.js", "/tokenizer.js", "/cfshield-detect.js"];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(SHELL_CACHE)
      .then((cache) => cache.addAll(SHELL_ASSETS))
      .then(() => self.skipWaiting())
      .catch(() => self.skipWaiting()),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil((async () => {
    const keep = new Set([SHELL_CACHE]);
    for (const name of await caches.keys()) {
      if (!keep.has(name)) await caches.delete(name);
    }
    await self.clients.claim();
  })());
});

self.addEventListener("fetch", (event) => {
  const request = event.request;
  const url = new URL(request.url);

  if (url.origin !== location.origin) return;

  // The vault socket is not a fetch; leave it alone.
  if (url.pathname.startsWith("/vault")) return;

  if (url.pathname.startsWith(PREFIX)) {
    event.respondWith(proxied(request, url));
    return;
  }

  // Engine assets: cache first, they change only on deploy.
  if (SHELL_ASSETS.includes(url.pathname)) {
    event.respondWith(shellAsset(request));
  }
});

async function shellAsset(request) {
  const cache = await caches.open(SHELL_CACHE);
  const hit = await cache.match(request);
  if (hit) return hit;
  const response = await fetch(request);
  if (response.ok) cache.put(request, response.clone());
  return response;
}

async function proxied(request, url) {
  // A range request is answered from upstream byte for byte; the engine does the
  // same, but skipping the worker's own logic keeps seeks fast.
  const response = await fetch(url.pathname + url.search, {
    method: request.method,
    headers: request.headers,
    body: request.method === "GET" || request.method === "HEAD" ? undefined : request.body,
    credentials: "same-origin",
    redirect: "follow",
  });

  if (request.mode === "navigate") {
    reportToShell(url.pathname, response);
  }
  return response;
}

// The shell gets the navigation status so it can show the badge. The challenge
// itself is rendered by the origin's own script inside the frame; this is only
// the reporting half.
async function reportToShell(pathname, response) {
  const headers = {};
  for (const name of ["content-type", "cf-mitigated"]) {
    const value = response.headers.get(name);
    if (value) headers[name] = value;
  }
  const clients = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
  for (const client of clients) {
    client.postMessage({
      source: "endisjet-sw",
      url: pathname,
      status: response.status,
      headers,
    });
  }
}
