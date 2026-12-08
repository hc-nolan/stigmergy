#!/usr/bin/env node
// Serve the built web package the way the hub will: static files, and 200.html for any app route the
// build didn't prerender (ADR 0008). This is the stub hub the M0 exit check boots; the real hub
// arrives in M1.
//
// No dependencies and no dev server, because e2e starts it in a container that has Node and the
// checkout and nothing else installed.

import { createReadStream, statSync } from "node:fs";
import { createServer } from "node:http";
import { extname, join, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";

/** Where `pnpm build:web` puts the site. */
export const BUILD_DIR = resolve(import.meta.dirname, "..", "packages", "web", "build");

/** The page the build writes for the routes it didn't prerender. */
export const FALLBACK = "200.html";

const TYPES = {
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

const text = (body) => ({
  "content-type": "text/plain; charset=utf-8",
  "content-length": body.length,
});

function sendFile(request, response, file) {
  let size;
  try {
    size = statSync(file).size;
  } catch {
    // Gone since the lookup: it is not here, which is a 404 rather than the end of the process.
    response.writeHead(404, text("not found\n"));
    response.end("not found\n");
    return;
  }
  response.writeHead(200, {
    "content-type": TYPES[extname(file)] ?? "application/octet-stream",
    "content-length": size,
    // Nothing here is cached: it is a stub, and a stale page hides a broken build.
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

function isFile(path) {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

/**
 * A static server over `root`, falling back to 200.html. `root` is a parameter so a test can point
 * it at a fixture instead of a real build.
 */
export function createStubHub({ root = BUILD_DIR } = {}) {
  const fallback = join(root, FALLBACK);
  return createServer((request, response) => {
    if (request.method !== "GET" && request.method !== "HEAD") {
      response.writeHead(405, { allow: "GET, HEAD", ...text("method not allowed\n") });
      response.end("method not allowed\n");
      return;
    }
    const pathname = new URL(request.url ?? "/", "http://stub").pathname;
    let target;
    try {
      target = resolve(join(root, decodeURIComponent(pathname)));
    } catch {
      // A malformed escape is the client's mistake, and must not take the server down with it.
      response.writeHead(400, text("bad request\n"));
      response.end("bad request\n");
      return;
    }
    const inside = target === root || target.startsWith(root + sep);
    if (inside && isFile(target)) {
      sendFile(request, response, target);
      return;
    }
    // A path that resolves outside the build is not a route here, and a missing asset stays
    // missing: answering either with a page would hide a mistake.
    if (!inside || TYPES[extname(target)] !== undefined) {
      response.writeHead(404, text("not found\n"));
      response.end("not found\n");
      return;
    }
    if (!isFile(fallback)) {
      response.writeHead(500, text(`no ${FALLBACK} in ${root}\n`));
      response.end(`no ${FALLBACK} in ${root}\n`);
      return;
    }
    sendFile(request, response, fallback);
  });
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const host = process.env.HOST ?? "127.0.0.1";
  const port = Number(process.env.PORT ?? 4173);
  if (!isFile(join(BUILD_DIR, FALLBACK))) {
    console.error(`✖ ${BUILD_DIR} holds no build. Run \`pnpm build:web\` first.`);
    process.exit(1);
  }
  createStubHub().listen(port, host, () => {
    console.log(`stub hub on http://${host}:${port}, serving ${BUILD_DIR}`);
  });
}
