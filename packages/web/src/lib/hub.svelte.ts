// The client's half of the hub's protocol (ADR 0010): one WebSocket, the sessions the hub
// streams, and per open session the events this client has read.
//
// Nothing here caches the transcript the hub keeps. A session's events are only what this client
// has paged in, in `seq` order, and everything it lacks is a page it can ask for again. The cursor
// is a position, not a count: a page reads strictly `seq >` / `seq <`, and a live event is placed
// by `placeEvent` — applied when newer, skipped when this client already has it. A hole between
// two `seq`s is legal and must never be treated as a gap (ADR 0022).

import {
  type ClientCommand,
  type ClientMessage,
  type ClientReply,
  type CommandInfo,
  type EventPage,
  type HarnessInfo,
  type HarnessName,
  type HubFrame,
  type ModelInfo,
  placeEvent,
  type QueuedMessage,
  type SessionId,
  type SessionInfo,
  type StoredEvent,
} from "@stigmergy-dev/protocol";
import { SvelteMap } from "svelte/reactivity";
import { drives } from "./controls.ts";
import type { PushInfo } from "./notifications.ts";

/** How many events one page asks for: a screenful or so, so a long transcript pages back. */
export const PAGE_SIZE = 20;

/** One session's transcript, as far as this client has read it. */
export class Transcript {
  events = $state<StoredEvent[]>([]);
  /** Whether the newest page has been read. */
  read = false;
  /** Events exist before the first one held: scrolling up has somewhere to go. */
  older = $state(false);
  /** The newest `seq` applied: every arriving event is placed against this. */
  last = 0;
  /** Whether this transcript was read from its first event, as a terminal's has to be. */
  fromStart = false;
}

export type Connection = "connecting" | "open" | "closed";

/** What the new-session sheet sends besides the harness and its directory. */
export interface SpawnOptions {
  model?: string;
  /** The command a terminal session runs. Absent: the host user's login shell. */
  command?: string;
  /** The grid a terminal session starts at. */
  cols?: number;
  rows?: number;
}

/** What a session's agent says it offers, as far as this client has heard. */
export interface Options {
  models: ModelInfo[];
  thinkingLevels: string[];
  commands: CommandInfo[];
}

/** The client's stores, and the one connection that fills them. */
export class HubClient {
  connection = $state<Connection>("connecting");
  /** Why the connection is not usable, in the operator's words. */
  error = $state<string | undefined>(undefined);
  /** The last thing the hub refused, if it refused the last thing asked of it. */
  problem = $state<string | undefined>(undefined);
  /** Every session the hub has told this client about, in the order it first did. */
  sessions = $state<SessionInfo[]>([]);
  /** The harnesses this hub may spawn, as the hub learned them from hostd's inventory. */
  harnesses = $state<HarnessInfo[]>([]);
  /** The session on screen, if one is. */
  opened = $state<SessionId | undefined>(undefined);
  /** The sessions kept open as tabs, in the order they were opened. */
  tabs = $state<SessionId[]>([]);
  /** Called when the hub sends a device notification about one of the sessions. */
  onNotify?: (payload: Extract<HubFrame, { type: "notify" }>) => void;

  readonly #transcripts = new SvelteMap<SessionId, Transcript>();
  /**
   * What the operator has typed and the hub is holding, per session. Live state the hub rewrites
   * wholesale, so it arrives whole and replaces what this client had (ADR 0029).
   */
  readonly #queues = new SvelteMap<SessionId, QueuedMessage[]>();
  /**
   * What each session's agent says it offers: its models and this model's thinking levels. Live
   * state like the queue, and empty until the agent answers (ADR 0037).
   */
  readonly #options = new SvelteMap<SessionId, Options>();
  /** What each harness last reported, for the sheet that starts a session before one exists. */
  readonly #models = new SvelteMap<HarnessName, ModelInfo[]>();
  #socket: WebSocket | undefined;
  #tokenValue: string | undefined;
  #ids = 0;
  /** Counts `open` calls, so an earlier call that was waiting on a page does not follow later. */
  #opens = 0;
  /** The newest page being read for a session, shared by any open that needs it. */
  readonly #reading = new Map<SessionId, Promise<void>>();
  /** A full transcript read being replayed for a session, shared by any open that needs it. */
  readonly #readingAll = new Map<SessionId, Promise<void>>();
  /** Sessions being re-read from the first event: live frames would race the replay cursor. */
  readonly #replaying = new Set<SessionId>();
  /** Counts finished follow catch-ups per session, so a pane can reclaim its grid after one. */
  readonly #follows = new SvelteMap<SessionId, number>();
  /**
   * The requests waiting for a reply, by the id this client minted. Held as objects rather than as
   * bare functions so the reply is delivered by a named call, not by invoking whatever the hub's
   * frame happened to look up (CodeQL's unvalidated-dynamic-method-call, and good hygiene either
   * way: the value that answers is the one this side stored).
   */
  readonly #pending = new Map<number, { answer: (reply: ClientReply) => void }>();

