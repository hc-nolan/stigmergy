// The hub's server: one WebSocket per client, the log paged out, and commands taken (ADR 0010).
//
// A factory, not a program. The binary that dials or spawns hostd (ADR 0019) and the e2e launcher
// that runs a fake host both hand `createHubServer` a connection they already have, so nothing here
// knows how a host was reached.
//
// It is not a second transcript either. The drivers write the log, and a committed batch is
// forwarded to the followers of that session and then dropped; the only per-session state the
// server keeps is the set of connections following it. Everything a client is sent it can read
// again: a page comes from SQLite, and a `session` frame is rebuilt from the row.

import { randomBytes, timingSafeEqual } from "node:crypto";
import {
  createServer,
  type Server as HttpServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { basename } from "node:path";
import type { Duplex } from "node:stream";
import {
  type Capability,
  type ClientCommand,
  type ClientErrorCode,
  type CommandFrame,
  type EventsQuery,
  type Harness,
  type HarnessInfo,
  type HubFrame,
  type Inventory,
  isSessionId,
  type Probe,
  placeEvent,
  type RelayInfo,
  type RelaySpec,
  type SessionId,
  type SessionInfo,
  type SessionStatus,
  type SpawnContext,
  type SpawnRequest,
  type StoredEvent,
} from "@stigmergy-dev/protocol";
import { type RawData, WebSocket, WebSocketServer } from "ws";
import { adoptSessions, startDriver } from "./adopt.ts";
import type { Database } from "./db.ts";
import type { Driver, RelayReader } from "./driver.ts";
import { type EventLog, MAX_PAGE } from "./events.ts";
import { inputParts } from "./input.ts";
import type { HarnessRegistry } from "./registry.ts";
import {
  createSession,
  getSession,
  listSessions,
  MAX_LIST,
  type SessionRecord,
  setSessionStatus,
} from "./sessions.ts";
import { pathnameOf, respondText, serveStatic } from "./static.ts";

/** Where a client opens its one WebSocket. */
const WS_PATH = "/ws";

/** Where a local page reads the token it has to present. */
const TOKEN_PATH = "/token";

/**
 * What the server needs of a hostd connection: the raw log it reads, a command written to a
 * session's agent, a relay it can start, and the inventory it asks a host about. `HostdClient`
 * satisfies this, as it satisfies the driver's `RelayReader` — dialling or spawning a hostd is the
 * caller's job, so the server never learns that a transport exists.
 */
export type HostConnection = RelayReader & RelayWriter & HostSpawn;

/** The one write the server makes: a command's frame, or one part of one, for a session's agent. */
export interface RelayWriter {
  request(
    op: "relay.input",
    params: { sessionId: SessionId; frame: string; encoding?: "base64"; more?: true },
  ): { result: Promise<{ offset: number }> };
}

/** The two operations a spawn and its harness list need beyond the driver's read. */
export interface HostSpawn {
  request(
    op: "relay.spawn",
    params: { sessionId: SessionId } & RelaySpec,
  ): { result: Promise<RelayInfo> };
  request(
    op: "inventory",
    params: { harnesses?: Record<string, Probe>; tools?: Record<string, Probe> },
  ): { result: Promise<Inventory> };
}

export interface HubServerOptions {
  db: Database;
  log: EventLog;
  /** An already-connected hostd. */
  host: HostConnection;
  registry: HarnessRegistry;
  /** The machine name the hub mints session ids with (`<host>:<uuid>`). */
  hostName: string;
  /** What a client must present in its `hello`. Generated when absent. */
  token?: string;
  /** The built web package. Absent: no static files, which is what a test wants. */
  webRoot?: string;
  /** The address to listen on. Loopback by default: nothing else is defensible (SECURITY.md). */
  bind?: string;
  /** 0 picks a free port, which is what a test and a launched hub both want. */
  port?: number;
}

export interface HubServer {
  http: HttpServer;
  /** `http://host:port`, as bound. */
  url: string;
  /** Where a client opens its one WebSocket: `ws://host:port/ws`. */
  wsUrl: string;
  /** What a client must present in its `hello`, and what `GET /token` answers. */
  token: string;
  /**
   * The drivers adoption started, by session. A driver whose loop ended stays here with its
   * `failure` set: re-adopting it is a later slice, and this is where it reads why (ADR 0025).
   */
  readonly drivers: ReadonlyMap<SessionId, Driver>;
  /** Stop every driver and close the server. The hostd connection is the caller's to close. */
  close(): Promise<void>;
}

/** One client connection: what it follows, and nothing else. */
interface Connection {
  readonly socket: WebSocket;
  /** The sessions it follows, and the last `seq` it was sent for each. */
  readonly cursor: Map<SessionId, number>;
  /** The ids it has been answered for. An id is the client's own, unique per connection. */
  readonly answered: Set<number>;
  /** Set once its `hello` carried the token. */
  welcomed: boolean;
}

export async function createHubServer(options: HubServerOptions): Promise<HubServer> {
  const hub = new Hub(options);
  await hub.start();
  return hub;
}

class Hub implements HubServer {
  readonly http: HttpServer;
  readonly token: string;
  readonly #db: Database;
  readonly #log: EventLog;
  readonly #host: HostConnection;
  readonly #registry: HarnessRegistry;
  readonly #hostName: string;
  readonly #webRoot: string | undefined;
  readonly #bind: string;
  readonly #port: number;
  readonly #wss: WebSocketServer;
  readonly #connections = new Set<Connection>();
  /** Who follows what: the only per-session state here, and it holds no events. */
  readonly #followers = new Map<SessionId, Set<Connection>>();
  /**
   * The writes in flight per session. `relay.input` joins the parts of one frame in the order they
   * arrive, so two commands for one session must not interleave: each waits for the one before.
   */
  readonly #writes = new Map<SessionId, Promise<void>>();
  /** The drivers adoption started, for `close()` to stop. */
  #drivers: Map<SessionId, Driver> = new Map();
  /** What the host reported once at start, which spawn and the harness list read. */
  #inventory: Inventory | undefined;
  /** The installed harnesses the client may spawn, from that inventory. */
  #harnessList: HarnessInfo[] = [];
  #closing: Promise<void> | undefined;

  constructor(options: HubServerOptions) {
    this.#db = options.db;
    this.#log = options.log;
    this.#host = options.host;
    this.#registry = options.registry;
    this.#hostName = options.hostName;
    this.#webRoot = options.webRoot;
    this.#bind = options.bind ?? "127.0.0.1";
    this.#port = options.port ?? 0;
    this.token = options.token ?? randomBytes(32).toString("hex");
    this.http = createServer((request, response) => this.#serve(request, response));
    this.#wss = new WebSocketServer({ noServer: true });
    this.http.on("upgrade", (request, socket, head) => this.#upgrade(request, socket, head));
  }

  get url(): string {
    return `http://${this.#authority()}`;
  }

  get wsUrl(): string {
    return `ws://${this.#authority()}${WS_PATH}`;
  }

  get drivers(): ReadonlyMap<SessionId, Driver> {
    return this.#drivers;
  }

  /**
   * Listen, then adopt (ADR 0025): a hub that binds first has no window in which a client could
   * attach to a session that nothing is driving yet.
   */
  async start(): Promise<void> {
    // Inventory first: a client that connects the moment the hub listens must see the harnesses it
    // may spawn, not an empty list nothing later corrects.
    const inventory = await this.#host.request("inventory", {
      harnesses: Object.fromEntries(
        this.#registry.harnesses().map((harness) => [harness.name, harness.probe]),
      ),
    }).result;
    this.#inventory = inventory;
    this.#harnessList = this.#registry.harnesses().map((harness) => {
      const detected = harness.detect(inventory);
      return {
        name: harness.name,
        capabilities: harness.capabilities,
        installed: detected.installed,
        ...(detected.version === undefined ? {} : { version: detected.version }),
      } satisfies HarnessInfo;
    });

    // Listen, then adopt (ADR 0025): a hub that binds first has no window in which a client could
    // attach to a session that nothing is driving yet.
    await new Promise<void>((resolve, reject) => {
      const failed = (error: Error): void => reject(error);
      this.http.once("error", failed);
      this.http.listen(this.#port, this.#bind, () => {
        this.http.off("error", failed);
        resolve();
      });
    });
    this.#drivers = adoptSessions({
      db: this.#db,
      log: this.#log,
      relay: this.#host,
      registry: this.#registry,
      onCommit: (sessionId, events) => this.#onCommit(sessionId, events),
    });
  }

  close(): Promise<void> {
    this.#closing ??= this.#shut();
    return this.#closing;
  }

  async #shut(): Promise<void> {
    const listening = new Promise<void>((resolve) => this.http.close(() => resolve()));
    // Nothing in flight is a client we owe a response: the drivers are stopping and every socket
    // here is about to be terminated, so waiting for keep-alive to lapse is a hang, not patience.
    this.http.closeAllConnections();
    for (const connection of this.#connections) connection.socket.terminate();
    this.#connections.clear();
    this.#followers.clear();
    const drivers = [...this.#drivers.values()];
    this.#drivers.clear();
    await Promise.all(drivers.map((driver) => driver.stop()));
    await new Promise<void>((resolve) => this.#wss.close(() => resolve()));
    await listening;
  }

  /** `host:port` as bound, bracketing a v6 address so it can be a URL. */
  #authority(): string {
    const address = this.http.address();
    if (address === null || typeof address === "string") {
      throw new Error("the hub is not listening");
    }
    const host = address.family === "IPv6" ? `[${address.address}]` : address.address;
    return `${host}:${address.port}`;
  }

  // HTTP --------------------------------------------------------------------------------------

  #serve(request: IncomingMessage, response: ServerResponse): void {
    const pathname = pathnameOf(request);
    if (pathname === TOKEN_PATH) {
      this.#serveToken(request, response);
      return;
    }
    if (this.#webRoot === undefined) {
      respondText(response, 404, "this hub serves no web build\n");
      return;
    }
    if (request.method !== "GET" && request.method !== "HEAD") {
      respondText(response, 405, "method not allowed\n");
      return;
    }
    serveStatic(request, response, this.#webRoot);
  }

  /**
   * The token, for the page a browser just loaded. This is M1's whole authentication, and it is
   * only defensible because the hub binds loopback: a browser on this machine has no other way to
   * learn a secret the hub minted at start. OIDC — or an allowlist of devices trusted once — is
   * what replaces it, and this endpoint goes with it, because reading the token over the same
   * connection the app was served on is the part that cannot survive the hub being reachable.
   */
  #serveToken(request: IncomingMessage, response: ServerResponse): void {
    if (request.method !== "GET" && request.method !== "HEAD") {
      respondText(response, 405, "method not allowed\n");
      return;
    }
    // The endpoint exists only because the hub binds loopback; enforcing that the reader is local
    // is what keeps a hub deliberately bound elsewhere from handing a shell to whoever can reach it.
    if (!isLoopback(request.socket.remoteAddress)) {
      respondText(response, 403, "the token is for a loopback client only\n");
      return;
    }
    response.writeHead(200, {
      "content-type": "text/plain; charset=utf-8",
      "content-length": Buffer.byteLength(this.token),
      "cache-control": "no-store",
    });
    response.end(request.method === "HEAD" ? undefined : this.token);
  }

  #upgrade(request: IncomingMessage, socket: Duplex, head: Buffer): void {
    if (pathnameOf(request) !== WS_PATH) {
      socket.end("HTTP/1.1 404 Not Found\r\nconnection: close\r\n\r\n");
      return;
    }
    this.#wss.handleUpgrade(request, socket, head, (ws) => this.#accept(ws));
  }

  // The client ----------------------------------------------------------------------------------

  #accept(socket: WebSocket): void {
    const connection: Connection = {
      socket,
      cursor: new Map(),
      answered: new Set(),
      welcomed: false,
    };
    this.#connections.add(connection);
    socket.on("message", (data) => this.#receive(connection, data));
    // A drop takes its follows with it. The drivers are not this connection's: a driver whose loop
    // ends is the server's to re-adopt, and `driver.failure` is where it says why (ADR 0025).
    socket.on("close", () => this.#drop(connection));
    socket.on("error", () => this.#drop(connection));
  }

  #drop(connection: Connection): void {
    this.#connections.delete(connection);
    for (const sessionId of [...connection.cursor.keys()])
      this.#stopFollowing(connection, sessionId);
  }

  #receive(connection: Connection, data: RawData): void {
    let message: unknown;
    try {
      message = JSON.parse(textOf(data));
    } catch {
      // Nothing arrived that could carry an id, so there is nothing to answer: a reply would have
      // to invent the id it is answering.
      return;
    }
    if (!connection.welcomed) {
      this.#greet(connection, message);
      return;
    }
    void this.#answer(connection, message);
  }

  #greet(connection: Connection, message: unknown): void {
    const hello = fieldsOf(message);
    if (hello.type === "hello" && this.#authorised(hello.token)) {
      connection.welcomed = true;
      // The snapshot ADR 0010 promises per attach: one `session` frame per row, and live changes
      // after that. Bounded like every read on the hub's one connection.
      for (const session of listSessions(this.#db, MAX_LIST)) {
        this.#send(connection, this.#sessionFrame(session));
      }
      // Then what may be spawned here, so the client's picker has it without an extra request.
      this.#send(connection, { type: "harnesses", items: this.#harnessList });
      return;
    }
    // A `hello` is transport-level and carries no id of the client's, so a refusal answers `0` —
    // the connection closes at once, and no client id is ever left unanswered.
    const id = typeof hello.id === "number" ? hello.id : 0;
    this.#send(connection, errorFrame(id, "unauthorized", "the hello token is missing or wrong"));
    connection.socket.close();
  }

  /** A token compared in constant time. The length is checked first, which is fine: the minted
   * token is fixed-length, so its length is not a secret the compare leaks. */
  #authorised(token: unknown): boolean {
    if (typeof token !== "string") return false;
    const expected = Buffer.from(this.token, "utf8");
    const given = Buffer.from(token, "utf8");
    return given.length === expected.length && timingSafeEqual(given, expected);
  }

  /** One message, one reply: every path here answers `id` exactly once, or throws into the catch. */
  async #answer(connection: Connection, message: unknown): Promise<void> {
    const fields = fieldsOf(message);
    const id = typeof fields.id === "number" ? fields.id : undefined;
    if (id === undefined) return;
    if (connection.answered.has(id)) {
      this.#send(
        connection,
        errorFrame(id, "bad-request", `id ${id} was already answered on this connection`),
      );
      return;
    }
    connection.answered.add(id);
    try {
      await this.#route(connection, id, fields);
    } catch (error) {
      // A read that refuses a value throws TypeError, and that value came from the client; anything
      // else is the hub's own failure, reported as one rather than blamed on the request.
      const code: ClientErrorCode = error instanceof TypeError ? "bad-request" : "failed";
      this.#send(connection, errorFrame(id, code, describe(error)));
    }
  }

  async #route(connection: Connection, id: number, fields: Record<string, unknown>): Promise<void> {
    switch (fields.type) {
      case "command":
        return this.#command(connection, id, fields);
      case "events":
        return this.#events(connection, id, fields);
      case "follow":
        return this.#follow(connection, id, fields);
      case "spawn":
        return this.#spawn(connection, id, fields);
      case "unfollow": {
        const sessionId = fields.sessionId;
        if (!isSessionId(sessionId)) {
          this.#send(connection, errorFrame(id, "bad-request", "an unfollow names a sessionId"));
          return;
        }
        this.#stopFollowing(connection, sessionId);
        this.#send(connection, { type: "ok", id });
        return;
      }
      default:
        this.#send(
          connection,
          errorFrame(id, "bad-request", `unknown message ${JSON.stringify(fields.type)}`),
        );
    }
  }

  async #command(
    connection: Connection,
    id: number,
    fields: Record<string, unknown>,
  ): Promise<void> {
    const sessionId = fields.sessionId;
    if (!isSessionId(sessionId)) {
      this.#send(connection, errorFrame(id, "bad-request", "a command names a sessionId"));
      return;
    }
    const command = commandOf(fields.command);
    if (command === undefined) {
      this.#send(connection, errorFrame(id, "bad-request", "a command carries a command"));
      return;
    }
    const session = getSession(this.#db, sessionId);
    if (session === undefined) {
      this.#send(connection, errorFrame(id, "not-found", `no session ${sessionId}`));
      return;
    }
    const harness = this.#registry.get(session.harness);
    if (harness === undefined) {
      // Reported, not answerable: this build carries no harness by that name, so the command has
      // nowhere to go and the row is waiting on a hub that has it.
      this.#send(
        connection,
        errorFrame(
          id,
          "unsupported",
          `this hub has no harness named ${JSON.stringify(session.harness)}`,
        ),
      );
      return;
    }
    const needed = REQUIRED_CAPABILITY[command.type];
    if (needed !== undefined && !harness.capabilities.includes(needed)) {
      // Refused here rather than by the harness, so a control the client should not have offered
      // costs nothing and never reaches the agent.
      this.#send(
        connection,
        errorFrame(id, "unsupported", `${harness.name} has no ${needed} capability`),
      );
      return;
    }
    const frames = harness.command(command, this.#sessionInfo(session, harness));
    if (!Array.isArray(frames)) {
      this.#send(
        connection,
        errorFrame(id, "unsupported", `${harness.name} has no channel for ${command.type}`),
      );
      return;
    }
    await this.#write(sessionId, frames);
    // `ok` is the hub having taken the command, never the agent having carried it out: a refusal
    // the agent reports later arrives in the transcript as an event (ADR 0010).
    this.#send(connection, { type: "ok", id });
  }

  /**
   * Start a session on request (ADR 0026). The row is written first, so a relay that starts has a
   * row to report into, and a spawn that fails mid-way is left `error` rather than vanished.
   */
  async #spawn(connection: Connection, id: number, fields: Record<string, unknown>): Promise<void> {
    const harness =
      typeof fields.harness === "string" ? this.#registry.get(fields.harness) : undefined;
    if (harness === undefined) {
      this.#send(
        connection,
        errorFrame(
          id,
          "unsupported",
          `this hub has no harness named ${JSON.stringify(fields.harness)}`,
        ),
      );
      return;
    }
    const cwd = fields.cwd;
    if (typeof cwd !== "string" || cwd.length === 0) {
      this.#send(connection, errorFrame(id, "bad-request", "a spawn names the session's cwd"));
      return;
    }
    const badField = spawnFieldError(fields);
    if (badField !== undefined) {
      this.#send(connection, errorFrame(id, "bad-request", badField));
      return;
    }
    const inventory = this.#inventory;
    if (inventory === undefined) {
      this.#send(connection, errorFrame(id, "failed", "the hub has not read the host's inventory"));
      return;
    }
    if (!harness.detect(inventory).installed) {
      this.#send(
        connection,
        errorFrame(id, "unsupported", `${harness.name} is not installed on this host`),
      );
      return;
    }

    const session = createSession(this.#db, {
      host: this.#hostName,
      harness: harness.name,
      cwd,
    });

    const request: SpawnRequest = {
      sessionId: session.id,
      cwd,
      ...(fields.model === undefined ? {} : { model: fields.model as string }),
      ...(fields.mode === undefined ? {} : { mode: fields.mode as string }),
      ...(fields.resume === undefined ? {} : { resume: fields.resume as string }),
      ...(fields.fork === undefined ? {} : { fork: fields.fork as boolean }),
    };

    let spec: RelaySpec;
    try {
      // The harness decides what goes in the agent's context; the hub only supplies the host's
      // inventory and the memory block the harness fills in its own way.
      const context: SpawnContext = { inventory, memory: { text: "" } };
      spec = harness.spawn(request, {
        inventory,
        memory: harness.memoryPrompt(context),
      });
    } catch (error) {
      // A field the harness cannot yet map (resume, fork, mode) is refused honestly: the row stays,
      // marked `error`, and the refusal is `unsupported`, not a crash.
      setSessionStatus(this.#db, session.id, "error");
      this.#broadcastSessionToAll(session.id);
      this.#send(connection, errorFrame(id, "unsupported", describe(error)));
      return;
    }

    try {
      await this.#host.request("relay.spawn", { sessionId: session.id, ...spec }).result;
      const driver = startDriver({
        db: this.#db,
        log: this.#log,
        relay: this.#host,
        registry: this.#registry,
        session,
        onCommit: (sessionId, events) => this.#onCommit(sessionId, events),
      });
      this.#drivers.set(session.id, driver);
      // The session is new to every client, not just the one that asked: broadcast the row whole.
      this.#broadcastSessionToAll(session.id);
      this.#send(connection, { type: "spawned", id, sessionId: session.id });
    } catch (error) {
      setSessionStatus(this.#db, session.id, "error");
      this.#broadcastSessionToAll(session.id);
      this.#send(connection, errorFrame(id, "failed", describe(error)));
    }
  }

  #events(connection: Connection, id: number, fields: Record<string, unknown>): void {
    const query = eventsQueryOf(fields.query);
    if (query === undefined) {
      this.#send(connection, errorFrame(id, "bad-request", "an events query names a sessionId"));
      return;
    }
    if (getSession(this.#db, query.sessionId) === undefined) {
      this.#send(connection, errorFrame(id, "not-found", `no session ${query.sessionId}`));
      return;
    }
    this.#send(connection, { type: "page", id, page: this.#log.page(query) });
  }

  /**
   * Catch up from the log, then follow it live. The catch-up is synchronous on purpose: no `await`
   * sits between the last page and the registration, so nothing can commit in between and a client
   * sees each `seq` once. A page and a follow may still overlap — a client applies an event only if
   * it is newer than what it has (ADR 0010, `placeEvent`).
   */
  #follow(connection: Connection, id: number, fields: Record<string, unknown>): void {
    const sessionId = fields.sessionId;
    if (!isSessionId(sessionId)) {
      this.#send(connection, errorFrame(id, "bad-request", "a follow names a sessionId"));
      return;
    }
    const after = fields.after;
    if (typeof after !== "number" || !Number.isSafeInteger(after) || after < 0) {
      this.#send(
        connection,
        errorFrame(id, "bad-request", "a follow says which `seq` to start after"),
      );
      return;
    }
    const session = getSession(this.#db, sessionId);
    if (session === undefined) {
      this.#send(connection, errorFrame(id, "not-found", `no session ${sessionId}`));
      return;
    }
    let cursor = after;
    for (;;) {
      const page = this.#log.page({ sessionId, after: cursor, limit: MAX_PAGE });
      for (const event of page.events) {
        if (placeEvent(cursor, event.seq) === "skip") continue;
        this.#send(connection, { type: "event", sessionId, event });
        cursor = event.seq;
      }
      if (!page.newer) break;
    }
    const followers = this.#followers.get(sessionId) ?? new Set<Connection>();
    followers.add(connection);
    this.#followers.set(sessionId, followers);
    // Following again replaces the earlier follow: the cursor is what this client now has, not what
    // an earlier `follow` left behind.
    connection.cursor.set(sessionId, cursor);
    this.#send(connection, this.#sessionFrame(session));
    // The queue is M2: the frame exists because the protocol promises it, and an empty one is the
    // only honest thing to send until there is a queue to send.
    this.#send(connection, { type: "queue", sessionId, items: [] });
    this.#send(connection, { type: "ok", id });
  }

  #stopFollowing(connection: Connection, sessionId: SessionId): void {
    connection.cursor.delete(sessionId);
    const followers = this.#followers.get(sessionId);
    if (followers === undefined) return;
    followers.delete(connection);
    if (followers.size === 0) this.#followers.delete(sessionId);
  }

  // The driver's side ---------------------------------------------------------------------------

  /**
   * A driver's committed batch (ADR 0025), forwarded to the sessions' followers and then dropped:
   * the log is where it lives, and nothing here keeps a second copy of it.
   */
  #onCommit(sessionId: SessionId, events: StoredEvent[]): void {
    const followers = this.#followers.get(sessionId);
    if (followers !== undefined) {
      for (const connection of [...followers]) this.#deliver(connection, sessionId, events);
    }
    let ended: SessionStatus | undefined;
    for (const event of events) if (event.type === "status") ended = event.status;
    if (ended === undefined) return;
    // The row is live state the client is sent whole, so a status change is written down and
    // broadcast rather than appended as an event (docs/architecture.md § Data model).
    const session = getSession(this.#db, sessionId);
    if (session === undefined) return;
    setSessionStatus(this.#db, sessionId, ended);
    this.#broadcastSession(sessionId);
  }

  /** One committed batch to one follower: every event it does not have, in `seq` order. */
  #deliver(connection: Connection, sessionId: SessionId, events: StoredEvent[]): void {
    const last = connection.cursor.get(sessionId);
    if (last === undefined) return;
    let cursor = last;
    for (const event of events) {
      if (placeEvent(cursor, event.seq) === "skip") continue;
      this.#send(connection, { type: "event", sessionId, event });
      cursor = event.seq;
    }
    connection.cursor.set(sessionId, cursor);
  }

  #broadcastSession(sessionId: SessionId): void {
    const session = getSession(this.#db, sessionId);
    if (session === undefined) return;
    const frame = this.#sessionFrame(session);
    for (const connection of this.#followers.get(sessionId) ?? []) this.#send(connection, frame);
  }

  /** A spawn's row — live or errored — is new to every client, not just its followers. */
  #broadcastSessionToAll(sessionId: SessionId): void {
    const session = getSession(this.#db, sessionId);
    if (session === undefined) return;
    const frame = this.#sessionFrame(session);
    for (const client of this.#connections) this.#send(client, frame);
  }

  /**
   * One command's frames, written in order. Everything the hub knows about a session's harness it
   * knows from `capabilities` and `command`; the frames themselves are the harness's own and are
   * serialized here, never read.
   */
  async #write(sessionId: SessionId, frames: readonly CommandFrame[]): Promise<void> {
    const previous = this.#writes.get(sessionId) ?? Promise.resolve();
    const mine = previous.then(async () => {
      for (const frame of frames) {
        for (const part of inputParts(JSON.stringify(frame.frame))) {
          await this.#host.request("relay.input", {
            sessionId,
            frame: part.data,
            ...(part.encoding === undefined ? {} : { encoding: part.encoding }),
            ...(part.more === true ? { more: true as const } : {}),
          }).result;
        }
      }
    });
    // One command's failure belongs to that command's reply: the next one still starts.
    const settled = mine.catch(() => {});
    this.#writes.set(sessionId, settled);
    try {
      await mine;
    } finally {
      if (this.#writes.get(sessionId) === settled) this.#writes.delete(sessionId);
    }
  }

  // The `session` frame ------------------------------------------------------------------------

  #sessionFrame(session: SessionRecord): HubFrame {
    return {
      type: "session",
      session: this.#sessionInfo(session, this.#registry.get(session.harness)),
    };
  }

  /**
   * A session as the client sees it, from the row and the harness this hub carries. The title is
   * the directory's name until there is a name to show: a session's own name, activity, model and
   * mode are M2's, and an invented one would be worse than an honest default.
   */
  #sessionInfo(session: SessionRecord, harness: Harness | undefined): SessionInfo {
    return {
      id: session.id,
      host: session.host,
      harness: session.harness,
      capabilities: harness === undefined ? [] : [...harness.capabilities],
      cwd: session.cwd,
      title: basename(session.cwd),
      createdAt: session.createdAt,
      status: session.status,
      busy: session.status === "running",
    };
  }

  #send(connection: Connection, frame: HubFrame): void {
    if (connection.socket.readyState !== WebSocket.OPEN) return;
    connection.socket.send(JSON.stringify(frame), (error) => {
      // A send that fails has no client left to tell: the socket is gone, and its close is the drop.
      if (error) connection.socket.terminate();
    });
  }
}

