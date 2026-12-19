import { join } from "node:path";
import type { HubFrame } from "@stigmergy-dev/protocol";
import { FakeHost, FakeOidc, HostdClient, useIsolation } from "@stigmergy-dev/testing";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import {
  createHubServer,
  type Database,
  EventLog,
  HarnessRegistry,
  type HubServer,
  Oidc,
  type OidcSettings,
  openDatabase,
  safeNext,
} from "../src/index.ts";

// Signing in through an OIDC provider, end to end against a fake one: the hub's routes, the cookie
// they set, `/token` deciding who is local, and the cookie standing in for the token on the socket.

/** Where the browser reaches the hub. Only its origin matters: the test follows redirects itself. */
const PUBLIC_ORIGIN = "http://localhost:8443";
/** A request through a reverse proxy on the hub's machine: loopback peer, forwarded client. */
const PROXIED = { host: "hub.example.org", "x-forwarded-for": "192.0.2.7" };

interface Fixture {
  provider: FakeOidc;
  host: FakeHost;
  client: HostdClient;
  db: Database;
  hub: HubServer;
  settings: OidcSettings;
}

let fixture: Fixture | undefined;
const sockets: WebSocket[] = [];

afterEach(async () => {
  for (const socket of sockets.splice(0)) socket.terminate();
  await fixture?.hub.close();
  fixture?.client.close();
  await fixture?.host.close();
  fixture?.db.close();
  await fixture?.provider.close();
  fixture = undefined;
});

async function open(allowed: string[] = ["operator"]): Promise<Fixture> {
  const iso = useIsolation();
  const provider = await FakeOidc.start({ clientId: "hub", clientSecret: "s3cret" });
  const host = FakeHost.forIsolation(iso);
  const client = await HostdClient.open(host.connect());
  const db = openDatabase(join(iso.dir, "hub.db"));
  const settings: OidcSettings = {
    issuer: provider.issuer,
    clientId: "hub",
    clientSecret: "s3cret",
    allowedSubjects: allowed,
    publicOrigin: PUBLIC_ORIGIN,
  };
  const hub = await createHubServer({
    db,
    log: new EventLog(db),
    host: client,
    registry: new HarnessRegistry(),
    hostName: "box",
    oidc: settings,
  });
  fixture = { provider, host, client, db, hub, settings };
  return fixture;
}

/** The `name=value` parts of a response's cookies, as a browser would send them back. */
function cookiesOf(response: Response): Map<string, string> {
  const jar = new Map<string, string>();
  for (const line of response.headers.getSetCookie()) {
    const [pair] = line.split(";");
    const index = pair?.indexOf("=") ?? -1;
    if (pair !== undefined && index > 0) jar.set(pair.slice(0, index), pair.slice(index + 1));
  }
  return jar;
}

function cookieHeader(jar: Map<string, string>): string {
  return [...jar].map(([name, value]) => `${name}=${value}`).join("; ");
}

/** A redirect's target on the hub: the public origin swapped for where the test reaches it. */
function onHub(hub: HubServer, location: string): string {
  const url = new URL(location, PUBLIC_ORIGIN);
  return `${hub.url}${url.pathname}${url.search}`;
}

/**
 * Sign in the way a browser does, through a proxy: start at the hub, go to the provider, come back
 * with the code. Returns the callback's response and the cookies the browser holds after it.
 */
async function signIn(opened: Fixture, next = "/sessions/x?tab=1") {
  const login = await fetch(`${opened.hub.url}/auth/login?next=${encodeURIComponent(next)}`, {
    headers: PROXIED,
    redirect: "manual",
  });
  expect(login.status).toBe(302);
  const jar = cookiesOf(login);
  const authorize = await fetch(login.headers.get("location") ?? "", { redirect: "manual" });
  expect(authorize.status).toBe(302);
  const callback = await fetch(onHub(opened.hub, authorize.headers.get("location") ?? ""), {
    headers: { ...PROXIED, cookie: cookieHeader(jar) },
    redirect: "manual",
  });
  for (const [name, value] of cookiesOf(callback)) jar.set(name, value);
  return { callback, jar };
}

