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
import { basename, dirname, join } from "node:path";
import type { Duplex } from "node:stream";
import {
  type Capability,
  type ClientCommand,
  type ClientErrorCode,
  type CommandFrame,
  type CommandFrames,
  type CommandInfo,
  type EventsQuery,
  type Harness,
  type HarnessInfo,
  type HubFrame,
  type Inventory,
  isSessionId,
  isThinkingLevel,
  type LivePatch,
  type ModelInfo,
  type Probe,
  placeEvent,
  type RelayInfo,
  type RelaySpec,
  type SessionActivity,
  type SessionEvent,
  type SessionId,
  type SessionInfo,
  type SessionStatus,
  type SessionUsage,
  type SpawnContext,
  type SpawnRequest,
  type StoredEvent,
  THINKING_LEVELS,
} from "@stigmergy-dev/protocol";
import { type RawData, WebSocket, WebSocketServer } from "ws";
import {
  type ActivityState,
  activityFromLog,
  activityOf,
  emptyActivity,
  nextActivity,
  pruneActivity,
  sameActivity,
} from "./activity.ts";
import { adoptSessions, startDriver } from "./adopt.ts";
import { type CardKind, isOpen, type OpenCard, openCards, pruneCards, trackCard } from "./cards.ts";
import { type CompanionInstallHost, type CompanionRef, Companions } from "./companion.ts";
import type { Database } from "./db.ts";
import type { Driver, RelayReader } from "./driver.ts";
import { type EventLog, MAX_PAGE } from "./events.ts";
import { DEFAULT_IDLE_CLOSE_MINUTES, type IdleCandidate, idleForClose } from "./idle.ts";
import { inputParts } from "./input.ts";
import { listModels, rememberModels } from "./models.ts";
import { Notifier, type NotifyInput, type NotifyPayload } from "./notify.ts";
import {
  type AuthResponse,
  CALLBACK_PATH,
  LOGIN_PATH,
  LOGOUT_PATH,
  Oidc,
  type OidcSettings,
  SignInError,
} from "./oidc.ts";
import { vapidPath } from "./paths.ts";
import { describeDevice, PushService } from "./push.ts";
import {
  editQueued,
  enqueue,
  headOfQueue,
  listQueue,
  removeQueued,
  restoreQueued,
  takeQueued,
  toQueuedMessage,
} from "./queue.ts";
import type { HarnessRegistry } from "./registry.ts";
import {
  createSession,
  deleteSession,
  getSession,
  listSessions,
  MAX_LIST,
  type SessionRecord,
  setSessionMode,
  setSessionModel,
  setSessionStatus,
  setUnread,
  touchSession,
} from "./sessions.ts";
import { pathnameOf, respondText, serveStatic } from "./static.ts";

/** Where a client opens its one WebSocket. */
const WS_PATH = "/ws";

/** Where a local page reads the token it has to present. */
const TOKEN_PATH = "/token";
/** The sign-in routes, answered only when sign-in is configured. */
const AUTH_PATHS: ReadonlySet<string> = new Set([LOGIN_PATH, CALLBACK_PATH, LOGOUT_PATH]);
/**
 * A session as a client sees it, from the row and the harness this hub carries. The title is the
 * directory's name until there is a name to show; an invented one would be worse than an honest
 * default.
 */
export function sessionInfoOf(
  session: SessionRecord,
  harness: Harness | undefined,
  activity?: SessionActivity,
  usage?: SessionUsage,
): SessionInfo {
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
    ...(session.unread ? { unread: true } : {}),
    ...(session.agentSessionId === undefined ? {} : { agentSessionId: session.agentSessionId }),
    // The mode the agent last reported, from the transcript's `mode` events. Its values belong to the
    // harness, so nothing here names one (ADR 0032).
    ...(session.mode === undefined ? {} : { mode: session.mode }),
    // What the agent says it is running, not what a spawn asked for (ADR 0037).
    ...(session.model === undefined ? {} : { model: session.model }),
    ...(session.thinkingLevel === undefined ? {} : { thinkingLevel: session.thinkingLevel }),
    ...(activity === undefined ? {} : { activity }),
    ...(usage === undefined ? {} : { usage }),
  };
}

/**
 * What one session's agent says it offers, as this hub holds it: the lists, and which model's they
 * are. Live state, in memory only, because the frames that produced it are in the raw log (ADR 0038).
 */
interface SessionOptions {
  models: ModelInfo[];
  thinkingLevels: string[];
  /** Absent until the agent has answered: an empty list is an answer, and is not asked again. */
  commands?: CommandInfo[];
  /** The model whose levels these are, when the agent has said. Absent: it has not. */
  model?: string;
}

/** How long a mode switch outranks what the agent reports, in ms (ADR 0032). */
const MODE_REQUEST_MS = 30_000;

/**
 * The first hostd protocol whose `relay.input` takes `unlogged` and passes a frame's parts to the
 * relay as parts.
 */
const UNLOGGED_INPUT_VERSION = 2;

/** The first hostd protocol with `relay.delete`, which removes a session's raw log on the host. */
const RELAY_DELETE_VERSION = 3;

/** The largest grid a spawn may ask for, in character cells. */
const MAX_GRID_COLS = 500;
const MAX_GRID_ROWS = 300;

/**
 * What the server needs of a hostd connection: the raw log it reads, a command written to a
 * session's agent, a relay it can start, and the inventory it asks a host about. `HostdClient`
 * satisfies this, as it satisfies the driver's `RelayReader` — dialling or spawning a hostd is the
 * caller's job, so the server never learns that a transport exists.
 */
export type HostConnection = RelayReader &
  RelayWriter &
  HostSpawn &
  HostStop &
  HostDelete &
  CompanionInstallHost &
  RoutedHost;

/** A host connection that says when it has dialled a new connection after the last one ended. */
interface ReconnectableHost {
  onReconnect(listener: () => void | Promise<void>): () => void;
}

/** A host connection that can keep older hostds for the sessions they spawned. */
interface RoutedHost {
  protocolVersionFor?(sessionId: SessionId): number | undefined;
  sessionEnded?(sessionId: SessionId): void;
}

function reconnectable(host: HostConnection): host is HostConnection & ReconnectableHost {
  return typeof (host as { onReconnect?: unknown }).onReconnect === "function";
}

/** The one write the server makes: a command's frame, or one part of one, for a session's agent. */
export interface RelayWriter {
  request(
    op: "relay.input",
    params: {
      sessionId: SessionId;
      frame: string;
      encoding?: "base64";
      more?: true;
      unlogged?: true;
    },
  ): { result: Promise<{ offset: number }> };
  /** The hostd protocol version the connection settled on. */
  readonly protocolVersion?: number | undefined;
}

/** The one operation the idle sweep needs: stopping an agent nobody is using (ADR 0029). */
export interface HostStop {
  request(
    op: "relay.stop",
    params: { sessionId: SessionId },
  ): { result: Promise<{ stopped: boolean }> };
}

/** Removing a deleted session's raw log on the host, once its relay is gone. */
export interface HostDelete {
  request(
    op: "relay.delete",
    params: { sessionId: SessionId },
  ): { result: Promise<{ deleted: boolean }> };
  request(op: "relay.list", params: Record<string, never>): { result: Promise<RelayInfo[]> };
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
  /**
   * Sign-in through an OIDC provider, for browsers reaching the hub through a proxy or from another
   * machine. Absent: only a page on this machine gets in, through `/token`.
   */
  oidc?: OidcSettings;
  /** The built web package. Absent: no static files, which is what a test wants. */
  webRoot?: string;
  /** The address to listen on. Loopback by default: nothing else is defensible (SECURITY.md). */
  bind?: string;
  /** 0 picks a free port, which is what a test and a launched hub both want. */
  port?: number;
  /**
   * Minutes of quiet before an idle session's agent is stopped, or `0` for never. Off by default:
   * the M2 exit check is measured with no agent killed under the operator (ADR 0029).
   */
  idleCloseMinutes?: number;
  /** Web push, when the caller built one from the same database or injected a test delivery. */
  push?: PushService;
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
  /**
   * Stop the agents of sessions that are idle, unwanted and safe to stop, and return which. Called
   * on a timer when `idleCloseMinutes` is above zero, and directly by a test (ADR 0029).
   */
  sweepIdle(now?: number): Promise<readonly SessionId[]>;
  /** Stop every driver and close the server. The hostd connection is the caller's to close. */
  close(): Promise<void>;
  /** The web push service, for tests and for the device list route. */
  readonly push: PushService;
}

