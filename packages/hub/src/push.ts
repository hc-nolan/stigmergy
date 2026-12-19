// Web push: reaching a phone whose console is closed.
//
// VAPID (RFC 8292) signs each request with a key pair the hub owns, and the payload is encrypted to
// the device's own subscription keys (RFC 8291). The push service in the middle only carries
// ciphertext to an endpoint. What lives here is the key pair, the device list and which failures
// mean that device is gone.

import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { generateVAPIDKeys, sendNotification } from "web-push";
import type { Database } from "./db.ts";
import type { NotifyPayload } from "./notify.ts";
import { vapidPath } from "./paths.ts";

/** One browser's subscription: opaque to the hub, and only useful to its own push service. */
export interface PushDevice {
  endpoint: string;
  keys: { p256dh: string; auth: string };
  label?: string;
  addedAt: number;
}

export interface VapidKeys {
  publicKey: string;
  privateKey: string;
}

interface DeviceRow {
  endpoint: string;
  p256dh: string;
  auth: string;
  label: string | null;
  added_at: number;
}

function readJson(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return undefined;
  }
}

/** Write a private file whole: never half-written, never readable by another user. */
function writePrivate(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(value, null, "\t")}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
  renameSync(temporary, path);
}

function isVapidKeys(value: unknown): value is VapidKeys {
  const raw = value as Partial<VapidKeys> | undefined;
  return (
    typeof raw?.publicKey === "string" &&
    raw.publicKey.length > 0 &&
    typeof raw.privateKey === "string" &&
    raw.privateKey.length > 0
  );
}

/**
 * A subscription as the browser sent it, or undefined. Only an https endpoint with both keys gets
 * in: this string is later used as a URL.
 */
export function readSubscription(
  value: unknown,
): { endpoint: string; keys: { p256dh: string; auth: string } } | undefined {
  const raw = value as
    | { endpoint?: unknown; keys?: { p256dh?: unknown; auth?: unknown } }
    | undefined;
  const endpoint = typeof raw?.endpoint === "string" ? raw.endpoint.trim() : "";
  if (endpoint.length === 0 || endpoint.length > 800) return undefined;
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    return undefined;
  }
  if (url.protocol !== "https:") return undefined;
  const p256dh = typeof raw?.keys?.p256dh === "string" ? raw.keys.p256dh : "";
  const auth = typeof raw?.keys?.auth === "string" ? raw.keys.auth : "";
  if (p256dh.length === 0 || auth.length === 0) return undefined;
  return { endpoint, keys: { p256dh, auth } };
}

/** A device as the console lists it: no endpoint, which is a capability to send to it. */
export function describeDevice(device: PushDevice): { label: string; addedAt: number } {
  return { label: device.label ?? "", addedAt: device.addedAt };
}

export interface PushServiceOptions {
  db: Database;
  /** Overridden by tests; production uses the VAPID path beside the hub's data. */
  keysFile?: string;
  /** `mailto:` contact the push services require, or an https URL. */
  subject?: string;
  log?: (line: string) => void;
  now?: () => number;
  /** Injected by tests: the real one signs, encrypts and POSTs. */
  deliver?: (device: PushDevice, body: string, keys: VapidKeys, subject: string) => Promise<void>;
  generate?: () => VapidKeys;
}

export class PushService {
  readonly #options: PushServiceOptions;
  readonly #log: (line: string) => void;
  #keys: VapidKeys | undefined;

  constructor(options: PushServiceOptions) {
    this.#options = options;
    this.#log = options.log ?? (() => {});
  }

  /** The application server key a browser subscribes with. */
  get publicKey(): string {
    return this.#vapid().publicKey;
  }

  get subject(): string {
    return (
      this.#options.subject ?? process.env.STIGMERGY_VAPID_SUBJECT ?? "mailto:stigmergy@example.com"
    );
  }