/** Open the socket as a page would, say hello, and collect what comes back until it settles. */
async function hello(
  hub: HubServer,
  headers: Record<string, string>,
  token: string,
): Promise<HubFrame[]> {
  const socket = new WebSocket(`${hub.wsUrl}`, { headers });
  sockets.push(socket);
  const frames: HubFrame[] = [];
  socket.on("message", (data) => frames.push(JSON.parse(String(data)) as HubFrame));
  await new Promise<void>((resolve, reject) => {
    socket.once("open", () => resolve());
    socket.once("error", reject);
  });
  socket.send(JSON.stringify({ type: "hello", token }));
  await new Promise<void>((resolve) => {
    const check = (): void => {
      if (frames.some((frame) => frame.type === "harnesses" || frame.type === "error")) resolve();
      else setTimeout(check, 10);
    };
    check();
  });
  return frames;
}

describe("signing in through an OIDC provider", () => {
  it("signs an allowed subject in, and the cookie opens the socket in place of the token", async () => {
    const opened = await open();
    const { callback, jar } = await signIn(opened);

    // Back to the page the browser started on, with a session cookie and the sign-in state cleared.
    expect(callback.status).toBe(302);
    expect(callback.headers.get("location")).toBe("/sessions/x?tab=1");
    const session = callback.headers.getSetCookie().find((c) => c.startsWith("stigmergy_session="));
    expect(session).toContain("HttpOnly");
    expect(session).toContain("SameSite=Lax");
    // The provider was asked with the verifier that answers the challenge, and the hub's own
    // callback as the redirect.
    expect(opened.provider.tokenRequests[0]?.get("redirect_uri")).toBe(
      `${PUBLIC_ORIGIN}/auth/callback`,
    );

    // Through the proxy, `/token` says the cookie is enough, and never hands out the token.
    const signedIn = await fetch(`${opened.hub.url}/token`, {
      headers: { ...PROXIED, cookie: cookieHeader(jar) },
    });
    expect(signedIn.status).toBe(204);
    expect(await signedIn.text()).toBe("");

    const frames = await hello(
      opened.hub,
      { ...PROXIED, origin: PUBLIC_ORIGIN, cookie: cookieHeader(jar) },
      "",
    );
    expect(frames.some((frame) => frame.type === "harnesses")).toBe(true);
    expect(frames.some((frame) => frame.type === "error")).toBe(false);
  });

  it("lets a signed-in browser use the push routes, with mutations only from its own origin", async () => {
    const opened = await open();
    const { jar } = await signIn(opened);
    const cookie = cookieHeader(jar);

    const unauthorised = await fetch(`${opened.hub.url}/api/push`, { headers: PROXIED });
    expect(unauthorised.status).toBe(401);

    const info = await fetch(`${opened.hub.url}/api/push`, {
      headers: { ...PROXIED, cookie },
    });
    expect(info.status).toBe(200);
    expect(((await info.json()) as { enabled: boolean }).enabled).toBe(true);

    const subscription = {
      subscription: {
        endpoint: "https://push.example.com/phone",
        keys: { p256dh: "p256dh", auth: "auth" },
      },
      label: "phone",
    };
    const outside = await fetch(`${opened.hub.url}/api/push/subscribe`, {
      method: "POST",
      headers: {
        ...PROXIED,
        cookie,
        "content-type": "application/json",
        origin: "https://elsewhere.example",
      },
      body: JSON.stringify(subscription),
    });
    expect(outside.status).toBe(401);

    const allowed = await fetch(`${opened.hub.url}/api/push/subscribe`, {
      method: "POST",
      headers: {
        ...PROXIED,
        cookie,
        "content-type": "application/json",
        origin: PUBLIC_ORIGIN,
      },
      body: JSON.stringify(subscription),
    });
    expect(allowed.status).toBe(200);
  });

  it("does not take the cookie on a socket another site opened", async () => {
    const opened = await open();
    const { jar } = await signIn(opened);
    const frames = await hello(
      opened.hub,
      { ...PROXIED, origin: "https://elsewhere.example", cookie: cookieHeader(jar) },
      "",
    );
    expect(frames.find((frame) => frame.type === "error")).toMatchObject({
      error: { code: "unauthorized" },
    });
  });

  it("gives the token to nobody once sign-in is on, and says where to sign in", async () => {
    const opened = await open();
    // Through a proxy that forwards, and a bare loopback request — which is also what a proxy that
    // rewrites `Host` and adds no headers looks like. Neither may get the token.
    for (const headers of [PROXIED, {}]) {
      const response = await fetch(`${opened.hub.url}/token`, { headers });
      expect(response.status).toBe(401);
      // On the public origin, so the state cookie lands where the provider sends the browser back.
      expect((await response.text()).trim()).toBe(`${PUBLIC_ORIGIN}/auth/login`);
    }
  });

  it("closes a signed-in socket at its next message once the sign-in ends", async () => {
    const opened = await open();
    const { jar } = await signIn(opened);
    const cookie = cookieHeader(jar);
    const socket = new WebSocket(opened.hub.wsUrl, {
      headers: { ...PROXIED, origin: PUBLIC_ORIGIN, cookie },
    });
    sockets.push(socket);
    const closed = new Promise<void>((resolve) => socket.once("close", () => resolve()));
    await new Promise<void>((resolve) => socket.once("open", () => resolve()));
    const out = await fetch(`${opened.hub.url}/auth/logout`, {
      method: "POST",
      headers: { ...PROXIED, cookie, origin: PUBLIC_ORIGIN },
    });
    expect(out.status).toBe(204);
    socket.send(JSON.stringify({ type: "hello", token: "" }));
    await closed;
  });

  it("survives a return path that would break the redirect header", async () => {
    const opened = await open();
    const { callback } = await signIn(opened, "/a\r\nx-injected: 1");
    expect(callback.status).toBe(302);
    expect(callback.headers.get("location")).toBe("/");
    expect(callback.headers.get("x-injected")).toBeNull();
    // The hub is still answering.
    expect((await fetch(`${opened.hub.url}/token`)).status).toBe(401);
  });

  it("refuses a subject that is not on the allowlist", async () => {
    const opened = await open(["someone-else"]);
    const { callback, jar } = await signIn(opened);
    expect(callback.status).toBe(403);
    expect(await callback.text()).toContain("not allowed");
    expect(jar.has("stigmergy_session")).toBe(false);
  });

  it("refuses a callback this browser did not start", async () => {
    const opened = await open();
    const login = await fetch(`${opened.hub.url}/auth/login`, { redirect: "manual" });
    const authorize = await fetch(login.headers.get("location") ?? "", { redirect: "manual" });
    // No login cookie: the code arrived in a browser that never left for the provider.
    const callback = await fetch(onHub(opened.hub, authorize.headers.get("location") ?? ""), {
      redirect: "manual",
    });
    expect(callback.status).toBe(400);
    expect(opened.provider.tokenRequests).toEqual([]);
  });

  it("refuses an ID token that does not answer this sign-in", async () => {
    const opened = await open();
    opened.provider.override = { nonce: "a-different-one" };
    const { callback } = await signIn(opened);
    expect(callback.status).toBe(502);
    expect(await callback.text()).toContain("does not answer this sign-in");

    opened.provider.override = { aud: "another-client" };
    expect((await signIn(opened)).callback.status).toBe(502);
  });

  it("keeps a sign-in across a restart, ends it at its expiry, and signs out", async () => {
    const opened = await open();
    const { jar } = await signIn(opened);
    const cookie = cookieHeader(jar);

    // A second hub over the same database: the session is in SQLite, not in the first one's memory.
    expect(new Oidc(opened.db, opened.settings).subjectOf(cookie)).toBe("operator");
    const later = Date.now() + 31 * 24 * 60 * 60 * 1000;
    expect(new Oidc(opened.db, opened.settings, () => later).subjectOf(cookie)).toBeUndefined();
    // Taken off the allowlist, the subject is out at once.
    expect(
      new Oidc(opened.db, { ...opened.settings, allowedSubjects: ["other"] }).subjectOf(cookie),
    ).toBeUndefined();

    // Signing out is for the hub's own page only.
    const forged = await fetch(`${opened.hub.url}/auth/logout`, {
      method: "POST",
      headers: { ...PROXIED, cookie, origin: "https://elsewhere.example" },
    });
    expect(forged.status).toBe(403);
    const out = await fetch(`${opened.hub.url}/auth/logout`, {
      method: "POST",
      headers: { ...PROXIED, cookie, origin: PUBLIC_ORIGIN },
    });
    expect(out.status).toBe(204);
    expect(new Oidc(opened.db, opened.settings).subjectOf(cookie)).toBeUndefined();
    expect(
      (await fetch(`${opened.hub.url}/token`, { headers: { ...PROXIED, cookie } })).status,
    ).toBe(401);
  });

  it("refuses settings that would leave the hub open or the cookie in the clear", () => {
    const db = openDatabase(":memory:");
    const settings: OidcSettings = {
      issuer: "https://id.example.org",
      clientId: "hub",
      clientSecret: "s3cret",
      allowedSubjects: ["operator"],
      publicOrigin: "https://hub.example.org",
    };
    expect(() => new Oidc(db, settings)).not.toThrow();
    expect(() => new Oidc(db, { ...settings, allowedSubjects: [] })).toThrow(/allowed subject/);
    expect(() => new Oidc(db, { ...settings, publicOrigin: "http://hub.example.org" })).toThrow(
      /https/,
    );
    expect(
      () => new Oidc(db, { ...settings, publicOrigin: "https://hub.example.org/app" }),
    ).toThrow(/origin only/);
    db.close();
  });

  it("returns only to a path on this hub", () => {
    expect(safeNext("/sessions/a?b=1")).toBe("/sessions/a?b=1");
    expect(safeNext(null)).toBe("/");
    expect(safeNext("https://evil.example/")).toBe("/");
    expect(safeNext("//evil.example/")).toBe("/");
    expect(safeNext("/\\evil.example/")).toBe("/");
    // A browser drops the tab and newline and would read what is left as `//evil.example/`.
    expect(safeNext("/\t/evil.example/")).toBe("/");
    expect(safeNext("/\n/evil.example/")).toBe("/");
    expect(safeNext("/a\\b")).toBe("/");
    expect(safeNext("/sessions/a#row-3")).toBe("/sessions/a#row-3");
  });
});

describe("a hub without sign-in", () => {
  it("answers no sign-in routes and gives the token to loopback only", async () => {
    const iso = useIsolation();
    const host = FakeHost.forIsolation(iso);
    const client = await HostdClient.open(host.connect());
    const db = openDatabase(join(iso.dir, "hub.db"));
    const hub = await createHubServer({
      db,
      log: new EventLog(db),
      host: client,
      registry: new HarnessRegistry(),
      hostName: "box",
    });
    try {
      expect((await fetch(`${hub.url}/auth/login`, { redirect: "manual" })).status).toBe(404);
      // Unchanged from before sign-in existed: a loopback peer is local, forwarded or not.
      expect((await fetch(`${hub.url}/token`, { headers: PROXIED })).status).toBe(200);
    } finally {
      await hub.close();
      client.close();
      await host.close();
      db.close();
    }
  });
});
