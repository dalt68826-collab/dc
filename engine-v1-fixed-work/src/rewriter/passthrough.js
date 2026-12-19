// Passthrough rules.
//
// Anything that is not HTML, CSS or JS should never enter the rewriter. The
// rewriter is a text transform: it buffers, scans and rewrites, and for an
// image or a wasm module that is pure cost. Passing these straight through to
// the transport is both faster and more correct, because the bytes come back
// byte-for-byte and `Content-Length` stays truthful.
//
// The Cloudflare rule is the important one. Cloudflare's challenge platform
// and its JS Detections both live under /cdn-cgi/, and `cf_clearance` is minted
// by that code. Rewrite it and the challenge can never finish, because the
// script that sets the cookie is no longer the script Cloudflare shipped.

const BINARY_EXTENSIONS = new Set([
  "avif", "bmp", "gif", "ico", "jpeg", "jpg", "png", "svg", "webp",
  "woff", "woff2", "ttf", "otf", "eot",
  "mp3", "mp4", "m4a", "m4v", "oga", "ogg", "ogv", "opus", "wav", "webm",
  "wasm", "pdf", "zip", "gz", "br", "tar", "7z", "rar",
  "glb", "gltf", "bin", "dat", "srt", "vtt",
]);

const PASSTHROUGH_DESTINATIONS = new Set([
  "image", "font", "audio", "video", "track", "manifest",
]);

const BINARY_TYPES = [
  "image/", "font/", "audio/", "video/", "application/wasm",
  "application/pdf", "application/zip", "application/octet-stream",
  "application/vnd.apple.mpegurl", "application/x-mpegurl",
];

function extensionOf(pathname) {
  const last = pathname.slice(pathname.lastIndexOf("/") + 1);
  const dot = last.lastIndexOf(".");
  if (dot === -1) return "";
  return last.slice(dot + 1).toLowerCase();
}

/**
 * Should this request skip the rewriter entirely?
 * Returns a reason string when it should, otherwise null.
 */
export function requestPassthroughReason(request, url) {
  const path = url.pathname;

  // Cloudflare challenge platform, JS Detections, cdn-cgi trace and email
  // protection. Verbatim or the challenge never completes.
  if (path.startsWith("/cdn-cgi/")) return "cloudflare-platform";

  // Bots and crawlers expect the literal file.
  if (path === "/robots.txt" || path === "/sitemap.xml" || path === "/favicon.ico") {
    return "well-known";
  }

  // A ranged request must keep its 206 and its Content-Range; the rewriter
  // would turn it into a 200 with a full body.
  if (request.headers.has("range")) return "range";

  const destination = request.headers.get("sec-fetch-dest") ?? "";
  if (PASSTHROUGH_DESTINATIONS.has(destination)) return `dest:${destination}`;

  const extension = extensionOf(path);
  if (extension && BINARY_EXTENSIONS.has(extension)) return `ext:${extension}`;

  return null;
}

/**
 * Should this response body skip the rewriter? Used when the request did not
 * carry a destination hint but the response says what it is.
 */
export function responsePassthroughReason(response) {
  if (response.status === 206 || response.status === 304) return `status:${response.status}`;
  if (response.headers.has("content-range")) return "content-range";

  const type = (response.headers.get("content-type") ?? "").toLowerCase();
  if (!type) return null;
  if (type.startsWith("text/html")) return null;
  if (type.startsWith("text/css")) return null;
  if (type.includes("javascript") || type.includes("ecmascript")) return null;
  if (type.startsWith("text/plain") || type.startsWith("application/json")) return null;

  for (const prefix of BINARY_TYPES) {
    if (type.startsWith(prefix)) return `type:${prefix}`;
  }
  return null;
}

/** Is this reponse safe to hand back verbatim without a length mismatch? */
export function isBinaryType(contentType = "") {
  const type = contentType.toLowerCase();
  return BINARY_TYPES.some((prefix) => type.startsWith(prefix));
}