  #vapid(): VapidKeys {
    if (this.#keys) return this.#keys;
    const path = this.#options.keysFile ?? vapidPath();
    const stored = readJson(path);
    if (isVapidKeys(stored)) {
      this.#keys = stored;
      return stored;
    }
    // First run, or a file somebody corrupted: a fresh pair is the only way forward. Every
    // subscription made with the old pair now fails with 403 and is dropped on the next send, and
    // the page replaces its subscription the next time the bell is switched on.
    const keys = this.#options.generate?.() ?? generateVAPIDKeys();
    try {
      writePrivate(path, keys);
      this.#log(`generated a web push key pair at ${path}`);
    } catch (error) {
      // Unwritable is survivable: the pair lives in memory for this process only.
      this.#log(
        `could not store the web push key pair (${error instanceof Error ? error.message : String(error)})`,
      );
    }
    this.#keys = keys;
    return keys;
  }

  devices(): PushDevice[] {
    const rows = this.#options.db
      .prepare(
        "select endpoint, p256dh, auth, label, added_at from push_device order by added_at asc, endpoint asc",
      )
      .all() as unknown as DeviceRow[];
    const devices: PushDevice[] = [];
    for (const row of rows) {
      const subscription = readSubscription({
        endpoint: row.endpoint,
        keys: { p256dh: row.p256dh, auth: row.auth },
      });
      if (subscription === undefined) continue;
      devices.push({
        ...subscription,
        ...(row.label === null || row.label.length === 0 ? {} : { label: row.label.slice(0, 60) }),
        addedAt: row.added_at,
      });
    }
    return devices;
  }

  /** Register this browser. Repeated subscriptions for one endpoint update in place. */
  add(subscription: unknown, label?: unknown): PushDevice | undefined {
    const parsed = readSubscription(subscription);
    if (parsed === undefined) return undefined;
    const name = typeof label === "string" ? label.trim().slice(0, 60) : "";
    const existing = this.#options.db
      .prepare("select label, added_at from push_device where endpoint = ?")
      .get(parsed.endpoint) as { label: string | null; added_at: number } | undefined;
    if (existing === undefined) {
      this.#options.db
        .prepare(
          "insert into push_device (endpoint, p256dh, auth, label, added_at) values (?, ?, ?, ?, ?)",
        )
        .run(
          parsed.endpoint,
          parsed.keys.p256dh,
          parsed.keys.auth,
          name.length > 0 ? name : null,
          this.#options.now?.() ?? Date.now(),
        );
    } else {
      // A re-subscribe refreshes the keys (they rotate) without losing the label.
      this.#options.db
        .prepare("update push_device set p256dh = ?, auth = ?, label = ? where endpoint = ?")
        .run(
          parsed.keys.p256dh,
          parsed.keys.auth,
          name.length > 0 ? name : existing.label,
          parsed.endpoint,
        );
    }
    return this.devices().find((device) => device.endpoint === parsed.endpoint);
  }

  remove(endpoint: unknown): boolean {
    const value = typeof endpoint === "string" ? endpoint : "";
    if (value.length === 0) return false;
    const result = this.#options.db
      .prepare("delete from push_device where endpoint = ?")
      .run(value);
    return Number(result.changes) > 0;
  }

  /**
   * Send one notification to every registered device. A push service answering 404 or 410 is
   * telling the hub this device is gone, so it is dropped; any other failure — including 403, which
   * can be a hub-side key or subject problem — is logged and the device kept. Devices are delivered
   * to together, so one dead endpoint cannot hold up the rest.
   */
  async send(payload: NotifyPayload): Promise<number> {
    const devices = this.devices();
    if (devices.length === 0) return 0;
    const keys = this.#vapid();
    const body = JSON.stringify(payload);
    const results = await Promise.all(
      devices.map(async (device) => {
        try {
          await (this.#options.deliver ?? deliver)(device, body, keys, this.subject);
          return true;
        } catch (error) {
          const status = (error as { statusCode?: number }).statusCode;
          if (status === 404 || status === 410) {
            this.#log(`dropping a push device the service refused (${status})`);
            this.remove(device.endpoint);
            return false;
          }
          this.#log(
            `push failed (${status ?? "no status"}): ${error instanceof Error ? error.message : String(error)}`,
          );
          return false;
        }
      }),
    );
    return results.filter(Boolean).length;
  }
}

const deliver: NonNullable<PushServiceOptions["deliver"]> = async (device, body, keys, subject) => {
  await sendNotification({ endpoint: device.endpoint, keys: device.keys }, body, {
    vapidDetails: { subject, publicKey: keys.publicKey, privateKey: keys.privateKey },
    TTL: 1800,
    timeout: 10_000,
  });
};
