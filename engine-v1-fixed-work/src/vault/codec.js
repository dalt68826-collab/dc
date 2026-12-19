// Frame codec.
//
// Encoders write straight into one preallocated buffer. The decoder is a
// streaming state machine that survives frames split across WebSocket
// messages, which happens on every large response because a WebSocket message
// is not a frame boundary and never was.

import {
  FRAME,
  FRAME_NAME,
  HEADER_SIZE,
  MAX_FRAME_SIZE,
  PROTOCOL_VERSION,
  DEFAULTS,
} from "./constants.js";

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder("latin1");

export function encodeFrame(type, stream, payload) {
  const length = payload ? payload.length : 0;
  if (length > MAX_FRAME_SIZE) {
    throw new RangeError(
      `vault: frame payload ${length} exceeds MAX_FRAME_SIZE ${MAX_FRAME_SIZE}`,
    );
  }
  // One allocation: header and payload together, so the socket gets a single
  // contiguous write and the peer gets one contiguous read.
  const out = new Uint8Array(HEADER_SIZE + length);
  out[0] = type;
  const view = new DataView(out.buffer);
  view.setUint32(1, stream, false);
  view.setUint32(5, length, false);
  if (length) out.set(payload, HEADER_SIZE);
  return out;
}

export const encodeData = (stream, bytes) => encodeFrame(FRAME.DATA, stream, bytes);
export const encodeEnd = (stream) => encodeFrame(FRAME.END, stream, null);
export const encodePing = (token) => encodeFrame(FRAME.PING, 0, token);

export function encodeRst(stream, reason) {
  const payload = new Uint8Array(4);
  new DataView(payload.buffer).setUint32(0, reason, false);
  return encodeFrame(FRAME.RST, stream, payload);
}

export function encodeWindow(stream, increment) {
  const payload = new Uint8Array(4);
  new DataView(payload.buffer).setUint32(0, increment, false);
  return encodeFrame(FRAME.WINDOW, stream, payload);
}

export function encodePriority(stream, priority) {
  return encodeFrame(FRAME.PRIORITY, stream, new Uint8Array([priority]));
}

export function encodeConfig(settings) {
  const entries = Object.entries(settings);
  let size = 2;
  for (const [key, value] of entries) {
    size += 2 + textEncoder.encode(key).length + 2 + textEncoder.encode(String(value)).length;
  }
  const payload = new Uint8Array(size);
  const view = new DataView(payload.buffer);
  let offset = 0;
  view.setUint16(offset, entries.length, false);
  offset += 2;
  for (const [key, value] of entries) {
    const name = textEncoder.encode(key);
    const val = textEncoder.encode(String(value));
    view.setUint16(offset, name.length, false);
    offset += 2;
    payload.set(name, offset);
    offset += name.length;
    view.setUint16(offset, val.length, false);
    offset += 2;
    payload.set(val, offset);
    offset += val.length;
  }
  return encodeFrame(FRAME.CONFIG, 0, payload);
}

export function encodeGoaway(lastStream) {
  const payload = new Uint8Array(4);
  new DataView(payload.buffer).setUint32(0, lastStream, false);
  return encodeFrame(FRAME.GOAWAY, 0, payload);
}

function encodeHeaderBlock(headers) {
  const entries = [];
  if (headers instanceof Map) {
    for (const [name, value] of headers) entries.push([name, String(value)]);
  } else if (Array.isArray(headers)) {
    for (const [name, value] of headers) entries.push([name, String(value)]);
  } else {
    for (const [name, value] of Object.entries(headers)) {
      if (value === undefined || value === null) continue;
      if (Array.isArray(value)) for (const item of value) entries.push([name, String(item)]);
      else entries.push([name, String(value)]);
    }
  }

  let size = 2;
  for (const [name, value] of entries) {
    size += 4 + textEncoder.encode(name).length + textEncoder.encode(value).length;
  }

  const block = new Uint8Array(size);
  const view = new DataView(block.buffer);
  let offset = 0;
  view.setUint16(offset, entries.length, false);
  offset += 2;
  for (const [name, value] of entries) {
    const nameBytes = textEncoder.encode(name.toLowerCase());
    const valueBytes = textEncoder.encode(value);
    view.setUint16(offset, nameBytes.length, false);
    offset += 2;
    block.set(nameBytes, offset);
    offset += nameBytes.length;
    view.setUint16(offset, valueBytes.length, false);
    offset += 2;
    block.set(valueBytes, offset);
    offset += valueBytes.length;
  }
  return block;
}

function decodeHeaderBlock(payload, offset) {
  const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
  const count = view.getUint16(offset, false);
  offset += 2;
  const headers = [];
  for (let i = 0; i < count; i += 1) {
    const nameLength = view.getUint16(offset, false);
    offset += 2;
    const name = textDecoder.decode(payload.subarray(offset, offset + nameLength));
    offset += nameLength;
    const valueLength = view.getUint16(offset, false);
    offset += 2;
    const value = textDecoder.decode(payload.subarray(offset, offset + valueLength));
    offset += valueLength;
    headers.push([name, value]);
  }
  return { headers, offset };
}

