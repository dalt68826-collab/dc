// VaultClient - the public transport.
//
// Drop-in for EpoxyClient / LibcurlClient: same constructor option shape
// ({ wisp } or { relay }), same request()/connect() surface, same default
// export. A build swaps the import line and nothing else.
//
// Everything below the surface differs. One request is one *stream* multiplexed
// inside a pooled connection, scheduled by priority and bounded by a two-way
// flow-control window, so a large image never blocks the stylesheet behind it
// and a burst of requests never opens a burst of sockets.

import { TransportClient } from "./base.js";
import { Pool } from "./pool.js";
import { Scheduler, priorityForType } from "./scheduler.js";
import { PROFILES, DEFAULT_PROFILE, getProfile, identityHeaders } from "../profiles/index.js";
import {
  DEFAULTS,
  FRAME,
  PRIORITY,
  PRIORITY_NAMES,
  RST_REASON,
} from "./constants.js";
import {
  decodeConfig,
  decodeMeta,
  decodeOpen,
  decodeUint32,
  encodeData,
  encodeEnd,
  encodeFrame,
  encodeMeta,
  encodeOpen,
  encodePriority,
  encodeRst,
  encodeWindow,
} from "./codec.js";

const STREAM_QUEUE_TARGET = 256 * 1024;

function normaliseHeaders(headers) {
  if (!headers) return [];
  if (Array.isArray(headers)) return headers.map(([n, v]) => [String(n), String(v)]);
  if (typeof Headers !== "undefined" && headers instanceof Headers) {
    return [...headers.entries()];
  }
  if (headers instanceof Map) return [...headers.entries()];
  const out = [];
  for (const [name, value] of Object.entries(headers)) {
    if (value === undefined || value === null) continue;
    if (Array.isArray(value)) for (const item of value) out.push([name, String(item)]);
    else out.push([name, String(value)]);
  }
  return out;
}

function headerValue(headers, name) {
  const target = name.toLowerCase();
  for (const [key, value] of headers) {
    if (key.toLowerCase() === target) return value;
  }
  return null;
}

export class VaultClient extends TransportClient {
  constructor(options = {}) {
    super(options);

    const relays = [];
    if (options.relay) relays.push(String(options.relay));
    if (Array.isArray(options.relays)) for (const url of options.relays) relays.push(String(url));
    // `wisp` is accepted for the same reason it exists upstream: so an
    // existing config keeps working when the import line changes.
    if (options.wisp) relays.push(String(options.wisp));
    if (relays.length === 0) {
      throw new Error("vault: pass one of { relay, relays, wisp } with a wss:// URL");
    }

    this.relays = relays;
    this.profile = options.profile ?? DEFAULT_PROFILE;
    this.scheduler = new Scheduler({ onDrain: () => this.pump() });
    this.nextStream = 1;
    this.streams = new Map();
    this.handlers = options.handlers ?? {};
    this.egress = options.egress ?? null;
    this.identity = options.identity ?? true;
    this.pinnedEgress = null;
    this.bytesIn = 0;
    this.bytesOut = 0;
    this.failures = 0;

    // Profile sanity: fail at construction, not on the first request.
    getProfile(this.profile);

    this.pool = new Pool({
      relays,
      minConnections: options.minConnections ?? DEFAULTS.minConnections,
      maxConnections: options.maxConnections ?? DEFAULTS.maxConnections,
      maxStreamsPerConnection:
        options.maxStreamsPerConnection ?? DEFAULTS.maxStreamsPerConnection,
      idleTimeoutMs: options.idleTimeoutMs ?? DEFAULTS.idleTimeoutMs,
      connectTimeoutMs: options.connectTimeoutMs ?? DEFAULTS.connectTimeoutMs,
      pingIntervalMs: options.pingIntervalMs ?? DEFAULTS.pingIntervalMs,
      maxBufferedBytes: options.maxBufferedBytes ?? DEFAULTS.maxBufferedBytes,
      backoffBaseMs: options.backoffBaseMs ?? DEFAULTS.backoffBaseMs,
      backoffMaxMs: options.backoffMaxMs ?? DEFAULTS.backoffMaxMs,
      WebSocketImpl: options.WebSocketImpl,
      encode: encodeFrame,
      handshakeSettings: () => ({
        protocol: "1",
        profile: this.profile,
        compression: "identity",
        window: String(DEFAULTS.maxBufferedBytes),
        egress: this.pinnedEgress ?? "",
      }),
      onFrame: (conn, frame) => this.onFrame(conn, frame),
    });

    this.readyPromise = this.pool.warm().then(() => {
      this.ready = true;
    });
  }