  /** How many follow catch-ups this page has finished for a session. */
  followCount(sessionId: SessionId): number {
    return this.#follows.get(sessionId) ?? 0;
  }

  /**
   * What is waiting for the session's turn to end. Empty for a session the hub has said nothing
   * about, which is also true of one with nothing queued.
   */
  queue(sessionId: SessionId): QueuedMessage[] {
    return this.#queues.get(sessionId) ?? [];
  }

  /** The models, levels and commands a session's controls offer. Empty means the agent has not said. */
  options(sessionId: SessionId | undefined): Options {
    const none: Options = { models: [], thinkingLevels: [], commands: [] };
    if (sessionId === undefined) return none;
    return this.#options.get(sessionId) ?? none;
  }

  /**
   * The models a harness offered last time one of its sessions ran, for the new-session sheet. A
   * harness nothing has run yet answers with nothing, and the sheet offers its own default.
   */
  async models(harness: HarnessName): Promise<ModelInfo[]> {
    const reply = await this.#request((id) => ({ type: "models", id, harness }));
    if (reply.type !== "models") {
      this.problem = failed(reply);
      return this.#models.get(harness) ?? [];
    }
    this.#models.set(harness, reply.items);
    return reply.items;
  }

  /** What this client last heard a harness offers: for the sheet, which renders before asking. */
  harnessModels(harness: HarnessName | undefined): ModelInfo[] {
    if (harness === undefined) return [];
    return this.#models.get(harness) ?? [];
  }

  /** The transcript of a session, created empty on first use. */
  transcript(sessionId: SessionId): Transcript {
    const held = this.#transcripts.get(sessionId);
    if (held !== undefined) return held;
    const fresh = new Transcript();
    this.#transcripts.set(sessionId, fresh);
    return fresh;
  }

  /**
   * The token a `hello` must present, from the hub's `/token`. Without sign-in, a page on the hub's
   * machine gets the token itself. With sign-in, a signed-in browser gets 204 and says hello with no
   * token, because its session cookie went with the socket's upgrade; one that is not signed in gets
   * 401 and is sent to sign in, coming back to this page after. The token is never taken from the page's URL: a token
   * in a link lives on in the address bar, the browser's history and every proxy in front of the hub.
   */
  async #token(): Promise<string> {
    if (this.#tokenValue !== undefined) return this.#tokenValue;
    const response = await fetch("/token");
    if (response.status === 204) return "";
    if (response.status === 401) {
      // The hub names where to sign in, which may be another host than this page's.
      const login = (await response.text()).trim() || "/auth/login";
      const next = `${location.pathname}${location.search}`;
      location.assign(`${login}?next=${encodeURIComponent(next)}`);
      throw new Error("Signing in…");
    }
    if (!response.ok) {
      throw new Error(`the hub answered ${response.status} instead of its token`);
    }
    this.#tokenValue = (await response.text()).trim();
    return this.#tokenValue;
  }

