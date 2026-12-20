// The hub's driver: one per session, and the only writer of that session's events (ADR 0025).
//
// It reads the session's raw log through hostd, hands each chunk to the harness's translator, and
// commits what came out with the offset the translator says is safe — a frame boundary, never the
// middle of a frame. It holds no durable state and no second copy of the transcript: the frames in
// progress live in memory, the position lives on the session row, and a committed batch goes to
// `onCommit` for the server to fan out and is then dropped.

import type {
  HarnessTranslator,
  LivePatch,
  RawChunk,
  SessionId,
  StoredEvent,
} from "@stigmergy-dev/protocol";
import type { EventLog } from "./events.ts";
import type { SessionRecord } from "./sessions.ts";

/**
 * A hostd connection, as far as a driver is concerned: the one operation it uses, with its stream,
 * its result and its cancel. `HostdClient` satisfies this. Dialling hostd — or spawning it — is the
 * server's job, so the driver never learns that a transport exists.
 */
export interface RelayReader {
  request(
    op: "relay.read",
    params: { sessionId: SessionId; after: number; follow?: boolean },
  ): {
    items: AsyncIterable<RawChunk>;
    result: Promise<{ next: number }>;
    cancel(): void;
  };
}

/**
 * What the server subscribes to: every batch the log stored, in order, and whatever the same frames
 * said about the session right now. A chunk can carry a live patch and no events at all — an agent
 * answering what models it offers — which is why this is not the commit listener's event list.
 */
export type CommitListener = (
  sessionId: SessionId,
  events: StoredEvent[],
  live: LivePatch | undefined,
) => void;

/** The `relay.read` a driver has in flight: its stream, its result, and its cancel. */
type PendingRead = ReturnType<RelayReader["request"]>;

export interface DriverOptions {
  /** The row as it stands. Its `rawOffset` is where this driver picks the raw log up. */
  session: SessionRecord;
  log: EventLog;
  relay: RelayReader;
  /** The harness's translator. Its state type is the harness's own and opaque to the hub. */
  translator: HarnessTranslator<unknown>;
  /** Called after each commit that stored something. Never called with an empty batch. */
  onCommit?: CommitListener;
}

export class Driver {
  readonly sessionId: SessionId;
  readonly #log: EventLog;
  readonly #relay: RelayReader;
  readonly #translator: HarnessTranslator<unknown>;
  readonly #onCommit: CommitListener | undefined;
  /**
   * The frame in progress, in the harness's own shape. In memory only: a restart starts from
   * `initial()` and the frames replay rebuild it, exactly as a reindex would (ADR 0023 §5).
   */
  #state: unknown;
  /** The last `safeOffset` committed, which the session row holds once it is committed. */
  #committed: number;
  /** The last `seq` this driver's checkpoint covers, from the session row it started on. */
  #checkpoint: number;
  #reading: PendingRead | undefined;
  #loop: Promise<void> | undefined;
  #stopped = false;
  #failure: Error | undefined;

  constructor(options: DriverOptions) {
    this.sessionId = options.session.id;
    this.#log = options.log;
    this.#relay = options.relay;
    this.#translator = options.translator;
    this.#onCommit = options.onCommit;
    this.#state = options.translator.initial();
    this.#committed = options.session.rawOffset;
    this.#checkpoint = options.session.rawSeq;
  }

  /** Where this driver has translated up to: also the session row's `raw_offset`. */
  get committedOffset(): number {
    return this.#committed;
  }

  /**
   * Why the loop ended, when it was not a normal end — a connection that closed, a `relay.read`
   * hostd refused. Nothing is retried here: re-adopting a session is the server's decision.
   */
  get failure(): Error | undefined {
    return this.#failure;
  }

