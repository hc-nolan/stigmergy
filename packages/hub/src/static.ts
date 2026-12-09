// The built web package, served the way ADR 0008 and ADR 0014 fix it: a file when one is there,
// `200.html` for an app route the build did not prerender, and a 404 for a missing asset. The
// distinction matters — answering a mistyped script path with a page hides the typo behind a blank
// screen.
//
// This is the rule e2e runs against: `scripts/serve-e2e.mjs` hands `createHubServer` the built web
// package, so the server a browser meets in a test is the one it will meet in use.

import { createReadStream, statSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { extname, join, resolve, sep } from "node:path";

/** The page the build writes for the routes it did not prerender. */
export const FALLBACK = "200.html";

/** A file's type by extension. Anything unlisted is a download, never the fallback page. */
const TYPES: Record<string, string> = {
  ".css": "text/css; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".ico": "image/x-icon",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".txt": "text/plain; charset=utf-8",
  ".webmanifest": "application/manifest+json",
  ".woff2": "font/woff2",
};

/** Serve one GET or HEAD of `request` out of `root`, with the fallback. */
export function serveStatic(
  request: IncomingMessage,
  response: ServerResponse,
  root: string,
): void {
  const base = resolve(root);
  let target: string;
  try {
    target = resolve(join(base, decodeURIComponent(pathnameOf(request))));
  } catch {
    // A malformed escape is the client's mistake, and must not take the server down with it.
    respondText(response, 400, "bad request\n");
    return;
  }
  const inside = target === base || target.startsWith(base + sep);
  if (inside && isFile(target)) {
    sendFile(request, response, target);
    return;
  }
  // A path that resolves outside the build is not a route here, and a missing asset stays
  // missing: answering either with a page would hide a mistake.
  if (!inside || TYPES[extname(target)] !== undefined) {
    respondText(response, 404, "not found\n");
    return;
  }
  const fallback = join(base, FALLBACK);
  if (!isFile(fallback)) {
    respondText(response, 500, `no ${FALLBACK} in ${base}\n`);
    return;
  }
  sendFile(request, response, fallback);
}

/** The path of a request's URL, without the query. */
export function pathnameOf(request: IncomingMessage): string {
  return new URL(request.url ?? "/", "http://hub").pathname;
}

/** A short text answer, never cached: a stale page hides a broken build. */
export function respondText(response: ServerResponse, status: number, body: string): void {
  response.writeHead(status, {
    "content-type": "text/plain; charset=utf-8",
    "content-length": Buffer.byteLength(body),
    "cache-control": "no-store",
  });
  response.end(body);
}

function sendFile(request: IncomingMessage, response: ServerResponse, file: string): void {
  let size: number;
  try {
    size = statSync(file).size;
  } catch {
    // Gone since the lookup: it is not here, which is a 404 rather than the end of the process.
    respondText(response, 404, "not found\n");
    return;
  }
  response.writeHead(200, {
    "content-type": TYPES[extname(file)] ?? "application/octet-stream",
    "content-length": size,
    "cache-control": "no-store",
  });
  if (request.method === "HEAD") {
    response.end();
    return;
  }
  const stream = createReadStream(file);
  // A file that is gone between the stat and the open, or a client that leaves mid-transfer, must
  // not leave a half-sent response or a descriptor behind.
  stream.on("error", () => response.destroy());
  response.on("close", () => stream.destroy());
  stream.pipe(response);
}

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}