  // ---- connection control ------------------------------------------------

  /** Pin every following request of this client to one egress. */
  async useEgress(egressId) {
    this.pinnedEgress = egressId;
    for (const conn of this.pool.healthy) {
      conn.send(FRAME.CONFIG, 0, encodeFrame(FRAME.CONFIG, 0, null).subarray(9));
    }
  }

  // ---- request -----------------------------------------------------------

  async request(remote, method, body, headers, signal) {
    await this.readyPromise;
    if (signal?.aborted) throw new DOMException("aborted", "AbortError");

    const url = new URL(String(remote));
    const outgoing = normaliseHeaders(headers);
    if (this.identity) this.applyIdentity(url, outgoing);

    const destination = headerValue(outgoing, "sec-fetch-dest") ?? "";
    const priority = priorityForType(
      headerValue(outgoing, "accept") ?? "",
      destination,
    );

    const stream = this.nextStream++;
    const conn = await this.pool.acquire(url.origin);
    conn.streams.add(stream);
    this.scheduler.add(stream, priority);

    const record = {
      stream,
      conn,
      kind: "request",
      url: url.href,
      resolve: null,
      reject: null,
      controller: null,
      response: null,
      queue: [],
      ended: false,
      head: false,
      pendingBody: null,
      bodyOffset: 0,
    };
    this.streams.set(stream, record);

    const promise = new Promise((resolve, reject) => {
      record.resolve = resolve;
      record.reject = reject;
    });

    if (signal) {
      signal.addEventListener("abort", () => this.abort(stream), { once: true });
    }

    let payload = null;
    if (body !== undefined && body !== null && method !== "GET" && method !== "HEAD") {
      payload = await this.toBytes(body);
    }

    const openFrame = encodeOpen(stream, {
      method,
      url: url.href,
      headers: outgoing,
      priority,
      lengthHint: payload ? payload.length : null,
    });
    conn.send(FRAME.OPEN, stream, openFrame.subarray(9));
    record.head = true;

    if (payload) this.sendBody(record, payload);

    return promise;
  }

  applyIdentity(url, headers) {
    const profile = PROFILES[this.profile] ?? getProfile(this.profile);
    const has = (name) => headerValue(headers, name) !== null;
    const defaults = identityHeaders(profile, {
      referer: has("referer") ? headerValue(headers, "referer") : undefined,
    });
    for (const [name, value] of Object.entries(defaults)) {
      if (!has(name)) headers.push([name, value]);
    }
    if (!has("priority") && profile.family === "chrome") {
      headers.push(["priority", "u=0, i"]);
    }
  }

  async toBytes(body) {
    if (body instanceof Uint8Array) return body;
    if (body instanceof ArrayBuffer) return new Uint8Array(body);
    if (ArrayBuffer.isView(body)) {
      return new Uint8Array(body.buffer, body.byteOffset, body.byteLength);
    }
    if (typeof body === "string") return new TextEncoder().encode(body);
    if (body instanceof Blob) return new Uint8Array(await body.arrayBuffer());
    if (typeof body.arrayBuffer === "function") return new Uint8Array(await body.arrayBuffer());
    return new TextEncoder().encode(String(body));
  }

  sendBody(record, bytes) {
    record.pendingBody = bytes;
    record.bodyOffset = 0;
    this.flushBody(record);
  }

  flushBody(record) {
    const { stream, conn, pendingBody } = record;
    if (!pendingBody) return;
    const window = this.scheduler.windows.get(stream) ?? 0;
    if (window <= 0) {
      this.scheduler.enqueue(stream);
      return;
    }
    const remaining = pendingBody.length - record.bodyOffset;
    const size = Math.min(window, remaining, 64 * 1024);
    if (size <= 0) return;
    const chunk = pendingBody.subarray(record.bodyOffset, record.bodyOffset + size);
    conn.send(FRAME.DATA, stream, chunk);
    this.scheduler.debit(stream, size);
    record.bodyOffset += size;
    if (record.bodyOffset >= pendingBody.length) {
      record.pendingBody = null;
    } else {
      this.scheduler.enqueue(stream);
    }
  }

