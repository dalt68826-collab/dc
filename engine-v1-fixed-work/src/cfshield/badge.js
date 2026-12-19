// Status badge.
//
// Lives in the proxied page, top right, and always carries an X. It only ever
// shows one of four states and never more than one badge at a time:
//
//   checking   a challenge was met and is running on its own
//   solve      automatic attempts are spent; one click needed
//   cleared    cf_clearance is stored for this origin and egress
//   failed     it did not clear
//
// Everything is inline styles plus one class per state, so a proxied page's own
// CSS cannot reshape it, and the host element is tagged for easy removal.

const STATE_CLASS = {
  checking: "#3b82f6",
  solve: "#f59e0b",
  cleared: "#22c55e",
  failed: "#ef4444",
};

const LABEL = {
  checking: "Clearing Cloudflare check…",
  solve: "Cloudflare check — click to solve",
  cleared: "Cloudflare clearance active",
  failed: "Cloudflare check failed",
};

export class Badge {
  constructor({ document: doc = globalThis.document, onSolve } = {}) {
    this.doc = doc;
    this.onSolve = onSolve;
    this.element = null;
    this.state = "idle";
    this.autoHide = null;
  }

  mount() {
    if (this.element || !this.doc) return this.element;
    const host = this.doc.createElement("div");
    host.setAttribute("data-vault", "badge");
    host.style.cssText = [
      "position:fixed",
      "top:12px",
      "right:12px",
      "z-index:2147483647",
      "display:flex",
      "align-items:center",
      "gap:8px",
      "padding:7px 8px 7px 11px",
      "border-radius:9px",
      "font:500 12px/1.3 -apple-system,BlinkMacSystemFont,Segoe UI,sans-serif",
      "color:#fff",
      "box-shadow:0 4px 14px rgba(0,0,0,.28)",
      "background:#3b82f6",
      "cursor:default",
      "user-select:none",
      "max-width:min(320px,calc(100vw - 24px))",
    ].join(";");

    const dot = this.doc.createElement("span");
    dot.style.cssText = "width:7px;height:7px;border-radius:50%;background:currentColor;opacity:.85;flex:none";
    host.appendChild(dot);

    this.label = this.doc.createElement("span");
    this.label.textContent = LABEL.checking;
    host.appendChild(this.label);

    this.action = this.doc.createElement("button");
    this.action.textContent = "Solve";
    this.action.style.cssText =
      "display:none;border:0;border-radius:6px;padding:3px 8px;font:600 11px -apple-system,sans-serif;background:rgba(255,255,255,.9);color:#111;cursor:pointer;flex:none";
    this.action.onclick = (event) => {
      event.stopPropagation();
      this.onSolve?.();
    };
    host.appendChild(this.action);

    const close = this.doc.createElement("button");
    close.textContent = "×";
    close.setAttribute("aria-label", "Close");
    close.style.cssText =
      "border:0;background:transparent;color:inherit;font:400 16px/1 -apple-system,sans-serif;padding:0 2px;cursor:pointer;opacity:.8;flex:none";
    close.onclick = (event) => {
      event.stopPropagation();
      this.destroy();
    };
    host.appendChild(close);

    this.element = host;
    (this.doc.body ?? this.doc.documentElement).appendChild(host);
    return host;
  }

  show(state) {
    if (!this.element) this.mount();
    if (!this.element) return;
    this.state = state;
    this.element.style.background = STATE_CLASS[state] ?? STATE_CLASS.checking;
    if (this.label) this.label.textContent = LABEL[state] ?? LABEL.checking;
    if (this.action) this.action.style.display = state === "solve" ? "inline-block" : "none";
    clearTimeout(this.autoHide);
    if (state === "cleared") this.autoHide = setTimeout(() => this.destroy(), 2500);
  }

  cleared() {
    this.show("cleared");
  }

  failed() {
    this.show("failed");
  }

  destroy() {
    clearTimeout(this.autoHide);
    this.element?.remove();
    this.element = null;
    this.state = "idle";
  }
}

export default Badge;