/**
 * What a command needs from a session's harness before the harness sees it. `undefined` is a
 * command no capability gates: prompt, steer and follow-up are ungated because a session with no
 * way to take one is not a chat, and a terminal's `input`, `key` and `resize` gate on nothing —
 * a harness that cannot take them refuses them itself, which is honest, where guessing from its
 * name would be the client branching on a harness. `visibility` is the same: it is about the
 * connection, no harness has a channel for it yet, and a refusal is better than an `ok` claiming
 * the hub did something with it.
 *
 * Written over the whole union so a new command type fails to compile until it is placed here.
 */
const REQUIRED_CAPABILITY: Record<ClientCommand["type"], Capability | undefined> = {
  prompt: undefined,
  steer: undefined,
  followUp: undefined,
  queueEdit: "followUp",
  queueRemove: "followUp",
  queueSteer: "followUp",
  abort: "abort",
  permission: "permissions",
  answer: "questions",
  mode: "permissionModes",
  input: undefined,
  key: undefined,
  resize: undefined,
  visibility: undefined,
};

/** The command a `command` message carries, or `undefined` when it is not one this build knows. */
function commandOf(value: unknown): ClientCommand | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const type = fieldsOf(value).type;
  if (typeof type !== "string" || !Object.hasOwn(REQUIRED_CAPABILITY, type)) return undefined;
  return value as ClientCommand;
}