  /** An authenticated request to one of the hub's own HTTP routes. */
  async #api(path: string, init: RequestInit = {}): Promise<Response> {
    const token = await this.#token();
    return fetch(path, {
      ...init,
      headers: {
        ...(token === "" ? {} : { authorization: `Bearer ${token}` }),
        ...(init.body === undefined ? {} : { "content-type": "application/json" }),
      },
    });
  }

  /** The hub's push key and the devices registered for notifications. */
  async pushInfo(): Promise<PushInfo | undefined> {
    try {
      const response = await this.#api("/api/push");
      if (!response.ok) return undefined;
      return (await response.json()) as PushInfo;
    } catch {
      return undefined;
    }
  }

  async registerPush(subscription: unknown, label: string): Promise<void> {
    const response = await this.#api("/api/push/subscribe", {
      method: "POST",
      body: JSON.stringify({ subscription, label }),
    });
    if (!response.ok) {
      throw new Error(`the hub refused the push subscription (${response.status})`);
    }
  }

  async unregisterPush(endpoint: string): Promise<void> {
    const response = await this.#api("/api/push/unsubscribe", {
      method: "POST",
      body: JSON.stringify({ endpoint }),
    });
    if (!response.ok) {
      throw new Error(`the hub refused to remove the push subscription (${response.status})`);
    }
  }

  /** Read the hub's token, open its socket, and say hello. The snapshot follows as frames. */
  async connect(): Promise<void> {
    try {
      const token = await this.#token();
      const scheme = location.protocol === "https:" ? "wss" : "ws";
      const socket = new WebSocket(`${scheme}://${location.host}/ws`);
      this.#socket = socket;
      socket.addEventListener("message", (event) => this.#receive(String(event.data)));
      socket.addEventListener("close", () => {
        this.connection = "closed";
        this.error ??= "The hub closed the connection.";
        this.#socket = undefined;
        // Nothing will answer a request in flight once the socket is gone, so settle them here.
        // A caller that awaited one gets a refusal it can show (a composer that was sending stops
        // sending) instead of a promise that never resolves.
        const waiting = [...this.#pending.entries()];
        this.#pending.clear();
        for (const [id, entry] of waiting) {
          entry.answer({
            type: "error",
            id,
            error: { code: "failed", message: "the hub closed the connection" },
          });
        }
      });
      await new Promise<void>((resolve, reject) => {
        socket.addEventListener("open", () => resolve(), { once: true });
        socket.addEventListener("error", () => reject(new Error("the hub's socket refused")), {
          once: true,
        });
      });
      // The hub answers a good hello with the session snapshot, not with a reply: there is no
      // separate "welcome" frame, so the connection is open once the token is sent and the first
      // `session` frame (or an `error` naming the token) says which way it went.
      socket.send(JSON.stringify({ type: "hello", token }));
      this.connection = "open";
    } catch (caught) {
      this.connection = "closed";
      this.error = describe(caught);
    }
  }

  /**
   * Show a session, adding a tab if it is not open yet. The newest page is read once; switching
   * back to a parked tab only follows from the newest event this client already has.
   */
  async open(sessionId: SessionId): Promise<void> {
    if (this.opened === sessionId) return;
    const previous = this.opened;
    this.opened = sessionId;
    this.#opens += 1;
    const opens = this.#opens;
    this.problem = undefined;
    // Stop streaming the previous tab. A parked tab keeps its state, but an answer that arrives
    // while it is parked should still count as unread.
    if (previous !== undefined) {
      void this.#request((id) => ({ type: "unfollow", id, sessionId: previous }));
    }
    if (!this.tabs.includes(sessionId)) this.tabs.push(sessionId);
    const transcript = this.transcript(sessionId);
    const session = this.sessions.find((held) => held.id === sessionId);
    // A terminal is replayed from its first event: its screen is every byte before it, so the tail
    // page would draw only the last screenful. A tab that was tail-read before its row arrived is
    // re-read here, even if the row itself arrived while another tab was in front.
    if (session !== undefined && drives(session.capabilities, "terminal")) {
      await this.#readFromStartAfterAll(sessionId, transcript);
    } else {
      await this.#readTail(sessionId, transcript);
    }
    // Another open ran while this page was in flight: that call owns the view now, even if it is
    // this same session again.
    if (this.opened !== sessionId || this.#opens !== opens) return;
    // Follow from the newest event we already have, so the hub sends only what arrived while this
    // tab was parked.
    const followed = await this.#request((id) => ({
      type: "follow",
      id,
      sessionId,
      after: transcript.last,
    }));
    if (followed.type === "error") {
      this.problem = failed(followed);
    } else {
      this.#follows.set(sessionId, (this.#follows.get(sessionId) ?? 0) + 1);
      await this.syncVisibility();
    }
  }

  /**
   * Tell the hub whether the session on screen is visible and focused, so it keeps notifications
   * quiet while the operator is looking. Called when the page changes and when the session opens.
   */
  async syncVisibility(): Promise<void> {
    const sessionId = this.opened;
    if (sessionId === undefined || typeof document === "undefined") return;
    if (this.#socket === undefined || this.#socket.readyState !== WebSocket.OPEN) return;
    await this.#request((id) => ({
      type: "command",
      id,
      sessionId,
      command: {
        type: "visibility",
        visible: document.visibilityState === "visible",
        focused: document.hasFocus(),
      },
    }));
  }

  /** Read a terminal's whole transcript from the first event, then follow from its newest. */
  async #readAll(sessionId: SessionId, transcript: Transcript): Promise<void> {
    if (transcript.read && transcript.fromStart) return;
    let pending = this.#readingAll.get(sessionId);
    if (pending === undefined) {
      pending = (async () => {
        // A tail page may still be on its way; let it land before replacing it with the replay.
        await this.#reading.get(sessionId);
        if (transcript.read && !transcript.fromStart) {
          transcript.events = [];
          transcript.last = 0;
          transcript.read = false;
          transcript.older = false;
        }
        transcript.fromStart = true;
        let cursor = 0;
        let target: number | undefined;
        for (;;) {
          const reply = await this.#request((id) => ({
            type: "events",
            id,
            query: { sessionId, after: cursor, limit: PAGE_SIZE },
          }));
          if (reply.type !== "page") {
            this.problem = failed(reply);
            return;
          }
          const page = reply.page;
          target ??= page.tail;
          for (const event of page.events) {
            if (placeEvent(transcript.last, event.seq) === "apply") {
              transcript.last = event.seq;
              this.#insert(transcript, event);
            }
          }
          const newest = page.events.at(-1)?.seq ?? cursor;
          if (!page.newer || newest <= cursor || newest >= target) {
            transcript.last = Math.max(transcript.last, target);
            transcript.older = false;
            transcript.read = true;
            break;
          }
          cursor = newest;
        }
      })().finally(() => {
        this.#readingAll.delete(sessionId);
      });
      this.#readingAll.set(sessionId, pending);
    }
    await pending;
  }

  /**
   * A session opened before its row arrived was read as a chat's tail. Once the row says it is a
   * terminal, throw that away and read the whole transcript from the first event instead.
   */
  async #readFromStartAfterAll(sessionId: SessionId, transcript: Transcript): Promise<void> {
    if (transcript.fromStart) return;
    transcript.fromStart = true;
    this.#replaying.add(sessionId);
    try {
      // Stop live delivery first: a live `event` frame would raise the cursor past the replay
      // pages and make them look already held.
      await this.#request((id) => ({ type: "unfollow", id, sessionId }));
      await this.#reading.get(sessionId);
      transcript.events = [];
      transcript.last = 0;
      transcript.read = false;
      transcript.older = false;
      await this.#readAll(sessionId, transcript);
    } finally {
      this.#replaying.delete(sessionId);
    }
    if (this.opened !== sessionId) return;
    const followed = await this.#request((id) => ({
      type: "follow",
      id,
      sessionId,
      after: transcript.last,
    }));
    if (followed.type === "error") this.problem = failed(followed);
    else this.#follows.set(sessionId, (this.#follows.get(sessionId) ?? 0) + 1);
  }

  /** Read a session's newest page once; another open waiting on it shares the same request. */
  async #readTail(sessionId: SessionId, transcript: Transcript): Promise<void> {
    if (transcript.read) return;
    let pending = this.#reading.get(sessionId);
    if (pending === undefined) {
      pending = (async () => {
        const reply = await this.#request((id) => ({
          type: "events",
          id,
          query: { sessionId, limit: PAGE_SIZE },
        }));
        if (reply.type === "page") this.#applyTail(transcript, reply.page);
        else this.problem = failed(reply);
      })().finally(() => {
        this.#reading.delete(sessionId);
      });
      this.#reading.set(sessionId, pending);
    }
    await pending;
  }

  /**
   * Hide the session in front and stop following it, keeping its tab open. Used by the phone's back
   * button.
   */
  async park(): Promise<void> {
    const sessionId = this.opened;
    if (sessionId === undefined) return;
    this.opened = undefined;
    this.problem = undefined;
    await this.#request((id) => ({ type: "unfollow", id, sessionId }));
  }

  /**
   * Close a tab: the session keeps running on the hub, this page stops keeping it. Closing the
   * tab in front falls back to the newest tab left.
   */
  async closeTab(sessionId: SessionId): Promise<void> {
    const wasOpened = this.opened === sessionId;
    this.tabs = this.tabs.filter((held) => held !== sessionId);
    if (!wasOpened) return;
    const next = this.tabs.at(-1);
    if (next !== undefined) {
      // Not through `opened = undefined`: that would hide the panes for a frame on a phone, and
      // an open the operator started meanwhile would be replaced. `open` sets the next tab in
      // front at once and unfollows this one because it is still `opened` when it is called.
      await this.open(next);
      return;
    }
    this.opened = undefined;
    await this.#request((id) => ({ type: "unfollow", id, sessionId }));
  }

  /**
   * One page back: the events before the oldest this client holds, prepended. Nothing overlaps —
   * the log answers strictly `seq < first` — and the caller keeps the scroll position.
   */
  async older(sessionId: SessionId): Promise<void> {
    const transcript = this.transcript(sessionId);
    const first = transcript.events[0]?.seq;
    if (first === undefined || !transcript.older) return;
    const reply = await this.#request((id) => ({
      type: "events",
      id,
      query: { sessionId, before: first, limit: PAGE_SIZE },
    }));
    if (reply.type !== "page") {
      this.problem = failed(reply);
      return;
    }
    transcript.older = reply.page.older;
    transcript.events = [
      ...reply.page.events.filter((event) => event.seq < first),
      ...transcript.events,
    ];
  }

  /** Send a command to a session. `true` means the hub took it, not that the agent carried it out. */
  async command(sessionId: SessionId, command: ClientCommand): Promise<boolean> {
    const reply = await this.#request((id) => ({ type: "command", id, sessionId, command }));
    if (reply.type === "ok") {
      this.problem = undefined;
      return true;
    }
    this.problem = failed(reply);
    return false;
  }

  /** Ask the hub to start a session, and resolve with the session id it minted. */
  async spawn(harness: HarnessName, cwd: string, options: SpawnOptions = {}): Promise<SessionId> {
    const { model, command, cols, rows } = options;
    const reply = await this.#request((id) => ({
      type: "spawn",
      id,
      harness,
      cwd,
      ...(model === undefined || model === "" ? {} : { model }),
      ...(command === undefined || command === "" ? {} : { command }),
      ...(cols === undefined ? {} : { cols }),
      ...(rows === undefined ? {} : { rows }),
    }));
    if (reply.type === "spawned") {
      this.problem = undefined;
      return reply.sessionId;
    }
    this.problem = failed(reply);
    throw new Error(this.problem);
  }

  /**
   * Edit, drop or send now. `true` means the hub took it: a send-now is answered when the frame is
   * written to the agent, not when the agent acts on it (ADR 0010).
   */
  queueCommand(
    sessionId: SessionId,
    command: Extract<ClientCommand, { type: "queueEdit" | "queueRemove" | "queueSteer" }>,
  ): Promise<boolean> {
    return this.command(sessionId, command);
  }

  /** One message, one reply, matched by the id this client minted on this connection. */
  #request(build: (id: number) => ClientMessage): Promise<ClientReply> {
    const socket = this.#socket;
    if (socket === undefined || socket.readyState !== WebSocket.OPEN) {
      return Promise.resolve({
        type: "error",
        id: 0,
        error: { code: "failed", message: "this page is not connected to the hub" },
      });
    }
    this.#ids += 1;
    const id = this.#ids;
    const message = build(id);
    const reply = new Promise<ClientReply>((answer) => this.#pending.set(id, { answer }));
    socket.send(JSON.stringify(message));
    return reply;
  }

  #receive(text: string): void {
    let frame: HubFrame;
    try {
      frame = JSON.parse(text) as HubFrame;
    } catch {
      // Not a frame this client can read. There is no id to answer and nothing to show.
      return;
    }
    switch (frame.type) {
      case "session": {
        this.#upsert(frame.session);
        return;
      }
      case "removed": {
        this.#remove(frame.sessionId);
        return;
      }
      case "event": {
        this.#place(frame.sessionId, frame.event);
        return;
      }
      case "queue": {
        this.#queues.set(frame.sessionId, frame.items);
        return;
      }
      case "harnesses": {
        this.harnesses = frame.items;
        return;
      }
      case "options": {
        this.#options.set(frame.sessionId, {
          models: frame.models,
          thinkingLevels: frame.thinkingLevels,
          commands: frame.commands,
        });
        return;
      }
      case "notify": {
        this.onNotify?.(frame);
        return;
      }
      case "page":
      case "ok":
      case "spawned":
      case "models":
      case "error": {
        const waiting = this.#pending.get(frame.id);
        if (waiting !== undefined) {
          this.#pending.delete(frame.id);
          waiting.answer(frame);
          return;
        }
        // No request is waiting for this one. A refusal of the `hello` carries id 0 and is the
        // only error that arrives that way: the token was wrong and the hub is closing.
        if (frame.type === "error") this.error = frame.error.message;
        return;
      }
      default:
        // A frame this build does not know: the transcript is unaffected and nothing is owed.
        return;
    }
  }

  /** A session's row whole, replacing the one this client held for it. */
  #upsert(session: SessionInfo): void {
    const index = this.sessions.findIndex((held) => held.id === session.id);
    if (index < 0) this.sessions.push(session);
    else this.sessions[index] = session;
    if (session.id === this.opened && drives(session.capabilities, "terminal")) {
      const transcript = this.#transcripts.get(session.id);
      if (transcript !== undefined && !transcript.fromStart) {
        void this.#readFromStartAfterAll(session.id, transcript);
      }
    }
  }

  /** Drop a deleted session from the list, its tab and everything this client cached for it. */
  #remove(sessionId: SessionId): void {
    this.sessions = this.sessions.filter((held) => held.id !== sessionId);
    this.tabs = this.tabs.filter((held) => held !== sessionId);
    this.#transcripts.delete(sessionId);
    this.#queues.delete(sessionId);
    this.#options.delete(sessionId);
    this.#reading.delete(sessionId);
    this.#readingAll.delete(sessionId);
    this.#replaying.delete(sessionId);
    this.#follows.delete(sessionId);
    if (this.opened !== sessionId) return;
    this.opened = undefined;
    const next = this.tabs.at(-1);
    if (next !== undefined) void this.open(next);
  }

  /** One live event, placed against the newest `seq` this client has applied. */
  #place(sessionId: SessionId, event: StoredEvent): void {
    // While a session is re-read from its first event, the pages are the truth: any frame still
    // in flight from the old follow is already in the log the replay reads.
    if (this.#replaying.has(sessionId)) return;
    const transcript = this.transcript(sessionId);
    // A page and the follow may overlap, and coalescing leaves legal holes: the only question is
    // whether this `seq` is newer than what is held (ADR 0022).
    if (placeEvent(transcript.last, event.seq) === "skip") return;
    transcript.last = event.seq;
    this.#insert(transcript, event);
  }

  /** The newest page: the tail page's last `seq` is the cursor a follow starts after. */
  #applyTail(transcript: Transcript, page: EventPage): void {
    for (const event of page.events) this.#insert(transcript, event);
    transcript.last = page.tail;
    transcript.older = page.older;
    transcript.read = true;
  }

  /** Hold one event, dropping the deltas it replaces (ADR 0017). */
  #insert(transcript: Transcript, event: StoredEvent): void {
    if (event.type === "message") {
      // The turn's deltas were in the client for as long as the message had not landed; now that
      // it has, they are the same content twice, so they go.
      const events = transcript.events;
      for (let index = events.length - 1; index >= 0; index -= 1) {
        const held = events[index];
        if (
          held !== undefined &&
          (held.type === "delta" || held.type === "thinking") &&
          held.messageId === event.id
        ) {
          events.splice(index, 1);
        }
      }
    }
    transcript.events.push(event);
  }
}

function failed(reply: ClientReply): string {
  return reply.type === "error" ? reply.error.message : "the hub did not answer that";
}

function describe(caught: unknown): string {
  return caught instanceof Error ? caught.message : String(caught);
}
