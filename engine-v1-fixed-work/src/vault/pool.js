// Connection pool.
//
// A pooled connection is expensive to make (TCP, TLS, upgrade) and cheap to
// reuse, so the pool keeps a floor of them warm and opens more only under
// load. Two behaviours matter more than the rest:
//
//   * Origin affinity. Streams for the same origin prefer the same connection,
//     so the relay's upstream keep-alive pool actually gets hits instead of
//     dialling a fresh socket per request.
//   * Overflow with a ceiling. Concurrency comes from extra connections, then
//     from extra streams inside them, and never past maxConnections, because a
//     relay that opens 30 sockets per tab loses its advantage in TLS setup.
//
// Backoff is per relay URL: a relay that refuses connections slides down the
// list, and a healthy one is promoted, so a dead host degrades instead of
// failing the page.

import { DEFAULTS, FRAME } from "./constants.js";
import { Decoder, encodeConfig } from "./codec.js";

let nextConnId = 1;

export class Connection {
  constructor(pool, url, index) {
    this.id = `c${nextConnId++}`;
    this.pool = pool;
    this.url = url;
    this.index = index;
    this.state = "connecting";
    this.streams = new Set();
    this.decoder = new Decoder({ maxBufferedBytes: pool.maxBufferedBytes });
    this.createdAt = Date.now();
    this.lastActivity = Date.now();
    this.bytesIn = 0;
    this.bytesOut = 0;
    this.socket = null;
    this.pingTimer = null;
    this.openedAt = 0;
  }

  async open() {
    const WebSocketImpl = this.pool.WebSocketImpl;
    const socket = new WebSocketImpl(this.url, ["vault.v1"]);
    socket.binaryType = "arraybuffer";
    this.socket = socket;

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.state = "closed";
        try {
          socket.close();
        } catch {}
        reject(new Error(`vault: connect timeout to ${this.url}`));
      }, this.pool.connectTimeoutMs);

      socket.onopen = () => {
        clearTimeout(timer);
        this.state = "open";
        this.openedAt = Date.now();
        this.lastActivity = Date.now();
        this.send(encodeConfig(this.pool.handshakeSettings?.() ?? {}));
        this.pingTimer = setInterval(() => {
          if (this.state !== "open") return;
          const token = new Uint8Array(8);
          crypto.getRandomValues(token);
          this.send(FRAME.PING, 0, token);
          if (Date.now() - this.lastActivity > this.pool.idleTimeoutMs * 2) {
            this.close("idle timeout");
          }
        }, this.pool.pingIntervalMs);
        resolve(this);
      };

      socket.onmessage = (event) => {
        this.lastActivity = Date.now();
        const bytes = new Uint8Array(event.data);
        this.bytesIn += bytes.length;
        const frames = this.decoder.push(bytes);
        for (const frame of frames) this.pool.onFrame(this, frame);
      };

      socket.onclose = () => this.teardown("socket closed");
      socket.onerror = () => this.teardown("socket error");
    });
  }

  send(type, stream, payload = null) {
    if (this.state !== "open") return false;
    try {
      const bytes = this.pool.encode(type, stream, payload);
      this.socket.send(bytes);
      this.bytesOut += bytes.byteLength;
      this.lastActivity = Date.now();
      return true;
    } catch {
      this.teardown("send failed");
      return false;
    }
  }

  get load() {
    return this.streams.size;
  }

  get saturated() {
    return this.streams.size >= this.pool.maxStreamsPerConnection;
  }

  teardown(reason) {
    if (this.state === "closed") return;
    this.state = "closed";
    if (this.pingTimer) clearInterval(this.pingTimer);
    try {
      this.socket?.close();
    } catch {}
    this.pool.onClose(this, reason);
  }

  close(reason = "closing") {
    if (this.state === "closed") return;
    this.state = "closing";
    this.teardown(reason);
  }
}