/** One client connection: what it follows, and nothing else. */
interface Connection {
  readonly socket: WebSocket;
  /** The sessions it follows, and the last `seq` it was sent for each. */
  readonly cursor: Map<SessionId, number>;
  /** The ids it has been answered for. An id is the client's own, unique per connection. */
  readonly answered: Set<number>;
  /** Set once it said `hello` with the token, or on a signed-in socket. */
  welcomed: boolean;
  /** The signed-in subject its upgrade request carried a session for, which stands in for the token. */
  readonly subject: string | undefined;
  /** The `Cookie` header that session came in, checked again on every message. */
  readonly cookie: string | undefined;
  /** What the page says about what it is showing, from its `visibility` command. */
  visibility?: { sessionId: SessionId; visible: boolean; focused: boolean };
  /** Answered the last ping: a socket that has not by the next one is gone. */
  alive: boolean;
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
  /** What puts a harness's companion on the host, and what to attach to the spawn afterwards. */
  readonly #companions: Companions;
  readonly #hostName: string;
  readonly #webRoot: string | undefined;
  readonly #oidc: Oidc | undefined;
  readonly #bind: string;
  readonly #port: number;
  readonly #wss: WebSocketServer;
  readonly push: PushService;
  readonly #notifier: Notifier;
  readonly #connections = new Set<Connection>();
  /** When this hub started: a committed event older than this was re-derived, not news. */
  readonly #startedAt = Date.now();
  /** When each session's current turn began, for the length in a finished notification. */
  readonly #turnStarted = new Map<SessionId, number>();
  /** What each session's agent is doing right now, from its committed events. */
  readonly #activity = new Map<SessionId, ActivityState>();
  /** Timers that tell followers when a card's timeout ends its activity hint. */
  readonly #activityTimers = new Map<SessionId, NodeJS.Timeout>();
  /** Who follows what: the only per-session state here, and it holds no events. */
  readonly #followers = new Map<SessionId, Set<Connection>>();
  /**
   * The writes in flight per session. `relay.input` joins the parts of one frame in the order they
   * arrive, so two commands for one session must not interleave: each waits for the one before.
   */
  readonly #writes = new Map<SessionId, Promise<void>>();
  /** The drivers adoption started, for `close()` to stop. */
  #drivers: Map<SessionId, Driver> = new Map();
  /** The host link's reconnect listener, while it has one. */
  #unsubscribeHost: (() => void) | undefined;
  /** The re-adoption in flight after a host connection came back, if any. */
  #readopting: Promise<void> | undefined;
  /** What the host reported once at start, which spawn and the harness list read. */
  #inventory: Inventory | undefined;
  /** A mode this hub asked for and has not seen confirmed, by session (ADR 0032). */
  readonly #modeRequests = new Map<SessionId, { mode: string; until: number }>();
  /**
   * What each session's agent says it offers, by session: the models it can switch to and the
   * thinking levels this model has. Live state, held in memory and rewritten whole, because the
   * frames that produce it are in the raw log and a hub that attaches asks again (ADR 0037).
   */
  readonly #options = new Map<SessionId, SessionOptions>();
  /** Sessions a discovery is on its way down to, so one attach sends the questions once. */
  readonly #discovering = new Set<SessionId>();
  /** Sessions that asked to be discovered again while one was in flight. */
  readonly #discoverAgain = new Set<SessionId>();
  /** The installed harnesses the client may spawn, from that inventory. */
  #harnessList: HarnessInfo[] = [];
  /**
   * Cards waiting on the operator, per session, from the events: a permission or a question with no
   * answer yet. A session with one is never idle-closed (ADR 0029), and the desk will read this.
   */
  readonly #pendingCards = new Map<SessionId, Map<string, OpenCard>>();
  /**
   * Sessions whose driver has committed since this hub started. Before that, a driver is still
   * re-deriving from the raw log (ADR 0027), so a card it has not recovered yet is not evidence the
   * agent never raised one.
   */
  readonly #caughtUp = new Set<SessionId>();
  /**
   * Sessions with a drain in flight. The row's status only becomes `running` once the agent says
   * so, so two settles arriving in that gap would otherwise send two messages as one (ADR 0029).
   */
  readonly #flushing = new Set<SessionId>();
  /** Sessions already told that they ended with messages waiting, so the notice is said once. */
  readonly #stranded = new Set<SessionId>();
  /** Sessions whose close is stopping the process, so a second close adds no second notice. */
  readonly #closingSessions = new Set<SessionId>();
  /** Sessions whose spawn is still starting, so delete does not race the relay being created. */
  readonly #spawning = new Set<SessionId>();
  /** Sessions whose delete is in flight, so a second delete does nothing twice. */
  readonly #deletingSessions = new Set<SessionId>();
  /** Minutes of quiet before an idle agent is stopped; `0` never is. */
  readonly #idleCloseMinutes: number;
  /** The sweep's timer, when it runs. */
  #sweep: NodeJS.Timeout | undefined;
  /** The socket heartbeat, so a suspended phone cannot hold a session watched forever. */
  #heartbeat: NodeJS.Timeout | undefined;
  #closing: Promise<void> | undefined;