  /** Scheduling turn: send one frame for the highest-priority runnable stream. */
  pump() {
    for (let i = 0; i < 64; i += 1) {
      const stream = this.scheduler.next();
      if (stream === null) return;
      const record = this.streams.get(stream);
      if (!record) continue;
      if (record.pendingBody) this.flushBody(record);
      else if (record.queue.length > 0) this.flushQueue(record);
    }
  }

  flushQueue(record) {
    const { stream, conn } = record;
    const window = this.scheduler.windows.get(stream) ?? 0;
    if (window <= 0) {
      this.scheduler.enqueue(stream);
      return;
    }
    while (record.queue.length > 0) {
      const chunk = record.queue[0];
      const size = Math.min(chunk.length, window, 64 * 1024);
      const slice = size === chunk.length ? chunk : chunk.subarray(0, size);
      conn.send(FRAME.DATA, stream, slice);
      this.scheduler.debit(stream, size);
      if (size === chunk.length) record.queue.shift();
      else record.queue[0] = chunk.subarray(size);
      if ((this.scheduler.windows.get(stream) ?? 0) <= 0) break;
    }
    if (record.queue.length > 0) this.scheduler.enqueue(stream);
  }

  // ---- websocket ---------------------------------------------------------

  async connect(...args) {
    await this.readyPromise;
    const { url, origin, protocols, requestHeaders, handlers } = this.normaliseConnect(args);
    if (protocols.length > 0) {
      requestHeaders["sec-websocket-protocol"] = protocols.join(", ");
    }
    const headers = normaliseHeaders(requestHeaders);
    if (this.identity) this.applyIdentity(url, headers);

    const stream = this.nextStream++;
    const conn = await this.pool.acquire(origin);
    conn.streams.add(stream);
    this.scheduler.add(stream, PRIORITY.FETCH);

    const record = {
      stream,
      conn,
      kind: "websocket",
      url: url.href,
      handlers,
      queue: [],
      protocol: "",
      extensions: "",
      opened: false,
      pendingBody: null,
      bodyOffset: 0,
    };
    this.streams.set(stream, record);

    const openFrame = encodeOpen(stream, {
      method: "CONNECT",
      url: url.href,
      headers,
      priority: PRIORITY.FETCH,
      lengthHint: null,
    });
    conn.send(FRAME.OPEN, stream, openFrame.subarray(9));

    return [
      (data) => this.sendFrame(record, data),
      (code = 1000, reason = "") => {
        record.conn.send(encodeRst(stream, code));
        this.finish(stream, "close");
        try {
          record.handlers.onclose?.(code, reason);
        } catch {}
      },
    ];
  }

  async sendFrame(record, data) {
    let bytes;
    if (typeof data === "string") bytes = new TextEncoder().encode(data);
    else if (data instanceof ArrayBuffer) bytes = new Uint8Array(data);
    else if (ArrayBuffer.isView(data)) {
      bytes = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    } else if (data instanceof Blob) bytes = new Uint8Array(await data.arrayBuffer());
    else bytes = new TextEncoder().encode(String(data));
    this.sendBody(record, bytes);
  }

  // ---- inbound frames ----------------------------------------------------

  onFrame(conn, frame) {
    const record = this.streams.get(frame.stream);
    if (!record) return;
    switch (frame.type) {
      case FRAME.META:
        this.onMeta(record, frame);
        break;
      case FRAME.DATA:
        this.bytesIn += frame.payload.length;
        record.queue.push(frame.payload);
        if (record.kind === "websocket") this.flushWebSocket(record);
        else this.pump();
        break;
      case FRAME.WINDOW:
        this.scheduler.credit(frame.stream, decodeUint32(frame.payload));
        this.pump();
        break;
      case FRAME.PRIORITY: {
        const priority = frame.payload[0];
        if (priority <= PRIORITY.MEDIA) this.scheduler.setPriority(frame.stream, priority);
        break;
      }
      case FRAME.END:
        this.finish(record.stream, "end");
        break;
      case FRAME.RST:
        this.fail(record, `stream reset (${decodeUint32(frame.payload)})`);
        break;
      case FRAME.CONFIG:
        if (this.handlers.onConfig) this.handlers.onConfig(decodeConfig(frame.payload));
        break;
      default:
        break;
    }
  }

  flushWebSocket(record) {
    while (record.queue.length > 0) {
      const chunk = record.queue.shift();
      try {
        record.handlers.onmessage?.(chunk.buffer.slice(chunk.byteOffset, chunk.byteOffset + chunk.byteLength));
      } catch {}
      this.scheduler.credit(record.stream, chunk.length);
    }
  }

