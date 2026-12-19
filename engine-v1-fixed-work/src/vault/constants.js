// vault wire protocol constants.
//
// Every frame is a 9 byte header followed by a payload:
//
//   [0]      type
//   [1..4]   stream id, big endian
//   [5..8]   payload length, big endian
//
// Stream 0 is reserved for connection-level control frames (PING, CONFIG,
// GOAWAY). Everything else is scoped to the stream id it names, so frames for
// different streams can interleave freely inside one connection and never block
// each other. That is the whole point of the format: no head-of-line blocking
// below the relay's socket.

export const PROTOCOL_VERSION = 1;

export const FRAME = Object.freeze({
  OPEN: 0x01,
  META: 0x02,
  DATA: 0x03,
  WINDOW: 0x04,
  PRIORITY: 0x05,
  END: 0x06,
  RST: 0x07,
  PING: 0x08,
  CONFIG: 0x09,
  GOAWAY: 0x0a,
});

export const FRAME_NAME = Object.freeze(
  Object.fromEntries(Object.entries(FRAME).map(([name, value]) => [value, name])),
);

export const HEADER_SIZE = 9;

// Priority classes. Lower number wins. The document is fetched before anything
// it needs is even known, so it is separate from the resource classes; the
// browser asks for the rest only after the document lands.
export const PRIORITY = Object.freeze({
  DOCUMENT: 0,
  STYLE: 1,
  SCRIPT: 2,
  FETCH: 3,
  IMAGE: 4,
  MEDIA: 5,
});

export const PRIORITY_NAMES = Object.freeze([
  "document",
  "style",
  "script",
  "fetch",
  "image",
  "media",
]);

// Deficit round robin weights per priority class. Higher weight means more
// frames per scheduling turn. Scripts beat images by 4:1 but still cannot
// starve them, because every class is guaranteed one turn per round.
export const WEIGHT = Object.freeze([16, 12, 8, 6, 2, 1]);

// Per-stream flow control. A stream may have this many unacknowledged DATA
// bytes in flight before the scheduler parks it. 256 KiB is one maximum frame
// burst plus slack, small enough that a slow consumer cannot pin megabytes.
export const INITIAL_WINDOW = 256 * 1024;
export const MAX_WINDOW = 16 * 1024 * 1024;

// Largest DATA payload we will emit. Big enough to amortise the 9 byte header,
// small enough that a single frame never monopolises a connection turn.
export const MAX_FRAME_SIZE = 64 * 1024;

// Connection level defaults.
export const DEFAULTS = Object.freeze({
  minConnections: 2,
  maxConnections: 8,
  // Streams one connection will carry at once. Together with maxConnections
  // this is the concurrency ceiling: 8 * 128 = 1024 streams.
  maxStreamsPerConnection: 128,
  idleTimeoutMs: 45_000,
  connectTimeoutMs: 10_000,
  pingIntervalMs: 20_000,
  backoffBaseMs: 250,
  backoffMaxMs: 8_000,
  maxBufferedBytes: 1 << 20,
});

export const RST_REASON = Object.freeze({
  CANCEL: 0x01,
  TIMEOUT: 0x02,
  UPSTREAM: 0x03,
  PROTOCOL: 0x04,
  REFUSED: 0x05,
  EGRESS_DEAD: 0x06,
});

export const KILL_SWITCH_KEY = "vault:killswitch";
export const CLEARANCE_HEADER = "cf-mitigated";
export const CLEARANCE_COOKIE = "cf_clearance";