  constructor(options: HubServerOptions) {
    this.#db = options.db;
    this.#log = options.log;
    this.#host = options.host;
    this.#registry = options.registry;
    this.#companions = new Companions(options.host);
    this.#hostName = options.hostName;
    this.#webRoot = options.webRoot;
    this.#bind = options.bind ?? "127.0.0.1";
    this.#port = options.port ?? 0;
    this.#idleCloseMinutes = options.idleCloseMinutes ?? DEFAULT_IDLE_CLOSE_MINUTES;
    const logLine = (line: string): void => {
      process.stderr.write(`hub: ${line}\n`);
    };
    this.push =
      options.push ??
      new PushService({
        db: this.#db,
        keysFile: defaultVapidFile(this.#db),
        log: logLine,
      });
    this.#notifier = new Notifier({
      page: (payload) => this.#notifyPages(payload),
      push: (payload) => {
        void this.push.send(payload).catch((error: unknown) => {
          logLine(
            `could not send a push notification: ${error instanceof Error ? error.message : String(error)}`,
          );
        });
      },
      log: logLine,
    });
    this.token = options.token ?? randomBytes(32).toString("hex");
    this.#oidc = options.oidc === undefined ? undefined : new Oidc(options.db, options.oidc);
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
      // A harness this build cannot ship is not one a client may offer, whatever the host has: a
      // bundle that was never built means a session that cannot start (ADR 0032). The reason is said
      // out loud too: a picker that silently omits a harness is the one place a default could be
      // wrong and nobody could read why.
      const missing = this.#companions.cannotShip(harness) ?? this.#hostTooOld(harness);
      if (missing !== undefined) {
        process.stderr.write(`hub: ${harness.name} cannot be offered here: ${missing}\n`);
      }
      return {
        name: harness.name,
        capabilities: harness.capabilities,
        installed: detected.installed && missing === undefined,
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
      onCommit: (sessionId, events, live) => this.#onCommit(sessionId, events, live),
    });
    if (reconnectable(this.#host)) {
      this.#unsubscribeHost = this.#host.onReconnect(() => this.#readoptAfterReconnect());
    }
    // A dropped connection normally closes its socket; a suspended phone or half-open network may
    // not, and a stale `visible: true` would keep suppressing its notifications.
    this.#heartbeat = setInterval(() => {
      for (const connection of [...this.#connections]) {
        if (!connection.alive) {
          connection.socket.terminate();
          continue;
        }
        connection.alive = false;
        try {
          connection.socket.ping();
        } catch {
          connection.socket.terminate();
        }
      }
    }, 30_000);
    this.#heartbeat.unref();
    // The idle sweep is off unless a window was asked for (ADR 0029). It looks far more often than
    // it acts, so a session that goes quiet is stopped promptly rather than on a coarse boundary.
    if (this.#idleCloseMinutes > 0) {
      this.#sweep = setInterval(
        () => void this.sweepIdle().catch(() => {}),
        Math.max(1_000, (this.#idleCloseMinutes * 60_000) / 15),
      );
      this.#sweep.unref();
    }
  }

  close(): Promise<void> {
    this.#closing ??= this.#shut();
    return this.#closing;
  }

  async #shut(): Promise<void> {
    this.#unsubscribeHost?.();
    this.#unsubscribeHost = undefined;
    if (this.#sweep !== undefined) clearInterval(this.#sweep);
    if (this.#heartbeat !== undefined) clearInterval(this.#heartbeat);
    const listening = new Promise<void>((resolve) => this.http.close(() => resolve()));
    // Nothing in flight is a client we owe a response: the drivers are stopping and every socket
    // here is about to be terminated, so waiting for keep-alive to lapse is a hang, not patience.
    this.http.closeAllConnections();
    for (const connection of this.#connections) connection.socket.terminate();
    this.#connections.clear();
    this.#followers.clear();
    this.#pendingCards.clear();
    for (const timer of this.#activityTimers.values()) clearTimeout(timer);
    this.#activityTimers.clear();
    this.#activity.clear();
    this.#caughtUp.clear();
    this.#stranded.clear();
    const drivers = [...this.#drivers.values()];
    this.#drivers.clear();
    await Promise.all(drivers.map((driver) => driver.stop()));
    await new Promise<void>((resolve) => this.#wss.close(() => resolve()));
    await listening;
  }

  /**
   * After a host connection dropped and came back, adopt the sessions whose driver ended with the
   * old connection again from the checkpoint each row holds. Drivers that never failed keep
   * running, so a reconnect starts nothing that was already reading.
   */
  #readoptAfterReconnect(): Promise<void> {
    this.#readopting ??= this.#doReadoptAfterReconnect().finally(() => {
      this.#readopting = undefined;
    });
    return this.#readopting;
  }

  async #doReadoptAfterReconnect(): Promise<void> {
    if (this.#closing !== undefined) return;
    for (const [sessionId, driver] of [...this.#drivers]) {
      if (driver.failure === undefined) continue;
      await driver.stop();
      this.#drivers.delete(sessionId);
    }
    if (this.#closing !== undefined) return;
    const adopted = adoptSessions({
      db: this.#db,
      log: this.#log,
      relay: this.#host,
      registry: this.#registry,
      existing: this.#drivers,
      onCommit: (sessionId, events, live) => this.#onCommit(sessionId, events, live),
    });
    for (const [sessionId, driver] of adopted) this.#drivers.set(sessionId, driver);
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
    if (this.#oidc !== undefined && AUTH_PATHS.has(pathname)) {
      this.#serveAuth(this.#oidc, pathname, request, response).catch(() => {
        // The headers were refused or the socket went away mid-answer; nothing is left to tell.
        if (!response.headersSent) respondText(response, 500, "sign-in failed\n");
        else response.destroy();
      });
      return;
    }
    if (pathname === "/api/push" || pathname.startsWith("/api/push/")) {
      void this.#servePush(request, response, pathname);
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
   * How the page a browser just loaded learns what to say hello with. Without sign-in, a loopback
   * peer gets the token and anyone else is refused. With sign-in, nobody gets the token: a browser
   * gets 204 when its session cookie is good (the cookie on the socket's upgrade stands in for the
   * token) and 401, with the address to sign in at, when it is not. A loopback peer is not enough
   * then, because a reverse proxy on this machine is one, and it can look local in every header.
   */
  #serveToken(request: IncomingMessage, response: ServerResponse): void {
    if (request.method !== "GET" && request.method !== "HEAD") {
      respondText(response, 405, "method not allowed\n");
      return;
    }
    if (this.#oidc !== undefined) {
      if (this.#oidc.subjectOf(request.headers.cookie) === undefined) {
        // The login address is on the public origin, so the state cookie it sets is on the host
        // the provider sends the browser back to, whatever host this page was opened at.
        respondText(response, 401, `${this.#oidc.origin}${LOGIN_PATH}\n`);
      } else {
        response.writeHead(204, { "cache-control": "no-store" });
        response.end();
      }
      return;
    }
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

  /** The sign-in routes: start, come back from the provider, and sign out. */
  async #serveAuth(
    oidc: Oidc,
    pathname: string,
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> {
    const url = new URL(request.url ?? "/", "http://hub");
    let answer: AuthResponse;
    try {
      if (pathname === LOGOUT_PATH) {
        if (request.method !== "POST") {
          respondText(response, 405, "method not allowed\n");
          return;
        }
        // A cookie is sent with a form posted from any site, so only the hub's own page may end
        // the session.
        if (request.headers.origin !== oidc.origin) {
          respondText(response, 403, "sign out from the hub's own page\n");
          return;
        }
        answer = oidc.logout(request.headers.cookie);
      } else if (request.method !== "GET") {
        respondText(response, 405, "method not allowed\n");
        return;
      } else if (pathname === LOGIN_PATH) {
        answer = await oidc.login(url.searchParams.get("next"));
      } else {
        answer = await oidc.callback(url.searchParams, request.headers.cookie);
      }
    } catch (error) {
      const status = error instanceof SignInError ? error.status : 502;
      const message = error instanceof Error ? error.message : String(error);
      respondText(response, status, `sign-in failed: ${message}\n`);
      return;
    }
    response.writeHead(answer.status, answer.headers);
    response.end(answer.body);
  }

  /**
   * The push subscription store, for the page's bell. The VAPID public key is public by design; the
   * private half never leaves the hub. Endpoints are capabilities, so the device list only says how
   * many devices there are and what each was labelled. Every route needs the token the socket needs,
   * or a signed-in browser's own session cookie for a same-origin mutation.
   */
  async #servePush(
    request: IncomingMessage,
    response: ServerResponse,
    pathname: string,
  ): Promise<void> {
    if (!this.#pushAuthorised(request)) {
      respondJson(response, 401, { error: "unauthorized" });
      return;
    }
    if (pathname === "/api/push" && request.method === "GET") {
      respondJson(response, 200, {
        enabled: true,
        publicKey: this.push.publicKey,
        devices: this.push.devices().map(describeDevice),
      });
      return;
    }
    if (pathname === "/api/push/subscribe" && request.method === "POST") {
      const body = await readJson(request);
      if (body === undefined) {
        respondJson(response, 400, { error: "expected a JSON object" });
        return;
      }
      const device = this.push.add(body.subscription, body.label);
      if (device === undefined) {
        respondJson(response, 400, { error: "not a push subscription" });
        return;
      }
      respondJson(response, 200, {
        ok: true,
        devices: this.push.devices().map(describeDevice),
      });
      return;
    }
    if (pathname === "/api/push/unsubscribe" && request.method === "POST") {
      const body = await readJson(request);
      if (body === undefined) {
        respondJson(response, 400, { error: "expected a JSON object" });
        return;
      }
      const removed = this.push.remove(body.endpoint);
      respondJson(response, 200, {
        ok: removed,
        devices: this.push.devices().map(describeDevice),
      });
      return;
    }
    respondJson(response, 404, { error: "not found" });
  }

  /** Whether the request carried the hub's token as a bearer credential. */
  #bearerAuthorised(request: IncomingMessage): boolean {
    const header = request.headers.authorization;
    if (typeof header !== "string" || !header.startsWith("Bearer ")) return false;
    return this.#authorised(header.slice("Bearer ".length).trim());
  }

  /**
   * A push request's caller. Without sign-in that is the hub token; with sign-in a browser has a
   * session cookie instead, and a mutation also has to come from the hub's own origin.
   */
  #pushAuthorised(request: IncomingMessage): boolean {
    if (this.#bearerAuthorised(request)) return true;
    if (this.#oidc === undefined) return false;
    if (this.#oidc.subjectOf(request.headers.cookie) === undefined) return false;
    if (request.method === "GET" || request.method === "HEAD") return true;
    return request.headers.origin === this.#oidc.origin;
  }

  #upgrade(request: IncomingMessage, socket: Duplex, head: Buffer): void {
    if (pathnameOf(request) !== WS_PATH) {
      socket.end("HTTP/1.1 404 Not Found\r\nconnection: close\r\n\r\n");
      return;
    }
    // A browser opens a socket to any site with that site's cookies attached, so a session cookie
    // only counts when the page that opened the socket is the hub's own.
    const subject =
      this.#oidc !== undefined && request.headers.origin === this.#oidc.origin
        ? this.#oidc.subjectOf(request.headers.cookie)
        : undefined;
    const cookie = subject === undefined ? undefined : request.headers.cookie;
    this.#wss.handleUpgrade(request, socket, head, (ws) => this.#accept(ws, subject, cookie));
  }

  // The client ----------------------------------------------------------------------------------

  #accept(socket: WebSocket, subject: string | undefined, cookie: string | undefined): void {
    const connection: Connection = {
      socket,
      cursor: new Map(),
      answered: new Set(),
      welcomed: false,
      subject,
      cookie,
      alive: true,
    };
    this.#connections.add(connection);
    socket.on("pong", () => {
      connection.alive = true;
    });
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
    // A signed-in socket lasts only as long as its sign-in: signing out, expiring or leaving the
    // allowlist closes it at its next message.
    if (
      connection.subject !== undefined &&
      this.#oidc?.subjectOf(connection.cookie) === undefined
    ) {
      connection.socket.close();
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
    if (
      hello.type === "hello" &&
      (connection.subject !== undefined || this.#authorised(hello.token))
    ) {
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
      case "models":
        return this.#models(connection, id, fields);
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
    if (this.#deletingSessions.has(sessionId)) {
      this.#send(connection, errorFrame(id, "failed", "the session is being deleted"));
      return;
    }
    // Visibility is about the connection showing this session, not about the agent: the hub owns it
    // and no harness is asked.
    if (command.type === "visibility") {
      if (typeof command.visible !== "boolean" || typeof command.focused !== "boolean") {
        this.#send(
          connection,
          errorFrame(id, "bad-request", "a visibility command carries two booleans"),
        );
        return;
      }
      connection.visibility = {
        sessionId,
        visible: command.visible,
        focused: command.focused,
      };
      this.#send(connection, { type: "ok", id });
      return;
    }
    // Closing stops the process, which every session has: the hub owns it and asks nothing of the
    // harness.
    if (command.type === "close") {
      await this.#close(connection, id, session);
      return;
    }
    // Deleting removes the session and its transcript for good, so the hub owns it too.
    if (command.type === "delete") {
      await this.#delete(connection, id, session);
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
    // A control's value is checked against what the agent said it offers, where the hub knows. An
    // ask the agent would clamp or drop is refused here, in words, rather than travelling down and
    // coming back as a notice (G13).
    const refusal = this.#controlRefusal(sessionId, command);
    if (refusal !== undefined) {
      this.#send(connection, errorFrame(id, refusal.code, refusal.message));
      return;
    }
    // An answer is for a card this session raised and has not settled. Nothing else can be: the
    // agent holds no pending request with that id, so the words would travel down the relay and be
    // dropped without a trace (ADR 0030).
    if (
      (command.type === "permission" || command.type === "answer") &&
      !this.#answersCard(sessionId, command)
    ) {
      this.#send(
        connection,
        errorFrame(id, "not-found", `no card ${JSON.stringify(command.id)} is waiting on you`),
      );
      return;
    }
    // The queue is the hub's own state (ADR 0029): a prompt typed while a turn is in flight waits
    // here rather than in the agent, and the three queue commands never reach the harness at all.
    if (await this.#queued(connection, id, session, harness, command)) return;

    const frames = harness.command(command, sessionInfoOf(session, harness));
    if (!Array.isArray(frames)) {
      this.#send(
        connection,
        errorFrame(id, "unsupported", `${harness.name} has no channel for ${command.type}`),
      );
      return;
    }
    if (command.type === "mode") {
      // Two writers report a mode: the client's switch and the agent itself. Until the switch lands,
      // a report of the old value is the agent's lag, not news, so the row keeps what was asked for
      // (ADR 0032). Bounded, because a request whose answer never arrives must not wedge the chip.
      this.#modeRequests.set(sessionId, {
        mode: command.mode,
        until: Date.now() + MODE_REQUEST_MS,
      });
    }
    await this.#write(sessionId, frames);
    // `ok` is the hub having taken the command, never the agent having carried it out: a refusal
    // the agent reports later arrives in the transcript as an event (ADR 0010).
    this.#send(connection, { type: "ok", id });
  }

  /**
   * Why a control cannot be taken, or `undefined` when it can. A sent value of the wrong shape is
   * the client's mistake; a level or model this session's agent does not list is one it would clamp
   * or drop in silence — so either way the answer is a refusal the operator can read (G13).
   */
  #controlRefusal(
    sessionId: SessionId,
    command: ClientCommand,
  ): { code: ClientErrorCode; message: string } | undefined {
    if (command.type === "thinking") {
      const level: unknown = command.level;
      if (!isThinkingLevel(level)) {
        return {
          code: "bad-request",
          message: `no thinking level ${JSON.stringify(level)}: this build has ${THINKING_LEVELS.join(", ")}`,
        };
      }
      const levels = this.#options.get(sessionId)?.thinkingLevels ?? [];
      if (levels.length > 0 && !levels.includes(level)) {
        return {
          code: "unsupported",
          message: `this model has no thinking level ${JSON.stringify(level)} (it offers ${levels.join(", ")})`,
        };
      }
      return undefined;
    }
    if (command.type === "model") {
      const value: unknown = command.value;
      if (typeof value !== "string" || value.length === 0) {
        return { code: "bad-request", message: "a model switch names the model to switch to" };
      }
      const models = this.#options.get(sessionId)?.models ?? [];
      if (models.length > 0 && !models.some((model) => model.value === value)) {
        return {
          code: "unsupported",
          message: `${JSON.stringify(value)} is not a model this session offers (it offers ${models
            .map((model) => model.value)
            .join(", ")})`,
        };
      }
    }
    return undefined;
  }

  /**
   * Why this host cannot run a session of this harness safely, or `undefined` when it can. A hostd
   * before protocol 2 has no `unlogged` input, so it would write every keystroke of a terminal to
   * its raw log.
   */
  #hostTooOld(harness: Harness): string | undefined {
    if (!harness.capabilities.includes("terminal")) return undefined;
    if (this.#hostAtLeast(UNLOGGED_INPUT_VERSION)) return undefined;
    return `this host's hostd speaks protocol ${this.#host.protocolVersion ?? "unknown"}, and a terminal needs ${UNLOGGED_INPUT_VERSION} so its keystrokes are not logged`;
  }

  #hostAtLeast(version: number): boolean {
    const spoken = this.#host.protocolVersion;
    return spoken !== undefined && spoken >= version;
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
    if (
      !harness.capabilities.includes("terminal") &&
      (fields.command !== undefined || fields.cols !== undefined || fields.rows !== undefined)
    ) {
      this.#send(
        connection,
        errorFrame(id, "unsupported", `${harness.name} is not a terminal: it runs no command`),
      );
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
    // The one thing about a harness this hub carries that the host's inventory cannot say: whether
    // the companion this build ships was built. Refused here, before a row exists, so the client gets
    // the reason rather than a session that starts and fails.
    const missing = this.#companions.cannotShip(harness);
    if (missing !== undefined) {
      this.#send(connection, errorFrame(id, "unsupported", missing));
      return;
    }
    const tooOld = this.#hostTooOld(harness);
    if (tooOld !== undefined) {
      this.#send(connection, errorFrame(id, "unsupported", tooOld));
      return;
    }

    const session = createSession(this.#db, {
      host: this.#hostName,
      harness: harness.name,
      cwd,
    });
    this.#spawning.add(session.id);

    const request: SpawnRequest = {
      sessionId: session.id,
      cwd,
      ...(fields.model === undefined ? {} : { model: fields.model as string }),
      ...(fields.mode === undefined ? {} : { mode: fields.mode as string }),
      ...(fields.resume === undefined ? {} : { resume: fields.resume as string }),
      ...(fields.fork === undefined ? {} : { fork: fields.fork as boolean }),
      ...(fields.command === undefined ? {} : { command: fields.command as string }),
      ...(fields.cols === undefined ? {} : { cols: fields.cols as number }),
      ...(fields.rows === undefined ? {} : { rows: fields.rows as number }),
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
      this.#spawning.delete(session.id);
      return;
    }

    try {
      // The companion goes on the host first, and the spec names it by the hash of the bytes just
      // sent: a relay that runs before its companion is installed is a spawn hostd refuses.
      let companion: CompanionRef | undefined = await this.#companions.ensure(harness);
      for (let attempt = 0; ; attempt += 1) {
        try {
          await this.#host.request("relay.spawn", {
            sessionId: session.id,
            ...spec,
            ...(companion === undefined ? {} : { companion }),
          }).result;
          break;
        } catch (error) {
          // A host that says it has no such companion has lost the install — a state directory that
          // was wiped, or a host replaced under a running hub. Forget that hash and send it again,
          // once: a second refusal is the host's answer, not a stale cache.
          if (attempt > 0 || companion === undefined || !isNotFound(error)) throw error;
          this.#companions.forget(companion);
          companion = await this.#companions.ensure(harness);
        }
      }
      if (getSession(this.#db, session.id)?.status === "exited") {
        // The session was closed while its relay was starting: stop the relay just created and do
        // not attach a driver to an exited row.
        try {
          await this.#host.request("relay.stop", { sessionId: session.id }).result;
        } catch {
          // The relay is already gone, or the host refused while the row stays as close left it.
        }
        this.#send(connection, { type: "spawned", id, sessionId: session.id });
        this.#spawning.delete(session.id);
        return;
      }
      this.#drivers.set(session.id, this.#startDriver(session));
      // The session is new to every client, not just the one that asked: broadcast the row whole.
      this.#broadcastSessionToAll(session.id);
      this.#send(connection, { type: "spawned", id, sessionId: session.id });
    } catch (error) {
      if (getSession(this.#db, session.id)?.status !== "exited") {
        setSessionStatus(this.#db, session.id, "error");
        this.#broadcastSessionToAll(session.id);
      }
      this.#send(connection, errorFrame(id, "failed", describe(error)));
    } finally {
      this.#spawning.delete(session.id);
    }
  }

  /** Start a driver for one row, wired to this hub's fanout. */
  #startDriver(session: SessionRecord): Driver {
    return startDriver({
      db: this.#db,
      log: this.#log,
      relay: this.#host,
      registry: this.#registry,
      session,
      onCommit: (sessionId, events, live) => this.#onCommit(sessionId, events, live),
    });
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
    // The queue is live state, so a client that attaches is sent the whole of it (ADR 0029). Reading
    // a session is also what makes it read: an answer nobody had opened is opened by following it.
    this.#send(connection, this.#queueFrame(sessionId));
    // What the agent offers is live state too, and the hub may hold none of it: a session adopted
    // after a restart was translated before this process existed (ADR 0037). The empty frame tells
    // the client to show the row's model rather than a picker it has no entries for.
    this.#send(connection, this.#optionsFrame(sessionId));
    if (this.#unanswered(session)) void this.#discover(sessionId);
    if (session.unread) {
      setUnread(this.#db, sessionId, false);
      this.#broadcastSession(sessionId);
    }
    this.#send(connection, { type: "ok", id });
  }

  #stopFollowing(connection: Connection, sessionId: SessionId): void {
    connection.cursor.delete(sessionId);
    const followers = this.#followers.get(sessionId);
    if (followers === undefined) return;
    followers.delete(connection);
    if (followers.size === 0) this.#followers.delete(sessionId);
  }

  /**
   * The models a harness offers, for the new-session sheet. Answered from what that harness last
   * reported: the sheet opens before there is a session to ask, and a catalog belongs to the
   * installed agent rather than to the directory a session would run in (ADR 0037).
   */
  #models(connection: Connection, id: number, fields: Record<string, unknown>): void {
    const harness = typeof fields.harness === "string" ? fields.harness : undefined;
    if (harness === undefined || harness.length === 0) {
      this.#send(connection, errorFrame(id, "bad-request", "a models request names a harness"));
      return;
    }
    const items = listModels(this.#db, harness);
    this.#send(connection, { type: "models", id, items });
    // Nothing remembered yet: a session of that harness that is already running can answer, and
    // the next open of the sheet will have it. The reply does not wait on that: a sheet that waits
    // on a process is worse than a sheet that offers the harness's own default.
    if (items.length === 0) this.#discoverHarness(harness);
  }

  /** Ask the newest live session of a harness what it offers, when there is one to ask. */
  #discoverHarness(harness: string): void {
    const candidate = listSessions(this.#db)
      .filter(
        (session) =>
          session.harness === harness &&
          (session.status === "idle" || session.status === "running"),
      )
      .at(-1);
    if (candidate === undefined) return;
    void this.#discover(candidate.id);
  }

  // The driver's side ---------------------------------------------------------------------------

  /**
   * A driver's committed batch (ADR 0025), forwarded to the sessions' followers and then dropped:
   * the log is where it lives, and nothing here keeps a second copy of it. Whatever the same frames
   * said about the session right now — its model, the levels it offers — is applied first, because
   * that is live state a client reads off the row and the pickers (ADR 0037).
   */
  #onCommit(sessionId: SessionId, events: StoredEvent[], live?: LivePatch): void {
    const followers = this.#followers.get(sessionId);
    if (followers !== undefined) {
      for (const connection of [...followers]) this.#deliver(connection, sessionId, events);
    }
    // A committed batch is real activity; adoption and a restart are not (ADR 0029).
    const newest = events.at(-1);
    if (newest !== undefined) touchSession(this.#db, sessionId, newest.ts);
    // A card with no answer keeps a session out of the idle sweep, and is what a desk will sort on.
    this.#caughtUp.add(sessionId);
    this.#trackCards(sessionId, events);
    const activityChanged = this.#updateActivity(sessionId, events);
    if (live !== undefined) this.#applyLive(sessionId, live);

    const before = getSession(this.#db, sessionId);
    const terminal =
      before === undefined
        ? false
        : (this.#registry.get(before.harness)?.capabilities.includes("terminal") ?? false);
    const notifications: Omit<NotifyInput, "watchingAnywhere">[] = [];
    let ended: SessionStatus | undefined;
    let mode: string | undefined;
    let usageChanged = false;
    let previous = before?.status;
    for (const event of events) {
      const previousStatus = previous ?? before?.status ?? "idle";
      // An event older than this hub started was re-derived from the raw log, not news: it must
      // not seed live state like when a turn began either.
      const replaying = event.ts < this.#startedAt;
      if (event.type === "status") {
        ended = event.status;
        let turnMs: number | undefined;
        if (!replaying) {
          if (event.status === "running") {
            this.#turnStarted.set(sessionId, event.since ?? event.ts);
          } else {
            const turnStart = this.#turnStarted.get(sessionId);
            if (
              event.status === "idle" &&
              previousStatus === "running" &&
              turnStart !== undefined
            ) {
              turnMs = event.ts - turnStart;
            }
            this.#turnStarted.delete(sessionId);
          }
        }
        if (before !== undefined) {
          notifications.push({
            id: sessionId,
            title: basename(before.cwd),
            terminal,
            event,
            previous: previousStatus,
            ...(turnMs === undefined ? {} : { turnMs }),
            replaying,
          });
        }
        previous = event.status;
      } else if (event.type === "mode") {
        mode = event.mode;
      } else if (event.type === "usage") {
        usageChanged = true;
      } else if (
        before !== undefined &&
        (event.type === "permission" || event.type === "question")
      ) {
        notifications.push({
          id: sessionId,
          title: basename(before.cwd),
          terminal,
          event,
          previous: previousStatus,
          replaying,
        });
      }
    }
    // The mode has two writers, so the row follows whichever frame reported last (ADR 0032). It is
    // live state: written down and broadcast, not appended a second time.
    if (mode !== undefined && this.#acceptsMode(sessionId, mode)) {
      setSessionMode(this.#db, sessionId, mode);
      this.#broadcastSession(sessionId);
    }
    if (ended !== undefined) {
      // The row is live state the client is sent whole, so a status change is written down and
      // broadcast rather than appended as an event (docs/architecture.md § Data model).
      const session = getSession(this.#db, sessionId);
      if (session !== undefined) {
        setSessionStatus(this.#db, sessionId, ended);
        if (ended === "exited") this.#releaseSession(sessionId);
        // An answer that lands with nobody watching is what the desk is for (ADR 0029).
        const settled = ended === "idle" || ended === "exited" || ended === "error";
        const watched = (this.#followers.get(sessionId)?.size ?? 0) > 0;
        if (settled && !watched) setUnread(this.#db, sessionId, true);
        this.#broadcastSession(sessionId);
        // The turn is over, so the next queued message goes down now rather than when someone looks.
        // On `error` and `exited` the send is still attempted: the process may be there, and the
        // restore path is what makes a relay that is not harmless rather than lossy.
        void this.#drain(sessionId);
      }
    }
    if ((activityChanged || usageChanged) && ended === undefined) {
      this.#broadcastSession(sessionId);
    }
    for (const input of notifications) this.#notify(sessionId, input);
  }

  /** Let the hostd that owned an exited session drop it, once its driver has stopped reading. */
  #releaseSession(sessionId: SessionId): void {
    const release = (): void => this.#host.sessionEnded?.(sessionId);
    const driver = this.#drivers.get(sessionId);
    if (driver === undefined) {
      release();
      return;
    }
    void driver.finished.finally(release);
  }

  /**
   * One notification through both channels: the page frame to every connection not showing this
   * session, and web push unless some page is showing it. The decision above this may refuse it.
   */
  #notify(sessionId: SessionId, input: Omit<NotifyInput, "watchingAnywhere">): void {
    this.#notifier.notify({
      ...input,
      watchingAnywhere: this.#watchingAnywhere(sessionId),
    });
  }

  /** Whether any connection is following this session and says its page is visible and focused. */
  #watchingAnywhere(sessionId: SessionId): boolean {
    for (const connection of this.#connections) {
      if (this.#watching(connection, sessionId)) return true;
    }
    return false;
  }

  #watching(connection: Connection, sessionId: SessionId): boolean {
    const shown = connection.visibility;
    return (
      connection.cursor.has(sessionId) &&
      shown?.sessionId === sessionId &&
      shown.visible &&
      shown.focused
    );
  }

  /** The page channel: one `notify` frame to every connection not looking at this session. */
  #notifyPages(payload: NotifyPayload): void {
    const frame: HubFrame = { type: "notify", ...payload };
    const sessionId = payload.id as SessionId;
    for (const connection of this.#connections) {
      if (!connection.welcomed) continue;
      if (this.#watching(connection, sessionId)) continue;
      this.#send(connection, frame);
    }
  }

  /**
   * What the agent said about itself, applied to the row and broadcast. A model that changed is
   * asked about again, because the thinking levels belong to it: a level list from the old model
   * would be a control that offers settings this session cannot take, so it is dropped rather than
   * kept until an answer that may never come — pi says nothing when a model has no levels at all.
   */
  #applyLive(sessionId: SessionId, live: LivePatch): void {
    const session = getSession(this.#db, sessionId);
    if (session === undefined) return;
    const model = live.model === session.model ? undefined : live.model;
    const level = live.thinkingLevel === session.thinkingLevel ? undefined : live.thinkingLevel;
    if (model !== undefined || level !== undefined) {
      setSessionModel(this.#db, sessionId, model, level);
      this.#broadcastSession(sessionId);
    }
    const answered =
      live.models !== undefined || live.thinkingLevels !== undefined || live.commands !== undefined;
    if (!answered && model === undefined) return;
    const held = this.#options.get(sessionId) ?? { models: [], thinkingLevels: [] };
    const commands = live.commands === undefined ? held.commands : [...live.commands];
    // The lists belong to the model the agent answered on, so a change of model makes the levels
    // this hub holds a statement about a model the session is no longer on.
    const stale = model !== undefined && held.model !== undefined && held.model !== model;
    const about = live.model ?? model ?? held.model ?? session.model;
    const next: SessionOptions = {
      models: live.models === undefined ? held.models : [...live.models],
      thinkingLevels:
        live.thinkingLevels !== undefined
          ? [...live.thinkingLevels]
          : stale
            ? []
            : held.thinkingLevels,
      ...(commands === undefined ? {} : { commands }),
      ...(about === undefined ? {} : { model: about }),
    };
    this.#options.set(sessionId, next);
    if (!answered && !stale) return;
    // The sheet reads this harness's list before there is a session to ask, so what a live one
    // reports is also what the next spawn offers (ADR 0037).
    if (next.models.length > 0) rememberModels(this.#db, session.harness, next.models);
    this.#broadcastOptions(sessionId);
    if (model !== undefined) void this.#discover(sessionId);
  }

  /**
   * Whether this hub is missing something the session's agent could tell it: no models yet, or no
   * answer about commands from a harness that declares them. Either one is worth asking again.
   */
  #unanswered(session: { id: SessionId; harness: string }): boolean {
    const held = this.#options.get(session.id);
    if ((held?.models.length ?? 0) === 0) return true;
    const declared = this.#registry.get(session.harness)?.capabilities ?? [];
    return declared.includes("slashCommands") && held?.commands === undefined;
  }

  /**
   * Ask a live session what it offers: its models, the levels this model has, and its commands.
   * Sent when a client attaches to a session the hub holds no list for, and again when the model
   * changes. A harness with no channel for it is not asked, and its lists simply stay empty
   * (reported, not invented).
   *
   * A second ask while one is in flight is not dropped: the model-change one exists because the held
   * lists are known wrong, so it is remembered and sent when the first finishes.
   */
  async #discover(sessionId: SessionId): Promise<void> {
    if (this.#discovering.has(sessionId)) {
      this.#discoverAgain.add(sessionId);
      return;
    }
    const session = getSession(this.#db, sessionId);
    if (session === undefined) return;
    const harness = this.#registry.get(session.harness);
    const discover = harness?.discover;
    if (harness === undefined || discover === undefined) return;
    const frames = discover(sessionInfoOf(session, harness));
    if (!Array.isArray(frames) || frames.length === 0) return;
    this.#discovering.add(sessionId);
    try {
      await this.#write(sessionId, frames);
    } catch {
      // A relay that is gone says so in the transcript; there is nothing to answer on this path.
    } finally {
      this.#discovering.delete(sessionId);
      if (this.#discoverAgain.delete(sessionId)) void this.#discover(sessionId);
    }
  }

  /** The lists this session's agent reported, as a client's pickers read them. Never stored: they
   * come from the frames, and a hub that holds none asks again. */
  #optionsFrame(sessionId: SessionId): HubFrame {
    const held = this.#options.get(sessionId);
    return {
      type: "options",
      sessionId,
      models: held?.models ?? [],
      thinkingLevels: held?.thinkingLevels ?? [],
      commands: held?.commands ?? [],
    };
  }

  #broadcastOptions(sessionId: SessionId): void {
    const frame = this.#optionsFrame(sessionId);
    for (const connection of this.#followers.get(sessionId) ?? []) this.#send(connection, frame);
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

  /** Append an event the hub wrote itself and stream it to the session's followers. */
  #append(sessionId: SessionId, event: SessionEvent): StoredEvent {
    const stored = this.#log.append(sessionId, event);
    for (const connection of this.#followers.get(sessionId) ?? []) {
      this.#deliver(connection, sessionId, [stored]);
    }
    return stored;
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
      const spoken = this.#host.protocolVersionFor?.(sessionId) ?? this.#host.protocolVersion;
      const current = spoken !== undefined && spoken >= UNLOGGED_INPUT_VERSION;
      const prepared = frames.map((frame) => ({
        frame,
        parts: inputParts(JSON.stringify(frame.frame)),
      }));
      // A hostd before protocol 2 logs an `unlogged` frame in full, and passes each part of a long
      // frame to the agent as a line of its own. Refused before anything is written.
      if (!current && prepared.some(({ frame, parts }) => frame.unlogged || parts.length > 1)) {
        throw new Error(
          `this host's hostd speaks protocol ${spoken ?? "unknown"}, which cannot take this input safely; restart it on the current version`,
        );
      }
      for (const { frame, parts } of prepared) {
        for (const part of parts) {
          await this.#host.request("relay.input", {
            sessionId,
            frame: part.data,
            ...(part.encoding === undefined ? {} : { encoding: part.encoding }),
            ...(part.more === true ? { more: true as const } : {}),
            ...(frame.unlogged === true ? { unlogged: true as const } : {}),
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
      session: sessionInfoOf(
        session,
        this.#registry.get(session.harness),
        this.#activityOf(session),
        this.#log.usageTotals(session.id),
      ),
    };
  }

  /** The hint for a session the hub has not seen move since it started, rebuilt from the log. */
  #activityOf(session: SessionRecord): SessionActivity | undefined {
    if (session.status !== "running") return undefined;
    if (!this.#activity.has(session.id)) {
      this.#activity.set(session.id, activityFromLog(this.#db, session.id));
      this.#scheduleActivityExpiry(session.id);
    }
    const state = this.#activity.get(session.id);
    return state === undefined ? undefined : activityOf(state);
  }

  #clearActivityTimer(sessionId: SessionId): void {
    const timer = this.#activityTimers.get(sessionId);
    if (timer === undefined) return;
    clearTimeout(timer);
    this.#activityTimers.delete(sessionId);
  }

  /** Broadcast the hint when a card's timeout passes, because no event will settle that card. */
  #scheduleActivityExpiry(sessionId: SessionId): void {
    this.#clearActivityTimer(sessionId);
    const state = this.#activity.get(sessionId);
    if (state === undefined) return;
    const now = Date.now();
    let next: number | undefined;
    for (const card of state.cards) {
      if (card.expiresAt === undefined || card.expiresAt <= now) continue;
      if (next === undefined || card.expiresAt < next) next = card.expiresAt;
    }
    if (next === undefined) return;
    const timer = setTimeout(
      () => {
        this.#activityTimers.delete(sessionId);
        const held = this.#activity.get(sessionId);
        if (held !== undefined) {
          this.#activity.set(sessionId, pruneActivity(held, Date.now()));
        }
        this.#broadcastSession(sessionId);
        this.#scheduleActivityExpiry(sessionId);
      },
      Math.max(0, next - now),
    );
    timer.unref();
    this.#activityTimers.set(sessionId, timer);
  }

  /**
   * Whether a reported mode is news: it is, unless this hub asked for a different one and has not
   * heard back yet. The request clears when its value arrives, and expires on its own.
   */
  #acceptsMode(sessionId: SessionId, mode: string): boolean {
    const request = this.#modeRequests.get(sessionId);
    if (request === undefined) return true;
    if (request.mode === mode || Date.now() > request.until) {
      this.#modeRequests.delete(sessionId);
      return true;
    }
    return false;
  }

  /** The queue as a client reads it: the whole list, in the order it will be sent. */
  #queueFrame(sessionId: SessionId): HubFrame {
    return {
      type: "queue",
      sessionId,
      items: listQueue(this.#db, sessionId).map(toQueuedMessage),
    };
  }

  /** Told to every follower, because it is rewritten wholesale rather than appended to (G3). */
  #broadcastQueue(sessionId: SessionId): void {
    const frame = this.#queueFrame(sessionId);
    for (const connection of this.#followers.get(sessionId) ?? []) this.#send(connection, frame);
  }

  // The queue ------------------------------------------------------------------------------------

  /**
   * A command the hub answers itself, and `true` when it did. A prompt with a turn in flight is
   * enqueued; `queueEdit` and `queueRemove` edit what is waiting; `queueSteer` takes an item out and
   * sends it now, which is why it needs the harness's `steer` and the other two need nothing.
   */
  async #queued(
    connection: Connection,
    id: number,
    session: SessionRecord,
    harness: Harness,
    command: ClientCommand,
  ): Promise<boolean> {
    switch (command.type) {
      case "prompt": {
        if (session.status !== "running") return false;
        enqueue(this.#db, session.id, {
          text: command.text,
          ...(command.images === undefined ? {} : { images: command.images }),
        });
        touchSession(this.#db, session.id);
        this.#broadcastQueue(session.id);
        this.#send(connection, { type: "ok", id });
        return true;
      }
      case "queueEdit": {
        if (!editQueued(this.#db, session.id, command.id, command.text)) {
          this.#send(connection, errorFrame(id, "not-found", `no queued message ${command.id}`));
          return true;
        }
        this.#broadcastQueue(session.id);
        this.#send(connection, { type: "ok", id });
        return true;
      }
      case "queueRemove": {
        if (!removeQueued(this.#db, session.id, command.id)) {
          this.#send(connection, errorFrame(id, "not-found", `no queued message ${command.id}`));
          return true;
        }
        this.#broadcastQueue(session.id);
        this.#send(connection, { type: "ok", id });
        return true;
      }
      case "queueSteer": {
        // Read it before taking it: `restoreQueued` puts an item back at the head, so refusing a
        // send-now after taking one would reorder a queue whose head was some other message.
        const item = listQueue(this.#db, session.id).find((queued) => queued.id === command.id);
        if (item === undefined) {
          this.#send(connection, errorFrame(id, "not-found", `no queued message ${command.id}`));
          return true;
        }
        if (item.images !== undefined && item.images.length > 0) {
          // A steer carries words. Dropping what the operator pasted is worse than saying no, so
          // the message stays where it is and waits for the turn like it did before.
          this.#send(
            connection,
            errorFrame(id, "unsupported", "send-now carries no images; wait for the turn to end"),
          );
          return true;
        }
        takeQueued(this.#db, session.id, command.id);
        this.#broadcastQueue(session.id);
        // `steer` is the interrupt, and it is the only one: a bare `prompt` written mid-turn is not
        // a steer — pi refuses it while it streams and claude queues it for the next turn, so a
        // send-now sent as a prompt leaves the turn it was meant to interrupt still running.
        const frames = harness.command(
          { type: "steer", text: item.text },
          sessionInfoOf(session, harness),
        );
        if (!Array.isArray(frames)) {
          // Nothing to carry it: put it back rather than lose what the operator typed.
          restoreQueued(this.#db, session.id, item);
          this.#broadcastQueue(session.id);
          this.#send(
            connection,
            errorFrame(id, "unsupported", `${harness.name} has no channel for a steer`),
          );
          return true;
        }
        try {
          await this.#write(session.id, frames);
        } catch (error) {
          // The agent took nothing, so the words go back where they were: the operator typed them
          // once, and losing them here is the one failure that is not recoverable from the log.
          restoreQueued(this.#db, session.id, item);
          this.#broadcastQueue(session.id);
          this.#send(
            connection,
            errorFrame(id, "failed", `the agent refused it: ${String(error)}`),
          );
          return true;
        }
        touchSession(this.#db, session.id);
        this.#send(connection, { type: "ok", id });
        return true;
      }
      default:
        return false;
    }
  }

  /**
   * Send the head of the queue, if there is one. Called when a turn settles: one at a time, in
   * order, and never while the agent is still starting the previous one — the row's status is what
   * says it is running, and a second settle that arrives before it would otherwise send two.
   */
  async #drain(sessionId: SessionId): Promise<void> {
    // One drain at a time per session: a second settle before the agent has said `running` must
    // not take the next message as well and send two as one.
    if (this.#flushing.has(sessionId)) return;
    this.#flushing.add(sessionId);
    try {
      await this.#drainOne(sessionId);
    } finally {
      this.#flushing.delete(sessionId);
    }
  }

  async #drainOne(sessionId: SessionId): Promise<void> {
    const session = getSession(this.#db, sessionId);
    if (session === undefined) return;
    // A turn in flight is what the queue waits for. An agent that errored a turn may still be
    // there, so `error` is tried and the restore path covers a relay that is not. `exited` is not
    // tried at all: the process is gone by definition, and a write it never reads would take the
    // words with it. That case leaves the queue and says so once.
    if (session.status === "running" || session.status === "starting") return;
    if (session.status === "exited") {
      if (!this.#stranded.has(sessionId) && headOfQueue(this.#db, sessionId) !== undefined) {
        this.#stranded.add(sessionId);
        this.#append(sessionId, {
          type: "notice",
          level: "warning",
          message: "the session ended with messages still waiting; they are in its queue",
        });
      }
      return;
    }
    const harness = this.#registry.get(session.harness);
    if (harness === undefined) return;
    const head = headOfQueue(this.#db, sessionId);
    if (head === undefined) return;
    // Out of the queue first: a crash between here and the write loses a message, and can never
    // send one twice (ADR 0029).
    const item = takeQueued(this.#db, sessionId, head.id);
    if (item === undefined) return;
    this.#broadcastQueue(sessionId);
    let frames: CommandFrames | undefined;
    try {
      frames = harness.command(
        {
          type: "prompt",
          text: item.text,
          ...(item.images === undefined ? {} : { images: item.images }),
        },
        sessionInfoOf(session, harness),
      );
    } catch (error) {
      frames = undefined;
      this.#append(sessionId, {
        type: "notice",
        level: "error",
        message: `a queued message could not be sent: ${String(error)}`,
      });
    }
    if (frames === undefined || !Array.isArray(frames)) {
      restoreQueued(this.#db, sessionId, item);
      this.#broadcastQueue(sessionId);
      this.#append(sessionId, {
        type: "notice",
        level: "warning",
        message: `a queued message could not be sent: ${harness.name} has no channel for a prompt`,
      });
      return;
    }
    try {
      await this.#write(sessionId, frames);
      touchSession(this.#db, sessionId);
    } catch (error) {
      restoreQueued(this.#db, sessionId, item);
      this.#broadcastQueue(sessionId);
      this.#append(sessionId, {
        type: "notice",
        level: "error",
        message: `a queued message could not be sent: ${String(error)}`,
      });
    }
  }

  // Deleting from the client ---------------------------------------------------------------------

  /**
   * Delete a session for good. A live agent is stopped first; the host raw log goes next, and the
   * hub row last, so a failed host delete leaves the row and transcript for the operator to retry.
   */
  async #delete(connection: Connection, id: number, session: SessionRecord): Promise<void> {
    const spoken = this.#host.protocolVersion;
    if (spoken === undefined || spoken < RELAY_DELETE_VERSION) {
      this.#send(
        connection,
        errorFrame(
          id,
          "unsupported",
          `this host's hostd speaks protocol ${spoken ?? "unknown"}, which cannot delete a session's raw log; update hostd first`,
        ),
      );
      return;
    }
    if (this.#spawning.has(session.id)) {
      this.#send(
        connection,
        errorFrame(
          id,
          "failed",
          "the session is still starting; try deleting it again in a moment",
        ),
      );
      return;
    }
    this.#deletingSessions.add(session.id);
    try {
      const current = getSession(this.#db, session.id);
      if (current === undefined) {
        this.#send(connection, errorFrame(id, "not-found", `no session ${session.id}`));
        return;
      }
      if (current.status !== "exited") {
        const stopped = await this.#stopAgent(current, "closed before deletion");
        if (!stopped) {
          const after = getSession(this.#db, session.id);
          if (after !== undefined && after.status !== "exited") {
            throw new Error("the session's agent is still being stopped; try deleting again");
          }
        }
      }
      // An exited session may still have a finished driver in the map. Stop it and drop it so no
      // loop can commit after the row is gone.
      const driver = this.#drivers.get(session.id);
      await driver?.stop();
      this.#drivers.delete(session.id);
      // Route the host delete through the current hostd, not an older link kept for the session.
      this.#host.sessionEnded?.(session.id);
      await this.#waitRelayGone(session.id);
      await this.#host.request("relay.delete", { sessionId: session.id }).result;
      deleteSession(this.#db, session.id);
      this.#forgetSession(session.id);
      const removed: HubFrame = { type: "removed", sessionId: session.id };
      for (const client of this.#connections) {
        if (client.welcomed) this.#send(client, removed);
      }
      this.#send(connection, { type: "ok", id });
    } finally {
      this.#deletingSessions.delete(session.id);
    }
  }

  /**
   * Wait for a stopped relay process to finish cleaning up: its `stop` answers when the agent
   * ends, and the relay drops its descriptor a moment later. Deleting before then would see a live
   * descriptor and be refused.
   */
  async #waitRelayGone(sessionId: SessionId): Promise<void> {
    const deadline = Date.now() + 5_000;
    for (;;) {
      const relays = await this.#host.request("relay.list", {}).result;
      if (!relays.some((relay) => relay.sessionId === sessionId)) return;
      if (Date.now() >= deadline) throw new Error(`the relay for ${sessionId} did not exit`);
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }

  /** Drop every in-memory fact about a session whose row is gone. */
  #forgetSession(sessionId: SessionId): void {
    this.#drivers.delete(sessionId);
    this.#activity.delete(sessionId);
    this.#clearActivityTimer(sessionId);
    this.#turnStarted.delete(sessionId);
    this.#options.delete(sessionId);
    this.#discovering.delete(sessionId);
    this.#discoverAgain.delete(sessionId);
    this.#pendingCards.delete(sessionId);
    this.#caughtUp.delete(sessionId);
    this.#flushing.delete(sessionId);
    this.#stranded.delete(sessionId);
    this.#closingSessions.delete(sessionId);
    this.#modeRequests.delete(sessionId);
    this.#writes.delete(sessionId);
    this.#followers.delete(sessionId);
    for (const connection of this.#connections) {
      connection.cursor.delete(sessionId);
      if (connection.visibility?.sessionId === sessionId) delete connection.visibility;
    }
  }

  // Closing from the client -----------------------------------------------------------------------

  /**
   * Stop a session's agent because the operator closed it. Hub-owned: it asks nothing of the
   * harness, and an already exited session is already closed.
   */
  async #close(connection: Connection, id: number, session: SessionRecord): Promise<void> {
    if (session.status === "exited") {
      this.#send(connection, { type: "ok", id });
      return;
    }
    const stopped = await this.#stopAgent(session, "closed from the client");
    if (stopped) await this.#drain(session.id);
    this.#send(connection, { type: "ok", id });
  }

  /**
   * Stop the relay of one session and record why: the driver first so the exit frames are not
   * committed, then the process, then the row and one notice. The transcript, queue and open cards
   * are left as they were. Returns false when another stop is already doing this or the row is
   * already exited.
   */
  async #stopAgent(session: SessionRecord, notice: string): Promise<boolean> {
    const current = getSession(this.#db, session.id);
    if (
      current === undefined ||
      current.status === "exited" ||
      this.#closingSessions.has(session.id)
    ) {
      return false;
    }
    this.#closingSessions.add(session.id);
    try {
      const driver = this.#drivers.get(session.id);
      await driver?.stop();
      try {
        await this.#host.request("relay.stop", { sessionId: session.id }).result;
      } catch (error) {
        if (!isNotFound(error)) {
          // The agent may still be running, so put a driver back on the row left as it was.
          if (driver !== undefined) this.#drivers.set(session.id, this.#startDriver(current));
          throw error;
        }
      }
      this.#drivers.delete(session.id);
      setSessionStatus(this.#db, session.id, "exited");
      this.#activity.delete(session.id);
      this.#turnStarted.delete(session.id);
      this.#clearActivityTimer(session.id);
      this.#host.sessionEnded?.(session.id);
      this.#append(session.id, { type: "notice", level: "info", message: notice });
      this.#broadcastSessionToAll(session.id);
      return true;
    } finally {
      this.#closingSessions.delete(session.id);
    }
  }

  // The cards ------------------------------------------------------------------------------------

  /**
   * The cards a session has raised and not settled, as the set this hub keeps current. The first
   * question about a session reads them back from the log, because a restart empties memory while
   * the agent is still blocked on a card it raised before it (ADR 0030). Every event afterwards keeps
   * the same set current, so it is read once per session per process.
   */
  #cards(sessionId: SessionId): Map<string, OpenCard> {
    const held = this.#pendingCards.get(sessionId);
    if (held !== undefined) return held;
    const cards = openCards(this.#db, sessionId);
    this.#pendingCards.set(sessionId, cards);
    return cards;
  }

  /** Keep the set current from a committed batch: a card raised is added, one settled is dropped. */
  #trackCards(sessionId: SessionId, events: readonly StoredEvent[]): void {
    const cards = this.#cards(sessionId);
    for (const event of events) trackCard(cards, event);
  }

  /** Apply a committed batch to the hint; true when followers need the new one. */
  #updateActivity(sessionId: SessionId, events: readonly StoredEvent[]): boolean {
    const now = Date.now();
    if (!this.#activity.has(sessionId)) {
      const seeded = activityFromLog(this.#db, sessionId);
      this.#activity.set(sessionId, seeded);
      this.#scheduleActivityExpiry(sessionId);
      return activityOf(seeded, now) !== undefined;
    }
    const before = this.#activity.get(sessionId) ?? emptyActivity();
    const beforeVisible = activityOf(before, now);
    const expiredCard = before.cards.some(
      (card) => card.expiresAt !== undefined && card.expiresAt <= now,
    );
    let state = before;
    for (const event of events) state = nextActivity(state, event);
    this.#activity.set(sessionId, state);
    this.#scheduleActivityExpiry(sessionId);
    return expiredCard || !sameActivity(beforeVisible, activityOf(state, now));
  }

  /**
   * Whether a command answers a card this session is waiting on. Anything that is not an answer is
   * not this question's business.
   */
  #answersCard(sessionId: SessionId, command: ClientCommand): boolean {
    if (command.type !== "permission" && command.type !== "answer") return true;
    // A permission settles a permission; a question's answer settles a question. A desk prompt is
    // reported, not answerable, and a mismatched id would travel down the relay to no pending
    // request at all (ADR 0030).
    const kind: CardKind = command.type === "permission" ? "permission" : "question";
    if (isOpen(this.#cards(sessionId), command.id, kind, Date.now())) return true;
    // A session with a driver that has not committed yet is still being re-derived: adoption
    // truncates to the checkpoint and a card can sit past it (ADR 0027), so the answer goes down
    // rather than being refused on evidence the hub does not have yet.
    return this.#drivers.has(sessionId) && !this.#caughtUp.has(sessionId);
  }

  // The idle sweep --------------------------------------------------------------------------------

  /**
   * Stop the agents of sessions nobody wants, and say which. The predicate is `idleForClose`; this
   * only assembles what it needs and then does the one thing "close" can mean here — stop the relay
   * — leaving the row, the transcript and the status behind (ADR 0029).
   */
  async sweepIdle(now: number = Date.now()): Promise<readonly SessionId[]> {
    const windowMs = this.#idleCloseMinutes * 60_000;
    if (windowMs <= 0) return [];
    const stopped: SessionId[] = [];
    for (const session of listSessions(this.#db, MAX_LIST)) {
      const candidate: IdleCandidate = {
        session,
        followers: this.#followers.get(session.id)?.size ?? 0,
        pendingCards: pruneCards(this.#cards(session.id), now).size,
        queued: listQueue(this.#db, session.id).length,
        busy: session.status === "running",
        terminal: this.#registry.get(session.harness)?.capabilities.includes("terminal") === true,
      };
      if (!idleForClose(candidate, now, windowMs)) continue;
      let closed: boolean;
      try {
        closed = await this.#stopAgent(
          session,
          `stopped after ${this.#idleCloseMinutes} minutes with nothing to do`,
        );
      } catch {
        // The host could not stop the relay, so the session stays as it was for the next sweep.
        continue;
      }
      if (!closed) continue;
      this.#notify(session.id, {
        id: session.id,
        title: basename(session.cwd),
        terminal: this.#registry.get(session.harness)?.capabilities.includes("terminal") === true,
        event: { type: "status", status: "exited" },
        previous: session.status,
        idleClosed: true,
      });
      stopped.push(session.id);
    }
    return stopped;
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
 * way to take one is not a chat. `input`, `key` and `resize` are keystrokes and a grid, which only
 * a terminal has. `visibility` is about the connection and the hub answers it itself.
 *
 * Written over the whole union so a new command type fails to compile until it is placed here.
 */
const REQUIRED_CAPABILITY: Record<ClientCommand["type"], Capability | undefined> = {
  prompt: undefined,
  steer: undefined,
  followUp: undefined,
  // The queue is the hub's own state, so editing or dropping an item asks nothing of the agent.
  // Sending one now interrupts the turn, which is exactly what `steer` means (ADR 0029).
  queueEdit: undefined,
  queueRemove: undefined,
  queueSteer: "steer",
  abort: "abort",
  // Closing is the hub's own: it stops the relay every session has, whatever the harness can do.
  close: undefined,
  // Deleting is the hub's own: it stops the relay, deletes its raw log and erases the row.
  delete: undefined,
  permission: "permissions",
  answer: "questions",
  mode: "permissionModes",
  model: "models",
  thinking: "thinkingLevels",
  input: "terminal",
  key: "terminal",
  resize: "terminal",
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
  if (
    fields.command !== undefined &&
    (typeof fields.command !== "string" || fields.command.trim() === "")
  ) {
    return "a spawn's command is a non-empty string";
  }
  for (const [key, max] of [
    ["cols", MAX_GRID_COLS],
    ["rows", MAX_GRID_ROWS],
  ] as const) {
    const value = fields[key];
    if (
      value !== undefined &&
      !(Number.isInteger(value) && (value as number) > 0 && (value as number) <= max)
    ) {
      return `a spawn's ${key} is a whole number from 1 to ${max}`;
    }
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

/**
 * Where the default push key pair lives: beside the hub's database, so an isolated or custom data
 * directory keeps it with the rest of that hub's data.
 */
function defaultVapidFile(db: Database): string {
  const location = db.location();
  if (location === null || location === "" || location === ":memory:") return vapidPath();
  return join(dirname(location), "vapid.json");
}

/** The most a push subscription request may send: a subscription is a few hundred bytes. */
const MAX_PUSH_BODY = 16_384;

/** One JSON object from a request body, or undefined when it is too large or not one. */
async function readJson(request: IncomingMessage): Promise<Record<string, unknown> | undefined> {
  let size = 0;
  const chunks: Buffer[] = [];
  try {
    for await (const chunk of request) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
      size += buffer.length;
      if (size > MAX_PUSH_BODY) return undefined;
      chunks.push(buffer);
    }
    const value: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    return typeof value === "object" && value !== null && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

/** A JSON answer, never cached. */
function respondJson(response: ServerResponse, status: number, value: unknown): void {
  const body = `${JSON.stringify(value)}\n`;
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body),
    "cache-control": "no-store",
  });
  response.end(body);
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

/** Whether the host answered that it does not have something, which for a companion means it lost it. */
function isNotFound(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    (error as { code?: unknown }).code === "not-found"
  );
}

/** A page cursor is a position, not any number: a negative or fractional one is a client's mistake. */
function isCursor(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0;
}

/** Whether a peer is the local machine, which is the only peer `/token` may answer. */
function isLoopback(address: string | undefined): boolean {
  return address === "127.0.0.1" || address === "::1" || address === "::ffff:127.0.0.1";
}