/**
 * A spawn's optional fields, checked before the harness sees them: a value of the wrong shape is
 * the client's mistake, not something to hand the harness to interpret.
 */
function spawnFieldError(fields: Record<string, unknown>): string | undefined {
  if (fields.model !== undefined && typeof fields.model !== "string") {
    return "a spawn's model is a string";
  }
  if (fields.mode !== undefined && typeof fields.mode !== "string") {
    return "a spawn's mode is a string";
  }
  if (fields.resume !== undefined && typeof fields.resume !== "string") {
    return "a spawn's resume is a string";
  }
  if (fields.fork !== undefined && typeof fields.fork !== "boolean") {
    return "a spawn's fork is a boolean";
  }
  return undefined;
}

/**
 * The page a client asked for, from the fields it may carry. The three cursors are exclusive —
 * a page reads one direction — and a number that is out of range is left to `log.page` to refuse.
 */
function eventsQueryOf(value: unknown): EventsQuery | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const query = fieldsOf(value);
  const sessionId = query.sessionId;
  if (!isSessionId(sessionId)) return undefined;
  const limit = numberField(query.limit);
  const after = numberField(query.after);
  const before = numberField(query.before);
  if (limit === null || after === null || before === null) return undefined;
  if (after !== undefined && !isCursor(after)) return undefined;
  if (before !== undefined && !isCursor(before)) return undefined;
  if (after !== undefined && before !== undefined) return undefined;
  const base = { sessionId, ...(limit === undefined ? {} : { limit }) };
  if (after !== undefined) return { ...base, after };
  if (before !== undefined) return { ...base, before };
  return base;
}

/** An optional number from a client: `undefined` when absent, `null` when it is not a number. */
function numberField(value: unknown): number | undefined | null {
  if (value === undefined) return undefined;
  return typeof value === "number" ? value : null;
}

function errorFrame(id: number, code: ClientErrorCode, message: string): HubFrame {
  return { type: "error", id, error: { code, message } };
}

/** A message's fields, whatever a client actually sent: each one is checked before it is used. */
function fieldsOf(message: unknown): Record<string, unknown> {
  return typeof message === "object" && message !== null
    ? (message as Record<string, unknown>)
    : {};
}

/** The text of one WebSocket message. Everything between a client and this hub is JSON text. */
function textOf(data: RawData): string {
  if (Array.isArray(data)) return Buffer.concat(data).toString("utf8");
  if (data instanceof ArrayBuffer) return Buffer.from(data).toString("utf8");
  return data.toString("utf8");
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** A page cursor is a position, not any number: a negative or fractional one is a client's mistake. */
function isCursor(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0;
}

/** Whether a peer is the local machine, which is the only peer `/token` may answer. */
function isLoopback(address: string | undefined): boolean {
  return address === "127.0.0.1" || address === "::1" || address === "::ffff:127.0.0.1";
}
