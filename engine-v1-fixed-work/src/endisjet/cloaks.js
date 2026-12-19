// Leak cloaks.
//
// An egress IP that disagrees with the rest of the browser is worse than no
// egress at all, because the mismatch is itself a signal. Four things give the
// real location away and all four are patched here:
//
//   WebRTC      a host candidate carries the local LAN address, and a STUN
//               round trip carries the real public IP even when HTTP goes
//               through the proxy. Stripped to host candidates by default.
//   timezone    Intl and Date report the machine's zone.
//   locale      navigator.language and .languages.
//   geolocation the permission prompt returns the real position.
//
// Values come from the canary result for the egress in use, so the story the
// browser tells is the story the IP tells. Region presets supply the same
// values when no canary has run.
//
// Every cloak is reversible and none of them touch the network.

import { REGIONS } from "./regions.js";

export class Cloaker {
  constructor({ win = globalThis } = {}) {
    this.win = win;
    this.reverts = [];
    this.applied = [];
  }

  clear() {
    while (this.reverts.length) {
      try {
        this.reverts.pop()();
      } catch {}
    }
    this.applied = [];
  }

  /** WebRTC: keep host candidates, drop server-reflexive ones. */
  webrtc({ mode = "host" } = {}) {
    const win = this.win;
    const Original = win.RTCPeerConnection ?? win.webkitRTCPeerConnection;
    if (!Original) return false;
    if (mode === "off") {
      const wrapper = function (config, ...rest) {
        const next = { ...(config ?? {}) };
        if (next.iceServers) next.iceServers = [];
        return new Original(next, ...rest);
      };
      wrapper.prototype = Original.prototype;
      win.RTCPeerConnection = wrapper;
      this.reverts.push(() => {
        win.RTCPeerConnection = Original;
      });
      this.applied.push("webrtc:off");
      return true;
    }

    const filter = (original) =>
      function (config, ...rest) {
        const pc = new original(config, ...rest);
        const push = pc.onicecandidate;
        pc.onicecandidate = (event) => {
          if (event.candidate && / (srflx|relay) /.test(` ${event.candidate.type} `)) {
            return push?.call(pc, { candidate: null });
          }
          return push?.call(pc, event);
        };
        return pc;
      };

    win.RTCPeerConnection = filter(Original);
    this.reverts.push(() => {
      win.RTCPeerConnection = Original;
    });
    this.applied.push("webrtc:host");
    return true;
  }

  /** Timezone, via Intl.DateTimeFormat and Date.prototype.getTimezoneOffset. */
  timezone(zone) {
    if (!zone) return false;
    const win = this.win;
    const originalFormat = win.Intl.DateTimeFormat.prototype.resolvedOptions;
    win.Intl.DateTimeFormat.prototype.resolvedOptions = function () {
      const result = originalFormat.call(this);
      return { ...result, timeZone: zone };
    };
    this.reverts.push(() => {
      win.Intl.DateTimeFormat.prototype.resolvedOptions = originalFormat;
    });

    const originalOffset = win.Date.prototype.getTimezoneOffset;
    const offset = offsetForZone(zone, new Date());
    if (offset !== null) {
      win.Date.prototype.getTimezoneOffset = () => offset;
      this.reverts.push(() => {
        win.Date.prototype.getTimezoneOffset = originalOffset;
      });
    }
    this.applied.push(`timezone:${zone}`);
    return true;
  }

  locale(acceptLanguage) {
    if (!acceptLanguage) return false;
    const win = this.win;
    const list = acceptLanguage
      .split(",")
      .map((part) => part.trim().split(";")[0])
      .filter(Boolean);
    if (list.length === 0) return false;
    const language = Object.getOwnPropertyDescriptor(win.Navigator.prototype, "language");
    const languages = Object.getOwnPropertyDescriptor(win.Navigator.prototype, "languages");
    try {
      Object.defineProperty(win.Navigator.prototype, "language", {
        get: () => list[0],
        configurable: true,
      });
      Object.defineProperty(win.Navigator.prototype, "languages", {
        get: () => list,
        configurable: true,
      });
    } catch {
      return false;
    }
    this.reverts.push(() => {
      if (language) Object.defineProperty(win.Navigator.prototype, "language", language);
      if (languages) Object.defineProperty(win.Navigator.prototype, "languages", languages);
    });
    this.applied.push(`locale:${list[0]}`);
    return true;
  }

  /** Geolocation: fixed coordinates, jittered a few metres. */
  geolocation(lat, lon) {
    if (typeof lat !== "number" || typeof lon !== "number") return false;
    const geo = this.win.navigator?.geolocation;
    if (!geo) return false;
    const original = geo.getCurrentPosition;
    geo.getCurrentPosition = (success, error, options) => {
      const coords = {
        latitude: lat + (Math.random() - 0.5) / 2000,
        longitude: lon + (Math.random() - 0.5) / 2000,
        accuracy: 30,
        altitude: null,
        altitudeAccuracy: null,
        heading: null,
        speed: null,
      };
      success?.({ coords, timestamp: Date.now() });
      return undefined;
    };
    this.reverts.push(() => {
      geo.getCurrentPosition = original;
    });
    this.applied.push("geolocation");
    return true;
  }

  /**
   * Apply everything the region and canary agree on. Canary data wins; the
   * preset fills what it cannot supply.
   */
  applyRegion(regionCode, canary = null) {
    const region = REGIONS[regionCode];
    if (!region) return this.applied;
    this.clear();
    this.webrtc({ mode: region.webrtc ?? "host" });
    this.timezone(canary?.timezone ?? region.timezone);
    this.locale(region.acceptLanguage);
    if (region.lat !== undefined) this.geolocation(region.lat, region.lon);
    return this.applied;
  }

  stats() {
    return { applied: [...this.applied] };
  }
}

function offsetForZone(zone, date) {
  try {
    const formatter = new Intl.DateTimeFormat("en-US", {
      timeZone: zone,
      timeZoneName: "shortOffset",
    });
    const part = formatter.formatToParts(date).find((item) => item.type === "timeZoneName");
    if (!part) return null;
    const match = part.value.match(/GMT([+-])(\d{1,2})(?::(\d{2}))?/);
    if (!match) return match && /GMT/.test(part.value) ? 0 : null;
    const minutes = Number(match[2]) * 60 + Number(match[3] ?? 0);
    return match[1] === "-" ? minutes : -minutes;
  } catch {
    return null;
  }
}

export default Cloaker;
