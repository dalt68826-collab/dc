// Offset scanner for script and markup text.
//
// The server rewrote the document, so the only text left to fix is text that
// appears after load: eval sources, Function bodies, document.write arguments and
// dynamically created script contents.
//
// This is an offset walk, not a parse. It tracks enough state to know when a
// slash starts a regex rather than a division and when a quote opens a template
// with `${}`, and nothing else. That is the whole bet: no AST, so no stall.

const PREFIX = "/e/";

// afterValue says whether the previous meaningful token could end an expression.
// A slash after a value is division; after anything else it starts a regex.
const CLOSERS = new Set([")", "]", "}", "'", '"', "`"]);

export function scan(source) {
  const hits = [];
  let index = 0;
  let afterValue = false;
  let depth = 0;

  while (index < source.length) {
    const char = source[index];

    // comments
    if (char === "/" && source[index + 1] === "/") {
      const end = source.indexOf("\n", index);
      if (end === -1) break;
      index = end + 1;
      continue;
    }
    if (char === "/" && source[index + 1] === "*") {
      const end = source.indexOf("*/", index + 2);
      if (end === -1) break;
      index = end + 2;
      continue;
    }

    // regex literal: a slash where a value cannot end
    if (char === "/" && !afterValue) {
      index = skipRegex(source, index);
      afterValue = true;
      continue;
    }

    if (char === '"' || char === "'" || char === "`") {
      const end = skipString(source, index, char);
      const literal = source.slice(index + 1, end);
      if (looksAbsolute(literal)) {
        hits.push({ start: index + 1, end, literal });
      }
      index = end + 1;
      afterValue = true;
      continue;
    }

    if (char === "{" && depth >= 0) {
      depth++;
      index++;
      afterValue = false;
      continue;
    }
    if (char === "}") {
      depth = Math.max(0, depth - 1);
      index++;
      afterValue = true;
      continue;
    }

    if (char === " " || char === "\t" || char === "\n" || char === "\r") {
      index++;
      continue;
    }

    afterValue = CLOSERS.has(char) || /[A-Za-z0-9_$]/.test(char);
    index++;
  }

  return hits;
}

function skipString(source, start, quote) {
  let index = start + 1;
  while (index < source.length) {
    const char = source[index];
    if (char === "\\") {
      index += 2;
      continue;
    }
    if (char === quote) return index;
    // A template can hold an expression; walk it rather than giving up on the
    // whole template.
    if (quote === "`" && char === "$" && source[index + 1] === "{") {
      index = skipBraces(source, index + 2);
      continue;
    }
    if (quote !== "`" && char === "\n") return index;
    index++;
  }
  return source.length;
}

function skipBraces(source, start) {
  let depth = 1;
  let index = start;
  while (index < source.length && depth > 0) {
    const char = source[index];
    if (char === "\\") { index += 2; continue; }
    if (char === '"' || char === "'" || char === "`") { index = skipString(source, index, char) + 1; continue; }
    if (char === "{") depth++;
    if (char === "}") depth--;
    index++;
  }
  return index;
}

function skipRegex(source, start) {
  let index = start + 1;
  let inClass = false;
  while (index < source.length) {
    const char = source[index];
    if (char === "\\") { index += 2; continue; }
    if (char === "[") inClass = true;
    if (char === "]") inClass = false;
    if (char === "/" && !inClass) { index++; break; }
    if (char === "\n") break;
    index++;
  }
  // flags
  while (index < source.length && /[a-z]/i.test(source[index])) index++;
  return index;
}

function looksAbsolute(literal) {
  if (!literal) return false;
  if (literal.startsWith(PREFIX)) return false;
  if (literal.startsWith("http://") || literal.startsWith("https://")) return true;
  if (literal.startsWith("//")) return true;
  // A root-relative path only, never a bare word or a single slash.
  return literal.length > 1 && literal[0] === "/" && /[A-Za-z0-9_\-.]/.test(literal[1]);
}

// rewrite replaces every candidate URL with its proxy path.
export function rewrite(source, base) {
  const hits = scan(source);
  if (hits.length === 0) return source;

  let out = "";
  let cursor = 0;
  for (const hit of hits) {
    const encoded = encode(hit.literal, base);
    if (!encoded) continue;
    out += source.slice(cursor, hit.start) + encoded;
    cursor = hit.end;
  }
  return out + source.slice(cursor);
}

export function encode(raw, base) {
  if (!raw || raw.startsWith(PREFIX)) return "";
  if (raw.startsWith("//")) return PREFIX + "https/" + raw.slice(2);
  if (raw.startsWith("http://") || raw.startsWith("https://")) {
    const parsed = new URL(raw);
    return PREFIX + parsed.protocol.slice(0, -1) + "/" + parsed.host + parsed.pathname + parsed.search + parsed.hash;
  }
  // root-relative: hang it off the frame's current route
  const route = String(base || "").replace(/^https?:\/\//, "");
  if (!route) return "";
  return PREFIX + route + raw;
}
