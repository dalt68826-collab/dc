#!/usr/bin/env node
// Benchmark for the parts of the engine that run in Node.
//
// The Go rewriter cannot be timed here (no toolchain in the build sandbox), so
// this measures the two JavaScript pieces for real and prints the Go figures as
// unmeasured rather than inventing them.
//
// The URL-encoder mirror below is a JS copy of server/internal/rewrite/urlmap.go.

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const staticDir = join(here, "..", "server", "internal", "web", "static");

const tokenizer = await import(join(staticDir, "tokenizer.js"));
const detect = await import(join(staticDir, "cfshield-detect.js"));

function time(label, iterations, fn) {
  // Warm up so the first-run compile cost is not the headline number.
  for (let i = 0; i < Math.min(50, iterations); i++) fn(i);
  const start = process.hrtime.bigint();
  for (let i = 0; i < iterations; i++) fn(i);
  const nanos = Number(process.hrtime.bigint() - start);
  const perSecond = Math.round(iterations / (nanos / 1e9));
  console.log(`${label.padEnd(42)} ${perSecond.toLocaleString("en-US").padStart(12)} ops/s`);
  return perSecond;
}

const SCRIPT = readFileSync(join(staticDir, "bootstrap.js"), "utf8").repeat(4);
const MARKUP = `<div class="a"><img src="/i.png" srcset="/a.png 1x"><a href="/x">go</a></div>`.repeat(200);

console.log("engine bench\n");
console.log(`script sample   ${(SCRIPT.length / 1024).toFixed(0)} KiB`);
console.log(`markup sample   ${(MARKUP.length / 1024).toFixed(0)} KiB\n`);

time("repair scan, script bytes", 400, () => tokenizer.scan(SCRIPT));
time("repair scan, markup bytes", 2000, () => tokenizer.scan(MARKUP));
time("repair rewrite, markup", 1000, () => tokenizer.rewrite(MARKUP, "https://example.com/dir/"));
time("classify, challenge body", 20000, () =>
  detect.classify({ status: 403, headers: new Headers({ "cf-mitigated": "challenge" }) }));

console.log("\nnot measured here (needs a Go toolchain):");
console.log("  Go streaming rewriter tokens/s — run `go test ./internal/rewrite -bench .`");
console.log("  cache hit path under load      — run `go test ./internal/engine -bench .`");
