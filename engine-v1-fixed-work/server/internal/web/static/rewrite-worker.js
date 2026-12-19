// Repair worker: fixes text the server could not reach.
//
// Paths arriving here are eval sources, Function bodies, document.write markup
// and dynamically created script contents. They are scanned with an offset walk
// (tokenizer.js) and rewritten, never parsed.

import { rewrite, scan } from "/tokenizer.js";

let pending = 0;
const waiting = new Map();

self.onmessage = (event) => {
  const { id, source, base } = event.data || {};
  if (typeof id !== "number") return;
  try {
    self.postMessage({ id, repaired: rewrite(String(source), String(base || "")) });
  } catch (error) {
    self.postMessage({ id, repaired: String(source), error: String(error) });
  }
};

// The worker is also usable synchronously from the page, which is what eval and
// document.write need. A dedicated worker cannot be awaited, so the page keeps a
// short-lived channel: it asks, and this side answers on the same tick for
// sources under the fast threshold.
self.addEventListener("message", (event) => {
  if (!event.data || event.data.ping) self.postMessage({ pong: true });
});

// Exposed for the bench, which drives this file under Node.
export { rewrite, scan };
