// Weighted scheduler with per-stream flow control.
//
// Two jobs, deliberately kept together because they only make sense in pairs:
//
//  1. Decide which runnable stream gets the next turn on a connection.
//  2. Park streams that have filled their flow-control window, and wake them
//     when the peer returns credit.
//
// Deficit round robin over the priority classes. Every class keeps a deficit
// that grows by its weight each round; a class may send while its deficit is
// positive. That gives scripts a 8:2 edge over images without ever starving
// images, because a class with a queue and no credit still gets one frame in
// its turn.

import { INITIAL_WINDOW, MAX_WINDOW, PRIORITY, WEIGHT } from "./constants.js";

export class Scheduler {
  constructor({ weights = WEIGHT, onDrain = null } = {}) {
    this.weights = weights;
    this.onDrain = onDrain;
    this.queues = this.weights.map(() => []);
    this.deficit = this.weights.map(() => 0);
    this.cursor = 0;
    this.windows = new Map();
    this.parked = new Set();
    this.priorityOf = new Map();
    this.waiting = 0;
    this.scheduled = 0;
  }

  /** Register a stream and give it its opening window. */
  add(stream, priority = PRIORITY.FETCH) {
    this.windows.set(stream, INITIAL_WINDOW);
    this.priorityOf.set(stream, priority);
    this.enqueue(stream);
  }

  setPriority(stream, priority) {
    const to = Math.max(0, Math.min(this.queues.length - 1, priority));
    this.priorityOf.set(stream, to);
    const from = this.findQueue(stream);
    if (from === to) return;
    if (from !== -1) {
      this.queues[from] = this.queues[from].filter((id) => id !== stream);
      if (this.queues[from].length === 0 && this.waiting > 0) this.waiting -= 1;
    }
    this.queues[to].push(stream);
    this.waiting += 1;
  }

  findQueue(stream) {
    for (let i = 0; i < this.queues.length; i += 1) {
      if (this.queues[i].includes(stream)) return i;
    }
    return -1;
  }

  /** Mark a stream as having data ready. Idempotent while already queued. */
  enqueue(stream) {
    const window = this.windows.get(stream) ?? 0;
    if (window <= 0) {
      this.parked.add(stream);
      return;
    }
    if (this.findQueue(stream) !== -1) return;
    const priority = this.priorityOf.get(stream) ?? PRIORITY.FETCH;
    this.queues[priority].push(stream);
    this.waiting += 1;
  }

  remove(stream) {
    const from = this.findQueue(stream);
    if (from !== -1) {
      this.queues[from] = this.queues[from].filter((id) => id !== stream);
      if (this.queues[from].length === 0 && this.waiting > 0) this.waiting -= 1;
    }
    this.windows.delete(stream);
    this.parked.delete(stream);
    this.priorityOf.delete(stream);
  }

  /** Peer returned credit. Unpark anything that can move again. */
  credit(stream, increment) {
    if (!this.windows.has(stream)) return;
    const next = Math.min(this.windows.get(stream) + increment, MAX_WINDOW);
    this.windows.set(stream, next);
    if (next > 0 && this.parked.delete(stream)) this.enqueue(stream);
  }

  /** Bytes were written on behalf of a stream. */
  debit(stream, bytes) {
    const window = this.windows.get(stream) ?? 0;
    const next = Math.max(0, window - bytes);
    this.windows.set(stream, next);
    if (next === 0) {
      this.parked.add(stream);
      const from = this.findQueue(stream);
      if (from !== -1) {
        this.queues[from] = this.queues[from].filter((id) => id !== stream);
        if (this.queues[from].length === 0 && this.waiting > 0) this.waiting -= 1;
      }
    }
  }

  get runnable() {
    return this.waiting;
  }

  /**
   * Next stream permitted to send, or null. Deficits are spent as streams are
   * handed out, and the cursor keeps rounds fair across classes with equal
   * weight instead of always starting at the top.
   */
  next() {
    if (this.waiting === 0) return null;
    const classes = this.queues.length;
    for (let step = 0; step < classes * 2; step += 1) {
      const index = (this.cursor + step) % classes;
      const queue = this.queues[index];
      if (queue.length === 0) continue;
      if (this.deficit[index] <= 0) {
        this.deficit[index] += this.weights[index];
        continue;
      }
      const stream = queue.shift();
      this.deficit[index] -= 1;
      this.scheduled += 1;
      this.cursor = index;
      return stream;
    }
    return null;
  }

  /** Refill deficits at the end of a full pass so weights hold over time. */
  topUp() {
    for (let i = 0; i < this.deficit.length; i += 1) {
      if (this.deficit[i] < 0) this.deficit[i] = 0;
    }
    if (this.waiting > 0 && this.onDrain) this.onDrain(this.waiting);
  }

  /** Drop everything belonging to a dead connection and report the ids. */
  drainStreams() {
    const ids = new Set();
    for (const queue of this.queues) for (const id of queue) ids.add(id);
    for (const id of this.windows.keys()) ids.add(id);
    for (const queue of this.queues) queue.length = 0;
    this.windows.clear();
    this.parked.clear();
    this.waiting = 0;
    return [...ids];
  }

  stats() {
    return {
      scheduled: this.scheduled,
      waiting: this.waiting,
      parked: this.parked.size,
      perClass: this.queues.map((queue) => queue.length),
    };
  }
}

// Smallest priority class that fits a response, used to schedule by content
// type once the relay reports one.
export function priorityForType(contentType = "", destination = "") {
  if (destination === "document" || destination === "iframe") return PRIORITY.DOCUMENT;
  if (contentType.startsWith("text/css")) return PRIORITY.STYLE;
  if (contentType.includes("javascript") || contentType.includes("ecmascript")) {
    return PRIORITY.SCRIPT;
  }
  if (contentType.startsWith("image/")) return PRIORITY.IMAGE;
  if (contentType.startsWith("video/") || contentType.startsWith("audio/")) {
    return PRIORITY.MEDIA;
  }
  return PRIORITY.FETCH;
}
