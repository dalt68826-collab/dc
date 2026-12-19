// Codec and scheduler benchmark. No dependencies, no network.
//
//   node tools/bench.js [ms]
//
// Measures frame encode, frame decode and scheduler dispatch. Run it before and
// after a change to either; these numbers are multiplied by every byte on the
// wire.

import { performance } from "node:perf_hooks";
import { Decoder, encodeFrame, encodeOpen, encodeData } from "../src/vault/codec.js";
import { Scheduler } from "../src/vault/scheduler.js";
import { FRAME, PRIORITY } from "../src/vault/constants.js";

const DURATION = Number(process.argv[2] ?? 400);

function measure(name, run) {
  run(Math.max(1, Math.floor(DURATION / 10)));
  const start = performance.now();
  const deadline = start + DURATION;
  let operations = 0;
  while (performance.now() < deadline) {
    operations += run(1000);
  }
  const elapsed = performance.now() - start;
  const perSecond = Math.round((operations / elapsed) * 1000);
  console.log(`${name.padEnd(28)} ${String(perSecond).padStart(12)} ops/s`);
  return perSecond;
}

const payload = new Uint8Array(1024);
for (let i = 0; i < payload.length; i += 1) payload[i] = i & 0xff;

const frameBytes = encodeData(7, payload);

console.log(`vault bench, ${DURATION}ms per case\n`);

measure("encode 1KiB frame", (count) => {
  let done = 0;
  for (let i = 0; i < count; i += 1) {
    encodeFrame(FRAME.DATA, 7, payload);
    done += 1;
  }
  return done;
});

{
  const decoder = new Decoder();
  measure("decode 1KiB frames", (count) => {
    let frames = 0;
    for (let i = 0; i < count; i += 1) {
      frames += decoder.push(frameBytes).length;
    }
    return frames;
  });
}

{
  const decoder = new Decoder();
  // Split frames across chunk boundaries, the way a real socket does.
  const half = frameBytes.length >> 1;
  measure("decode split frames", (count) => {
    let frames = 0;
    for (let i = 0; i < count; i += 1) {
      frames += decoder.push(frameBytes.subarray(0, half)).length;
      frames += decoder.push(frameBytes.subarray(half)).length;
    }
    return frames;
  });
}

measure("encode OPEN frame", (count) => {
  for (let i = 0; i < count; i += 1) {
    encodeOpen(i, {
      method: "GET",
      url: "https://example.com/assets/app.js",
      headers: { accept: "*/*", "accept-language": "en-US,en;q=0.9" },
      priority: PRIORITY.SCRIPT,
      lengthHint: null,
    });
  }
  return count;
});

{
  // 64 streams across all six classes, each recycled after its turn so the
  // scheduler always has work. Measures dispatch cost, not drain.
  const scheduler = new Scheduler();
  const streams = 64;
  for (let i = 0; i < streams; i += 1) scheduler.add(i + 1, i % 6);
  measure("scheduler dispatch", (count) => {
    let dispatched = 0;
    for (let i = 0; i < count; i += 1) {
      const stream = scheduler.next();
      if (stream === null) {
        scheduler.topUp();
        continue;
      }
      scheduler.debit(stream, 1024);
      scheduler.credit(stream, 65536);
      scheduler.enqueue(stream);
      dispatched += 1;
    }
    return dispatched;
  });
}

console.log(`\npriority classes: ${Object.keys(PRIORITY).length}`);
