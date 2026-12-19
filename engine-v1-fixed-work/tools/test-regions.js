// Region drift test: regions.json is the data file of record, regions.js the
// importable form. They must agree.

import { readFileSync } from "node:fs";
import { REGIONS } from "../src/endisjet/regions.js";

const json = JSON.parse(readFileSync("src/endisjet/regions.json", "utf8"));
const failures = [];

for (const [key, region] of Object.entries(json.regions)) {
  const js = REGIONS[key];
  if (!js) {
    failures.push(`${key}: in json, missing from regions.js`);
    continue;
  }
  for (const [field, expected] of Object.entries(region)) {
    if (js[field] !== expected) {
      failures.push(`${key}.${field}: json ${JSON.stringify(expected)} vs js ${JSON.stringify(js[field])}`);
    }
  }
}

for (const key of Object.keys(REGIONS)) {
  if (!json.regions[key]) failures.push(`${key}: in regions.js, missing from json`);
}

if (failures.length > 0) {
  console.error(failures.join("\n"));
  process.exit(1);
}
console.log(`regions agree: ${Object.keys(json.regions).length} presets`);