export class Pool {
  constructor(options = {}) {
    this.relays = options.relays ?? [];
    this.minConnections = options.minConnections ?? DEFAULTS.minConnections;
    this.maxConnections = options.maxConnections ?? DEFAULTS.maxConnections;
    this.maxStreamsPerConnection =
      options.maxStreamsPerConnection ?? DEFAULTS.maxStreamsPerConnection;
    this.idleTimeoutMs = options.idleTimeoutMs ?? DEFAULTS.idleTimeoutMs;
    this.connectTimeoutMs = options.connectTimeoutMs ?? DEFAULTS.connectTimeoutMs;
    this.pingIntervalMs = options.pingIntervalMs ?? DEFAULTS.pingIntervalMs;
    this.maxBufferedBytes = options.maxBufferedBytes ?? DEFAULTS.maxBufferedBytes;
    this.backoffBaseMs = options.backoffBaseMs ?? DEFAULTS.backoffBaseMs;
    this.backoffMaxMs = options.backoffMaxMs ?? DEFAULTS.backoffMaxMs;
    this.WebSocketImpl = options.WebSocketImpl ?? WebSocket;
    this.handshakeSettings = options.handshakeSettings ?? (() => ({}));
    this.encode = options.encode;
    this.onFrame = options.onFrame ?? (() => {});
    this.onClose = (conn, reason) => this.handleClose(conn, reason);

    this.connections = [];
    this.affinity = new Map();
    this.failures = new Map();
    this.pending = 0;
    this.closed = false;
  }

  get healthy() {
    return this.connections.filter((conn) => conn.state === "open");
  }

  /** Relay order for a dial, preferring healthy hosts and penalising failures. */
  rankedRelays() {
    const now = Date.now();
    return this.relays
      .map((url, index) => {
        const failure = this.failures.get(url);
        let penalty = 0;
        if (failure) {
          const wait = failure.until - now;
          if (wait > 0) penalty = wait;
        }
        return { url, index, penalty };
      })
      .sort((a, b) => a.penalty - b.penalty || a.index - b.index);
  }

  noteFailure(url) {
    const previous = this.failures.get(url);
    const attempts = (previous?.attempts ?? 0) + 1;
    const delay = Math.min(this.backoffBaseMs * 2 ** (attempts - 1), this.backoffMaxMs);
    this.failures.set(url, { attempts, until: Date.now() + delay });
  }

  noteSuccess(url) {
    this.failures.delete(url);
  }

  /**
   * Pick a connection for a stream. Cheap and synchronous when a suitable
   * connection exists; otherwise it dials.
   */
  async acquire(origin, { affinity = true } = {}) {
    if (this.closed) throw new Error("vault: pool closed");

    const preferred = affinity ? this.affinity.get(origin) : null;
    if (preferred) {
      const conn = this.connections.find((c) => c.id === preferred);
      if (conn && conn.state === "open" && !conn.saturated) return conn;
    }

    const reuse = this.healthy
      .filter((conn) => !conn.saturated)
      .sort((a, b) => a.load - b.load)[0];
    if (reuse) {
      if (affinity) this.affinity.set(origin, reuse.id);
      return reuse;
    }

    if (this.connections.filter((c) => c.state !== "closed").length >= this.maxConnections) {
      // At the ceiling: queue behind the least loaded connection rather than
      // exceeding it.
      const least = this.healthy.sort((a, b) => a.load - b.load)[0];
      if (least) return least;
    }

    return this.dial(origin, affinity);
  }

  async dial(origin, affinity) {
    const target = this.rankedRelays()[0];
    if (!target) throw new Error("vault: no relay configured");
    this.pending += 1;
    try {
      const conn = new Connection(this, target.url, target.index);
      this.connections.push(conn);
      await conn.open();
      this.noteSuccess(target.url);
      if (affinity) this.affinity.set(origin, conn.id);
      return conn;
    } catch (error) {
      this.noteFailure(target.url);
      const dead = this.connections.at(-1);
      if (dead?.state !== "open") this.connections = this.connections.filter((c) => c !== dead);
      throw error;
    } finally {
      this.pending -= 1;
    }
  }

  /** Bring the pool up to its floor before the first page request. */
  async warm() {
    const target = Math.min(this.minConnections, this.maxConnections);
    const jobs = [];
    for (let i = this.connections.length; i < target; i += 1) {
      jobs.push(this.dial("__warm__", false).catch(() => null));
    }
    await Promise.all(jobs);
  }

  handleClose(conn) {
    this.connections = this.connections.filter((c) => c.id !== conn.id);
    for (const [origin, id] of this.affinity) {
      if (id === conn.id) this.affinity.delete(origin);
    }
    if (!this.closed && this.connections.length < this.minConnections) {
      this.dial("__refill__", false).catch(() => {});
    }
  }

  release(conn, stream) {
    conn.streams.delete(stream);
  }

  close() {
    this.closed = true;
    for (const conn of this.connections) conn.close("shutdown");
    this.connections = [];
    this.affinity.clear();
  }

  stats() {
    return {
      connections: this.connections.length,
      open: this.healthy.length,
      pending: this.pending,
      streams: this.connections.reduce((sum, c) => sum + c.streams.size, 0),
      relays: this.relays.length,
    };
  }
}
