import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createStubHub } from "./serve-stub.mjs";

// A build directory in miniature: one page, one asset, and the routes the build didn't make.
let root;
let server;
let base;

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), "stub-hub-"));
  writeFileSync(join(root, "200.html"), "<h1>Stigmergy</h1>\n");
  mkdirSync(join(root, "_app"));
  writeFileSync(join(root, "_app", "app.js"), "export {};\n");
  server = createStubHub({ root });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});

afterAll(() => {
  server.close();
  rmSync(root, { recursive: true, force: true });
});

describe("the stub hub", () => {
  it("serves a file the build made", async () => {
    const response = await fetch(`${base}/`);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("text/html; charset=utf-8");
    expect(await response.text()).toContain("Stigmergy");
  });

  it("serves an asset with its own type", async () => {
    const response = await fetch(`${base}/_app/app.js`);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("text/javascript; charset=utf-8");
  });

  it("answers an app route from the fallback", async () => {
    const response = await fetch(`${base}/sessions/whatever`);
    expect(response.status).toBe(200);
    expect(await response.text()).toContain("Stigmergy");
  });

  it("answers an app route whose last segment has a dot", async () => {
    // A hub route can carry a session id or a version: only a real asset extension makes it a file.
    const response = await fetch(`${base}/sessions/v1.2`);
    expect(response.status).toBe(200);
    expect(await response.text()).toContain("Stigmergy");
  });

  it("keeps a missing asset missing, rather than answering with a page", async () => {
    const response = await fetch(`${base}/_app/missing.js`);
    expect(response.status).toBe(404);
  });

  it("refuses a path outside the build", async () => {
    expect((await fetch(`${base}/..%2F..%2Fetc%2Fpasswd`)).status).toBe(404);
    expect((await fetch(`${base}/%2e%2e%2f%2e%2e%2fetc%2fpasswd`)).status).toBe(404);
  });

  it("answers a malformed escape with 400, rather than dying", async () => {
    expect((await fetch(`${base}/100%`)).status).toBe(400);
    // Still serving after it: the server did not go down with the request.
    expect((await fetch(`${base}/`)).status).toBe(200);
  });

  it("refuses anything but GET and HEAD", async () => {
    const response = await fetch(`${base}/`, { method: "POST" });
    expect(response.status).toBe(405);
    expect(response.headers.get("allow")).toBe("GET, HEAD");
  });

  it("answers HEAD without a body", async () => {
    const response = await fetch(`${base}/`, { method: "HEAD" });
    expect(response.status).toBe(200);
    expect(await response.text()).toBe("");
  });
});
