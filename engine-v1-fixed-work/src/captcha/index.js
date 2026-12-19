// Captcha hardening.
//
// This does not solve captchas. It makes the page's own captcha work, which is
// what a proxy breaks. reCAPTCHA, hCaptcha and Turnstile all handshake with
// their parent frame over postMessage and all of them compare the origin they
// were told to expect with the origin they actually see. Behind a proxy those
// disagree and the widget sits at "checking your browser" forever.
//
// Every patch below is reversible and installed in a fixed order, because a
// couple of them depend on an earlier one having already fixed the underlying
// value. Nothing here touches the network.
//
// Honest ceiling: a widget that renders and handshakes will pass a normal user
// through. A hard challenge still needs a click, and a flagged IP fails no
// matter how good the page looks.

import { Badge } from "../cfshield/badge.js";

const PATCH_FLAG = "__vaultCaptcha";

/** origin/keyed origin map, filled by the reply bridge. */
const originMap = new Map();

function patchMessageOrigin(win) {
  const original = win.MessageEvent;
  if (!original?.prototype || original.prototype[PATCH_FLAG]) return null;
  const descriptor = Object.getOwnPropertyDescriptor(original.prototype, "origin");
  Object.defineProperty(original.prototype, "origin", {
    get() {
      const raw = descriptor?.get?.call(this);
      return originMap.get(raw) ?? raw;
    },
    configurable: true,
  });
  original.prototype[PATCH_FLAG] = true;
  return () => {
    if (descriptor) Object.defineProperty(original.prototype, "origin", descriptor);
    delete original.prototype[PATCH_FLAG];
  };
}

function patchReferrer(win) {
  const descriptor = Object.getOwnPropertyDescriptor(win.document, "referrer");
  if (!descriptor?.get) return null;
  Object.defineProperty(win.document, "referrer", {
    get() {
      const raw = descriptor.get.call(this);
      if (!raw) return raw;
      try {
        // A challenge validates the referrer host, so present the real origin
        // rather than the proxy's.
        return originMap.get(new URL(raw).origin) ?? raw;
      } catch {
        return raw;
      }
    },
    configurable: true,
  });
  return () => Object.defineProperty(win.document, "referrer", descriptor);
}

function patchAncestors(win) {
  // ancestorOrigins is a read-only browser security signal on Location, not
  // Document. Do not synthesize or override it: doing so can break CAPTCHA
  // origin checks and cross-origin frame behavior.
  return null;
}

function patchWebdriver(_win) {
  // Preserve the browser's native automation signal. Spoofing it is brittle
  // and can cause security widgets to reject an otherwise valid session.
  return null;
}

function patchLanguages(win, acceptLanguage) {
  if (!acceptLanguage) return null;
  const languages = acceptLanguage
    .split(",")
    .map((part) => part.trim().split(";")[0])
    .filter(Boolean);
  const descriptor = Object.getOwnPropertyDescriptor(win.navigator, "languages");
  try {
    Object.defineProperty(win.navigator, "languages", {
      get: () => languages,
      configurable: true,
    });
  } catch {
    return null;
  }
  return () => {
    if (descriptor) Object.defineProperty(win.navigator, "languages", descriptor);
    else delete win.navigator.languages;
  };
}

/**
 * Widget healer.
 *
 * Two failure shapes worth repairing:
 *   * a widget that laid out at 0x0 because the iframe was measured before the
 *     stylesheet arrived. It never recovers on its own.
 *   * an invisible Turnstile that already passed but whose callback never fired,
 *     leaving the form's submit button disabled.
 */
function healWidgets(win) {
  const doc = win.document;
  if (!doc?.body) return null;
  let timer = null;

  const repair = () => {
    for (const frame of doc.querySelectorAll("iframe[src*='recaptcha'],iframe[src*='hcaptcha'],iframe[src*='challenges.cloudflare.com']")) {
      const rect = frame.getBoundingClientRect();
      if (rect.width === 0 || rect.height === 0) {
        frame.style.width = frame.dataset.size === "invisible" ? "1px" : "304px";
        frame.style.height = "78px";
        frame.style.visibility = "visible";
        frame.setAttribute("data-vault-healed", "1");
      }
    }

    for (const box of doc.querySelectorAll(".cf-turnstile[data-sitekey]")) {
      if (box.dataset.vaultHealed) continue;
      box.dataset.vaultHealed = "1";
      if (win.turnstile?.render && !box.querySelector("iframe")) {
        try {
          win.turnstile.render(box, { sitekey: box.dataset.sitekey });
        } catch {}
      }
    }

    for (const hidden of doc.querySelectorAll("input[name='cf-turnstile-response'][value]")) {
      if (hidden.value && hidden.value.length > 20) {
        const form = hidden.closest("form");
        const submit = form?.querySelector("[type=submit]");
        if (submit?.disabled) submit.disabled = false;
      }
    }
  };

  const observer = new win.MutationObserver(repair);
  observer.observe(doc.documentElement, { childList: true, subtree: true });
  timer = win.setInterval(repair, 1500);
  repair();

  return () => {
    observer.disconnect();
    clearInterval(timer);
  };
}

export const PATCHES = [
  { name: "message-origin", apply: patchMessageOrigin },
  { name: "referrer", apply: patchReferrer },
  { name: "ancestors", apply: patchAncestors },
  { name: "webdriver", apply: patchWebdriver },
  { name: "languages", apply: patchLanguages, options: (ctx) => [ctx.acceptLanguage] },
  { name: "widget-healer", apply: healWidgets },
];

export class CaptchaHardener {
  constructor({ win = globalThis, acceptLanguage = "en-US,en;q=0.9", badge } = {}) {
    this.win = win;
    this.acceptLanguage = acceptLanguage;
    this.badge = badge ?? null;
    this.reverts = [];
    this.installed = false;
    this.origins = originMap;
  }

  /** Teach the bridge a proxy-origin -> real-origin pair. */
  mapOrigin(proxyOrigin, realOrigin) {
    this.origins.set(proxyOrigin, realOrigin);
    return this.origins.size;
  }

  install() {
    if (this.installed) return this.reverts.length;
    for (const patch of PATCHES) {
      try {
        const extra = patch.options?.({ acceptLanguage: this.acceptLanguage }) ?? [];
        const revert = patch.apply(this.win, ...extra);
        if (revert) this.reverts.push(revert);
      } catch {
        // A patch that cannot apply in this browser is skipped, not fatal.
      }
    }
    this.installed = true;
    this.badge?.show("checking");
    return this.reverts.length;
  }

  uninstall() {
    while (this.reverts.length) {
      try {
        this.reverts.pop()();
      } catch {}
    }
    this.installed = false;
  }

  /** Rewrite the origin a reply is attributed to, for the message bridge. */
  rewriteReply(event, proxyOrigin, realOrigin) {
    this.mapOrigin(proxyOrigin, realOrigin);
    try {
      Object.defineProperty(event, "origin", { value: realOrigin, configurable: true });
    } catch {}
    return event;
  }
}

export function install(options) {
  const hardener = new CaptchaHardener(options);
  hardener.install();
  return hardener;
}

export { Badge };
export default CaptchaHardener;
