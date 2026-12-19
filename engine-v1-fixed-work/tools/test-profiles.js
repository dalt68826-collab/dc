// Profile drift test.
//
// src/profiles/index.js and server/internal/egress/profile.go carry the same
// table. The browser side and the relay side must agree or the UA, the client
// hints, the language and the handshake stop describing the same browser, which
// is worse than not spoofing at all.
//
// Read-only, no dependencies.

import { readFileSync } from "node:fs";
import { PROFILES } from "../src/profiles/index.js";

const GO = "server/internal/egress/profile.go";
const FIELDS = [
  ["ua", "UA"],
  ["chUa", "ChUA"],
  ["acceptLanguage", "AcceptLanguage"],
  ["tlsProfile", "TLSProfile"],
];

function blocks(source, pattern) {
  const out = new Map();
  let current = null;
  let buffer = [];
  for (const line of source.split("\n")) {
    const match = line.match(pattern);
    if (match) {
      if (current) out.set(current, buffer.join("\n"));
      current = match[1];
      buffer = [];
      continue;
    }
    if (current) buffer.push(line);
  }
  if (current) out.set(current, buffer.join("\n"));
  return out;
}

function value(block, key) {
  const pattern = new RegExp(`\\b${key}:\\s*("(?:[^"\\\\]|\\\\.)*"|'[^']*')`);
  const match = block.match(pattern);
  if (!match) return null;
  const raw = match[1].slice(1, -1);
  return raw.replace(/\\"/g, '"').replace(/\\\\/g, "\\");
}

const goSource = readFileSync(GO, "utf8");
const goBlocks = blocks(goSource, /^\t"([a-z0-9_]+)":\s*\{/);

let failures = 0;
let checked = 0;

for (const [id, profile] of Object.entries(PROFILES)) {
  const block = goBlocks.get(id);
  if (!block) {
    console.error(`FAIL ${id}: missing from ${GO}`);
    failures += 1;
    continue;
  }
  for (const [jsField, goField] of FIELDS) {
    const expected = String(profile[jsField] ?? "");
    const actual = value(block, goField);
    checked += 1;
    if (actual === null) {
      console.error(`FAIL ${id}.${jsField}: no ${goField} in Go block`);
      failures += 1;
      continue;
    }
    if (actual !== expected) {
      console.error(`FAIL ${id}.${jsField}\n  js: ${JSON.stringify(expected)}\n  go: ${JSON.stringify(actual)}`);
      failures += 1;
    }
  }
}

for (const id of goBlocks.keys()) {
  if (!PROFILES[id]) {
    console.error(`FAIL ${id}: present in ${GO} but not in src/profiles/index.js`);
    failures += 1;
  }
}

if (failures > 0) {
  console.error(`\n${failures} failure(s) across ${checked} fields`);
  process.exit(1);
}
console.log(`profiles agree: ${checked} fields across ${Object.keys(PROFILES).length} profiles`);
