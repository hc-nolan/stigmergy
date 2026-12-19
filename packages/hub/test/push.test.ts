import { mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  openDatabase,
  PushService,
  type PushServiceOptions,
  readSubscription,
  type VapidKeys,
} from "../src/index.ts";

const keys: VapidKeys = { publicKey: "public-key", privateKey: "private-key" };

function subscription(n = 1): { endpoint: string; keys: { p256dh: string; auth: string } } {
  return {
    endpoint: `https://push.example.com/endpoint/${n}`,
    keys: { p256dh: `p256dh-${n}`, auth: `auth-${n}` },
  };
}

function service(overrides: Partial<Omit<PushServiceOptions, "db" | "keysFile">> = {}): {
  dir: string;
  db: ReturnType<typeof openDatabase>;
  push: PushService;
  sent: { device: unknown; body: string; keys: VapidKeys; subject: string }[];
  logs: string[];
} {
  const dir = mkdtempSync(join(tmpdir(), "stigmergy-push-"));
  const db = openDatabase(":memory:");
  const sent: { device: unknown; body: string; keys: VapidKeys; subject: string }[] = [];
  const logs: string[] = [];
  const push = new PushService({
    db,
    keysFile: join(dir, "vapid.json"),
    subject: "mailto:test@example.com",
    log: (line) => logs.push(line),
    deliver: async (device, body, vapid, subject) => {
      sent.push({ device, body, keys: vapid, subject });
    },
    generate: () => keys,
    ...overrides,
  });
  return { dir, db, push, sent, logs };
}

describe("the VAPID key pair", () => {
  it("is generated once and kept private", () => {
    const { dir, push, logs } = service();
    expect(push.publicKey).toBe("public-key");
    const file = join(dir, "vapid.json");
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual(keys);
    expect(logs.join("\n")).toMatch(/generated a web push key pair/);

    const db = openDatabase(":memory:");
    const again = new PushService({
      db,
      keysFile: file,
      generate: () => ({ publicKey: "other", privateKey: "other" }),
    });
    expect(again.publicKey).toBe("public-key");
  });

  it("replaces a corrupt key file rather than failing", () => {
    const { dir } = service();
    writeFileSync(join(dir, "vapid.json"), "{ not json");
    const db = openDatabase(":memory:");
    const fresh = new PushService({
      db,
      keysFile: join(dir, "vapid.json"),
      generate: () => ({ publicKey: "new", privateKey: "new" }),
    });
    expect(fresh.publicKey).toBe("new");
  });
});

describe("the device list", () => {
  it("registers once per endpoint, keeps its label and survives a new service", () => {
    const { db, push } = service();
    expect(push.add(subscription(), "pixel")).toBeDefined();
    expect(push.devices().length).toBe(1);
    push.add({ ...subscription(), keys: { p256dh: "rotated", auth: "rotated" } });
    expect(push.devices().length).toBe(1);
    expect(push.devices()[0]).toMatchObject({
      keys: { p256dh: "rotated", auth: "rotated" },
      label: "pixel",
    });
    push.add(subscription(2), "desk");
    expect(push.devices().length).toBe(2);
    expect(push.remove(subscription(2).endpoint)).toBe(true);
    expect(push.devices().length).toBe(1);
    expect(push.remove("https://push.example.com/nope")).toBe(false);

    const restarted = new PushService({ db, keysFile: "/unused", generate: () => keys });
    expect(restarted.devices().map((device) => device.endpoint)).toEqual([subscription().endpoint]);
  });

  it("accepts only an https endpoint with both keys", () => {
    const { push } = service();
    expect(
      push.add({ endpoint: "http://push.example.com/x", keys: { p256dh: "a", auth: "b" } }),
    ).toBeUndefined();
    expect(
      push.add({ endpoint: "https://push.example.com/x", keys: { p256dh: "a" } }),
    ).toBeUndefined();
    expect(push.add({ endpoint: "not a url", keys: { p256dh: "a", auth: "b" } })).toBeUndefined();
    expect(push.add(null)).toBeUndefined();
    expect(
      push.add({
        endpoint: `https://push.example.com/${"x".repeat(900)}`,
        keys: { p256dh: "a", auth: "b" },
      }),
    ).toBeUndefined();
    expect(
      readSubscription({ endpoint: "javascript:alert(1)", keys: { p256dh: "a", auth: "b" } }),
    ).toBeUndefined();
    expect(push.devices().length).toBe(0);
  });

  it("reads a stored row that is not a valid subscription as no device", () => {
    const { db, push } = service();
    db.prepare(
      "insert into push_device (endpoint, p256dh, auth, label, added_at) values (?, ?, ?, ?, ?)",
    ).run("javascript:alert(1)", "a", "b", null, 1);
    expect(push.devices()).toEqual([]);
  });
});

describe("sending", () => {
  it("carries the payload and the hub's own keys", async () => {
    const { push, sent } = service();
    push.add(subscription(), "pixel");
    const payload = {
      id: "box:s1",
      title: "my-project",
      body: "waiting for you",
      tag: "session:box:s1",
    };
    expect(await push.send(payload)).toBe(1);
    expect(sent.length).toBe(1);
    expect(JSON.parse(sent[0]?.body ?? "")).toEqual(payload);
    expect(sent[0]?.keys.publicKey).toBe("public-key");
    expect(sent[0]?.subject).toBe("mailto:test@example.com");
  });

  it("drops a device the push service refused and keeps a transient failure", async () => {
    const gone = new Error("gone") as Error & { statusCode: number };
    gone.statusCode = 410;
    const flaky = new Error("boom") as Error & { statusCode: number };
    flaky.statusCode = 500;
    const { push, logs } = service({
      deliver: async (device) => {
        if (device.endpoint.endsWith("/1")) throw gone;
        throw flaky;
      },
    });
    push.add(subscription(1));
    push.add(subscription(2));
    expect(await push.send({ id: "s", title: "t", body: "b", tag: "session:s" })).toBe(0);
    expect(push.devices().map((device) => device.endpoint)).toEqual([subscription(2).endpoint]);
    expect(logs.join("\n")).toMatch(/dropping a push device/);
    expect(logs.join("\n")).toMatch(/push failed \(500\)/);
  });

  it("keeps a device refused with 403, which can be a hub-side key problem", async () => {
    const refused = new Error("forbidden") as Error & { statusCode: number };
    refused.statusCode = 403;
    const { push, logs } = service({
      deliver: async () => {
        throw refused;
      },
    });
    push.add(subscription(1));
    expect(await push.send({ id: "s", title: "t", body: "b", tag: "session:s" })).toBe(0);
    expect(push.devices().length).toBe(1);
    expect(logs.join("\n")).toMatch(/push failed \(403\)/);
  });

  it("sends nothing and generates no key with no devices", async () => {
    const { push } = service({
      generate: () => {
        throw new Error("no key should be needed");
      },
    });
    expect(await push.send({ id: "s", title: "t", body: "b", tag: "session:s" })).toBe(0);
  });
});