  /**
   * Read, translate and commit until the stream ends or `stop()`. One loop, no read-ahead: each
   * chunk is committed before the next is awaited (ADR 0025). The promise resolves when the loop
   * ends, whatever ended it; `failure` says whether that was a fault.
   *
   * Before the first read it drops the events this driver is about to produce again. A checkpoint
   * is a pair — an offset and a `seq` — because translation is not finished at every frame boundary:
   * a message still streaming holds the offset at the frame it started on, and the deltas stored
   * past it are re-derived, not doubled (ADR 0027).
   */
  start(): Promise<void> {
    if (this.#loop !== undefined) {
      throw new Error(`the driver for ${this.sessionId} is already started`);
    }
    this.#log.truncate(this.sessionId, this.#checkpoint);
    this.#loop = this.#read();
    return this.#loop;
  }

  /** Resolves when this driver's loop has ended, whether normally or with a failure. */
  get finished(): Promise<void> {
    return this.#loop ?? Promise.resolve();
  }

  /**
   * Stop the loop, cancelling the read in flight, and wait for it to end. Idempotent, and a stop
   * before a start is simply a no-op: it must not leave a driver that never reads.
   */
  stop(): Promise<void> {
    if (this.#loop === undefined) return Promise.resolve();
    this.#stopped = true;
    try {
      this.#reading?.cancel();
    } catch {
      // The connection is already gone, so the read ended with it; there is nothing to cancel.
    }
    return this.#loop;
  }

  async #read(): Promise<void> {
    if (this.#stopped) return;
    try {
      const pending = this.#relay.request("relay.read", {
        sessionId: this.sessionId,
        after: this.#committed,
        follow: true,
      });
      this.#reading = pending;
      for await (const chunk of pending.items) {
        this.#commit(chunk);
        if (this.#stopped) break;
      }
      // A live relay streams until it is cancelled; a finished one ends at its end (ADR 0021).
      await pending.result;
    } catch (error) {
      this.#failure = error instanceof Error ? error : new Error(String(error));
    } finally {
      this.#reading = undefined;
    }
  }

  /** One raw chunk: translate it, and commit the batch if it produced anything to store. */
  #commit(chunk: RawChunk): void {
    const translation = this.#translator.translate(this.#state, chunk);
    this.#state = translation.state;
    // A chunk that only extends a frame still in progress advances nothing, so its translation is
    // held in memory, not committed: the offset is a frame boundary or it does not move. A chunk can
    // carry events while the offset holds — a message streaming — and those are committed against
    // the checkpoint the message started at, so a resume replaces them (ADR 0027).
    const produced = translation.events.length > 0 || (translation.coalesce?.length ?? 0) > 0;
    if (!produced && translation.safeOffset <= this.#committed) {
      // Nothing stored and nowhere to move the checkpoint, because an open message or desk prompt
      // pins it. What the frames said about the session itself is still true right now, and it is
      // the hub's own attach that asks for it mid-turn, so a patch is delivered without a commit:
      // the next replay derives the same patch from the same frames (ADR 0038).
      if (translation.live !== undefined) {
        this.#onCommit?.(this.sessionId, [], translation.live);
      }
      return;
    }
    if (translation.safeOffset < this.#committed) {
      throw new Error(
        `the ${this.sessionId} translator moved its checkpoint backwards: ${translation.safeOffset} < ${this.#committed}`,
      );
    }
    // A `TranslatedEvent` is an `EventEntry`: the `ts` its frame carried goes straight through.
    const stored = this.#log.commit(this.sessionId, translation.events, {
      ...(translation.coalesce === undefined ? {} : { coalesce: translation.coalesce }),
      rawOffset: translation.safeOffset,
    });
    this.#committed = translation.safeOffset;
    // A batch that stored nothing — every event in it was a delta this commit coalesced away, or
    // the chunk carried only a fire-and-forget frame — still has something to say when the frames
    // answered what the agent offers: that is live state, not a transcript line.
    if (stored.length > 0 || translation.live !== undefined) {
      this.#onCommit?.(this.sessionId, stored, translation.live);
    }
  }
}