  onMeta(record, frame) {
    const meta = decodeMeta(frame.payload);
    if (record.kind === "websocket") {
      record.opened = meta.status === 101;
      const protocols = meta.headers.find(([name]) => name === "sec-websocket-protocol");
      record.protocol = protocols?.[1] ?? "";
      if (!record.opened && meta.status >= 400) {
        this.fail(record, `websocket upgrade refused (${meta.status})`);
        return;
      }
      try {
        record.handlers.onopen?.(record.protocol, "");
      } catch {}
      return;
    }

    const headers = new Headers();
    for (const [name, value] of meta.headers) {
      const lower = name.toLowerCase();
      if (lower === "content-encoding" || lower === "content-length") continue;
      if (lower === "set-cookie" || lower === "cookie") continue;
      if (lower === "connection" || lower === "transfer-encoding") continue;
      try {
        headers.append(name, value);
      } catch {}
    }

    let controller;
    const body = new ReadableStream({
      start: (c) => {
        controller = c;
      },
      pull: () => {
        this.flushResponse(record);
      },
      cancel: () => this.abort(record.stream),
    });
    record.controller = controller;

    const response = {
      status: meta.status,
      statusText: meta.statusText,
      headers,
      url: record.url,
      redirected: false,
      type: "basic",
      ok: meta.status >= 200 && meta.status < 300,
      body,
      async arrayBuffer() {
        return new Uint8Array(await new Response(body).arrayBuffer());
      },
      async text() {
        return new Response(body).text();
      },
      async json() {
        return new Response(body).json();
      },
      clone() {
        throw new Error("vault: response.clone() is not supported");
      },
    };
    record.response = response;
    record.resolve(response);
    this.flushResponse(record);
  }

  flushResponse(record) {
    const { controller } = record;
    if (!controller) return;
    while (record.queue.length > 0) {
      const chunk = record.queue.shift();
      record.controller.enqueue(chunk);
      this.bytesIn += 0;
      this.scheduler.credit(record.stream, chunk.length);
      const queued = record.controller.desiredSize ?? 1;
      if (queued <= 0 && record.queue.length > 0) break;
    }
    if (record.ended && record.queue.length === 0) {
      try {
        controller.close();
      } catch {}
      this.finish(record.stream, "close");
    }
  }

  // ---- teardown ----------------------------------------------------------

  abort(stream) {
    const record = this.streams.get(stream);
    if (!record) return;
    record.conn.send(encodeRst(stream, RST_REASON.CANCEL));
    this.fail(record, "aborted");
  }

  finish(stream, reason) {
    const record = this.streams.get(stream);
    if (!record) return;
    if (record.kind === "request" && record.controller && record.queue.length === 0) {
      try {
        record.controller.close();
      } catch {}
    }
    if (record.kind === "websocket" && reason === "end") {
      try {
        record.handlers.onclose?.(1000, "");
      } catch {}
    }
    this.cleanup(stream, record);
  }

  fail(record, message) {
    if (record.kind === "request") {
      if (record.reject) record.reject(new Error(`vault: ${message}`));
      else if (record.controller) {
        try {
          record.controller.error(new Error(`vault: ${message}`));
        } catch {}
      }
    } else {
      try {
        record.handlers.onerror?.(message);
      } catch {}
    }
    this.cleanup(record.stream, record);
  }

  cleanup(stream, record) {
    if (!this.streams.has(stream)) return;
    this.streams.delete(stream);
    this.scheduler.remove(stream);
    this.pool.release(record.conn, stream);
  }

  // ---- lifecycle ---------------------------------------------------------

  async close() {
    for (const stream of [...this.streams.keys()]) {
      const record = this.streams.get(stream);
      record?.conn.send(encodeRst(stream, RST_REASON.CANCEL));
    }
    this.streams.clear();
    this.pool.close();
    this.ready = false;
  }

  stats() {
    return {
      ready: this.ready,
      profile: this.profile,
      streams: this.streams.size,
      bytesIn: this.bytesIn,
      bytesOut: this.bytesOut,
      scheduler: this.scheduler.stats(),
      pool: this.pool.stats(),
    };
  }
}

export { PRIORITY, PRIORITY_NAMES, FRAME, encodeData, encodeEnd, encodeMeta, encodeOpen, encodePriority, encodeRst, encodeWindow, decodeOpen };
export default VaultClient;