export function encodeOpen(stream, request) {
  const method = textEncoder.encode(request.method.toUpperCase());
  const url = textEncoder.encode(request.url);
  const headers = encodeHeaderBlock(request.headers ?? {});
  const lengthHint = request.lengthHint ? 1 : 0;

  // method | url | headers | priority | lengthHint(8)
  const payload = new Uint8Array(2 + method.length + 2 + url.length + headers.length + 1 + 8);
  const view = new DataView(payload.buffer);
  let offset = 0;
  view.setUint16(offset, method.length, false);
  offset += 2;
  payload.set(method, offset);
  offset += method.length;
  view.setUint16(offset, url.length, false);
  offset += 2;
  payload.set(url, offset);
  offset += url.length;
  payload.set(headers, offset);
  offset += headers.length;
  payload[offset] = request.priority ?? 3;
  offset += 1;
  view.setFloat64(offset, lengthHint ? request.lengthHint : -1, false);

  return encodeFrame(FRAME.OPEN, stream, payload);
}

export function decodeOpen(payload) {
  const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
  let offset = 0;
  const methodLength = view.getUint16(offset, false);
  offset += 2;
  const method = textDecoder.decode(payload.subarray(offset, offset + methodLength));
  offset += methodLength;
  const urlLength = view.getUint16(offset, false);
  offset += 2;
  const url = textDecoder.decode(payload.subarray(offset, offset + urlLength));
  offset += urlLength;
  const { headers, offset: afterHeaders } = decodeHeaderBlock(payload, offset);
  offset = afterHeaders;
  const priority = payload[offset];
  offset += 1;
  const lengthHint = view.getFloat64(offset, false);
  return {
    method,
    url,
    headers,
    priority,
    lengthHint: lengthHint < 0 ? null : lengthHint,
  };
}

export function encodeMeta(stream, response) {
  const statusText = textEncoder.encode(response.statusText ?? "");
  const headers = encodeHeaderBlock(response.headers ?? {});
  const payload = new Uint8Array(2 + 2 + statusText.length + headers.length);
  const view = new DataView(payload.buffer);
  let offset = 0;
  view.setUint16(offset, response.status, false);
  offset += 2;
  view.setUint16(offset, statusText.length, false);
  offset += 2;
  payload.set(statusText, offset);
  offset += statusText.length;
  payload.set(headers, offset);
  return encodeFrame(FRAME.META, stream, payload);
}

export function decodeMeta(payload) {
  const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
  const status = view.getUint16(0, false);
  const statusTextLength = view.getUint16(2, false);
  const statusText = textDecoder.decode(payload.subarray(4, 4 + statusTextLength));
  const { headers } = decodeHeaderBlock(payload, 4 + statusTextLength);
  return { status, statusText, headers };
}

export function decodeConfig(payload) {
  const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
  const count = view.getUint16(0, false);
  let offset = 2;
  const settings = {};
  for (let i = 0; i < count; i += 1) {
    const keyLength = view.getUint16(offset, false);
    offset += 2;
    const key = textDecoder.decode(payload.subarray(offset, offset + keyLength));
    offset += keyLength;
    const valueLength = view.getUint16(offset, false);
    offset += 2;
    settings[key] = textDecoder.decode(payload.subarray(offset, offset + valueLength));
    offset += valueLength;
  }
  return settings;
}

export const decodeUint32 = (payload) =>
  new DataView(payload.buffer, payload.byteOffset, payload.byteLength).getUint32(0, false);

// Streaming decoder. push() takes whatever the socket delivered and returns the
// frames that are now complete, in order. Partial frames stay buffered until
// their remainder arrives.
export class Decoder {
  constructor({ maxBufferedBytes = DEFAULTS.maxBufferedBytes } = {}) {
    this.buffer = new Uint8Array(8192);
    this.length = 0;
    this.read = 0;
    this.maxBufferedBytes = maxBufferedBytes;
    this.dropped = 0;
    this.frameCount = 0;
  }

  #reserve(extra) {
    if (this.read === this.length) {
      this.read = 0;
      this.length = 0;
      return;
    }
    if (this.read > 65536) {
      this.buffer.copyWithin(0, this.read, this.length);
      this.length -= this.read;
      this.read = 0;
    }
    if (this.length + extra <= this.buffer.length) return;
    let capacity = this.buffer.length;
    while (capacity < this.length + extra) capacity *= 2;
    const next = new Uint8Array(capacity);
    next.set(this.buffer.subarray(this.read, this.length));
    this.length -= this.read;
    this.read = 0;
    this.buffer = next;
  }

  push(chunk) {
    const bytes = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk);
    this.#reserve(bytes.length);
    this.buffer.set(bytes, this.length);
    this.length += bytes.length;

    const frames = [];
    while (this.length - this.read >= HEADER_SIZE) {
      const view = new DataView(this.buffer.buffer, this.read, HEADER_SIZE);
      const type = this.buffer[this.read];
      const stream = view.getUint32(1, false);
      const payloadLength = view.getUint32(5, false);
      if (payloadLength > MAX_FRAME_SIZE) {
        // A frame longer than the maximum can only be a desync. Drop the
        // buffered bytes and let the pool tear the connection down.
        this.dropped += this.length - this.read;
        this.read = this.length;
        break;
      }
      if (this.length - this.read < HEADER_SIZE + payloadLength) break;
      const start = this.read + HEADER_SIZE;
      frames.push({
        type,
        name: FRAME_NAME[type] ?? `0x${type.toString(16)}`,
        stream,
        payload: this.buffer.subarray(start, start + payloadLength),
      });
      this.frameCount += 1;
      this.read = start + payloadLength;
    }
    return frames;
  }

  get buffered() {
    return this.length - this.read;
  }

  reset() {
    this.read = 0;
    this.length = 0;
  }
}

export const protocolVersion = PROTOCOL_VERSION;
