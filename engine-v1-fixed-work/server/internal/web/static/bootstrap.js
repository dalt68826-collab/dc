// endisjet bootstrap: the patch layer that runs inside the frame.
//
// The server rewrote the document before it arrived, so most URLs are already
// proxy paths. What the server cannot reach is anything computed after load:
// fetch, XHR, sockets, dynamically built script text. This file covers those.
//
// It is deliberately thin and dumb. The repair worker does the one hard part
// (script text) with an offset scanner; everything else here is a one-line
// wrapper, because a clever parser in the page is exactly the cost we moved to
// the server.

(() => {
  const PREFIX = "/e/";
  const ORIGIN = location.origin;

  function encode(input) {
    if (input == null) return input;
    const raw = typeof input === "string" ? input : input instanceof URL ? input.href : String(input);
    if (!raw || raw.startsWith(PREFIX)) return raw;
    if (raw.startsWith("data:") || raw.startsWith("blob:") || raw.startsWith("javascript:")) return raw;

    // The frame's own route already carries the far origin, so a root-relative
    // path resolves against it without help.
    if (raw.startsWith("/") && !raw.startsWith("//")) {
      const route = location.pathname.slice(PREFIX.length);
      const cut = route.indexOf("/", route.indexOf("/") + 1);
      const host = cut === -1 ? route : route.slice(0, cut);
      return PREFIX + host.split("/").slice(0, 2).join("/") + raw;
    }
    let parsed;
    try { parsed = new URL(raw, decodeRoute()); } catch { return raw; }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return raw;
    return PREFIX + parsed.protocol.slice(0, -1) + "/" + parsed.host + parsed.pathname + parsed.search + parsed.hash;
  }

  // decodeRoute turns /e/https/host/path back into https://host/path, which is
  // the base every relative URL in the page assumes.
  function decodeRoute(path = location.pathname) {
    const rest = path.slice(PREFIX.length);
    const cut = rest.indexOf("/");
    if (cut === -1) return location.href;
    return rest.slice(0, cut) + "://" + rest.slice(cut + 1);
  }

  window.__endisjet = { encode, decodeRoute };

  // fetch
  const realFetch = window.fetch;
  window.fetch = function (input, init) {
    if (input instanceof Request) {
      const next = new Request(encode(input.url), input);
      return realFetch.call(this, next, init);
    }
    return realFetch.call(this, encode(input), init);
  };

  // XHR
  const realOpen = XMLHttpRequest.prototype.open;
  XMLHttpRequest.prototype.open = function (method, url, ...rest) {
    return realOpen.call(this, method, encode(url), ...rest);
  };

  // WebSocket and EventSource. The transport tunnels these as CONNECT streams.
  const RealSocket = window.WebSocket;
  window.WebSocket = class extends RealSocket {
    constructor(url, protocols) {
      super(encode(url).replace(/^\/e\/http/, "ws://" + "").replace("ws://", "wss://" ) === url ? url : socketURL(url), protocols);
    }
  };

  function socketURL(url) {
    const encoded = encode(url);
    return ORIGIN.replace(/^http/, "ws") + encoded;
  }

  const RealSource = window.EventSource;
  if (RealSource) {
    window.EventSource = class extends RealSource {
      constructor(url, init) {
        super(ORIGIN + encode(url), init);
      }
    };
  }

  // Workers and dynamic script text
  if (window.Worker) {
    const RealWorker = window.Worker;
    window.Worker = class extends RealWorker {
      constructor(url, options) {
        super(typeof url === "string" ? ORIGIN + encode(url) : url, options);
      }
    };
    window.Worker.prototype.postMessage = RealWorker.prototype.postMessage;
  }

  const realImportScripts = window.importScripts;
  if (realImportScripts) {
    window.importScripts = function (...urls) {
      return realImportScripts.apply(this, urls.map((url) => ORIGIN + encode(url)));
    };
  }

  // eval and new Function get their source fixed by the worker before execution.
  const worker = window.__endisjetWorker;

  const realEval = window.eval;
  window.eval = function (source) {
    return worker ? worker.repairSync(source, decodeRoute()) : realEval(source);
  };

  const RealFunction = window.Function;
  const patchedFunction = function (...args) {
    if (worker && args.length) {
      args[args.length - 1] = worker.repairSync(String(args[args.length - 1]), decodeRoute());
    }
    return RealFunction.apply(this, args);
  };
  patchedFunction.prototype = RealFunction.prototype;
  window.Function = patchedFunction;

  // document.write
  const realWrite = document.write.bind(document);
  document.write = (markup) => {
    realWrite(worker ? worker.repairSync(String(markup), decodeRoute()) : markup);
  };

  // history: keep the address bar honest without a full reload
  for (const name of ["pushState", "replaceState"]) {
    const real = history[name].bind(history);
    history[name] = (state, title, url) => real(state, title, url == null ? url : encode(url));
  }

  // postMessage: an origin the parent cannot match is reported as a wildcard so
  // widget handshakes still land.
  const realPost = window.postMessage;
  window.postMessage = function (message, targetOrigin, ...rest) {
    const origin = targetOrigin === location.origin ? ORIGIN : targetOrigin;
    return realPost.call(this, message, origin === "*" ? "*" : origin, ...rest);
  };
})();
