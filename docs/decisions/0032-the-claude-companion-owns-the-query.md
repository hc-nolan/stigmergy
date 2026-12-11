# 0032. The claude harness's companion owns the query

Status: proposed · 2026-12-10 · M2, slice 2

## Context

M2's first work package is claude to parity: the host companion ported from v0.1's
`src/claude-host.ts` — the SDK query owner, permission settle-before-resolve, the skill-expansion wait
cap — plus the translator and the mode two-writer guard from `src/adapters/claude.ts`. Today
`packages/harnesses/claude` is a package with an empty `export {}` and nothing else, while three
things around it have already landed and constrain the shape:

- The protocol and hostd already carry a companion: `RelaySpec.companion {name, hash}`,
  `companion.install` (chunked, base64, hash-checked over the whole bundle, stored as
  `companions/<name>-<hash>.mjs`), and `#spawn` prefixing `process.execPath <bundle>` to the argv when
  a spec names one. Nothing in the hub installs one yet, and no harness declares one.
- `packages/testing/src/fake-claude` already fixes the companion's frame vocabulary for tests:
  in `prompt`, `permission_response`, `request {interrupt, setModel, setPermissionMode, models,
  commands, context, limits}`; out the SDK's own records, `turn_start`/`agent_settled`,
  `permission_request`/`permission_settled`, `response {id, ok, result|error}` and `host_exit`.
  `fakeClaudeCompanion()` even builds a bundle to install. Whatever the real companion emits, the fake
  and the translator agree with it or all three change together.
- pi's translator is a **pure function of the raw log** with ids minted from record offsets where a
  frame carries none (ADR 0023, 0024), and a checkpoint that stays where the translator cannot mint the
  same ids again (ADR 0027).

What forces a companion at all: the SDK's `query()` belongs to the process that created it. The hub
restarts routinely — a deploy, an adoption, M1's own exit check ("restart the hub mid-turn and the
turn continues"). An agent loop living on the hub would end the turn on every one of those, and no
reindex can recover what never reached the log. Under the relay it cannot happen: the relay already
owns an agent's stdio, detaches, outlives the hub, and fills the raw log from both directions.

Two claude facts decide where the work splits, and neither is true of pi. There is no host screen to
prompt on — headless claude opens no dialog a person at that machine must answer — so this harness has
no `desk-prompt` at all. And its permission mode has **two writers**: the client's `mode` command and
the CLI itself (`system/init` for what it really started in, `system/status` for a change made behind
the client's back, by a plan switch or an org policy).

## Decision

**Two halves in one package, sharing nothing with pi.** `packages/harnesses/claude/src/hub/`
(`harness.ts`, `translate.ts`, and whatever frame state it needs) and `src/host/` (the companion).
Nothing is imported across harnesses but `@stigmergy-dev/protocol` (G8).

**The companion is a process shaped like an agent, so nothing above it learns a new word.** It speaks
JSON lines on stdin and stdout, both directions, and those lines are the raw log's records. The relay
does not distinguish a harness from a companion; `spawn()` returns the companion's own argv
(`--cwd`, `--mode`, `--model`, `--resume [--fork]`, `--mcp-config`) and hostd puts the installed bundle
in front of it. Adoption, reindex, `relay.read`, the exit record, `stop` and SIGTERM therefore work
untouched, and the fake's frames are the contract both sides are tested against.

**The hub installs the bundle before it spawns, and installs nothing for a running session.** The
bundle's content hash is its version: the hub hashes the file it ships, `companion.install`s it in
chunks, and names `{name: "claude", hash}` in the spec. hostd's `not-found` is the honest failure.
An installed bundle is immutable — a rebuild is a new file under a new hash — and pruning only removes
one that no live relay's argv names. A running session keeps the companion it started with (G7).

**The companion owns the query, and the first prompt goes straight in.** `start()` creates the query
with streaming input, partial messages, the permission mode, the model, resume/fork, the MCP config as
a **path** (the SDK's `mcpServers` option becomes an inline `--mcp-config '<json>'`, which prints the
bearer token in `ps`) and the append-system-prompt text. A prompt is pushed into the input stream
immediately: in streaming-input mode `system/init` — with the session id — arrives only after the CLI
holds a user record, so gating the first prompt on init is a deadlock that costs the first turn its
whole timeout. Frames before init carry an empty `session_id`, which the CLI accepts.

**A permission is settled before it is resolved, and exactly one frame records the settlement.** The
`canUseTool` closure is stored, `permission_request` is emitted, and the SDK promise stays pending.
Settling emits `permission_settled` (`allow` / `allow-always` / `deny` / `cancelled` / `aborted`)
_first_, then resolves the promise, so a client attaching afterwards drops a card nothing waits on.
Every path settles: the operator's answer, an SDK-side abort on the request's own signal, an interrupt,
a shutdown, and `host_exit`. The translator turns the companion's `permission_settled` into
`permission-resolved` and takes the card's id from the frame — the companion's own uuid, in the raw
log, so a reindex reproduces it. The `in` frame of an answer is the request, not the outcome: a card
whose settlement never arrived stays open, which is the truth about it. The companion settles only ids
it raised, so a `permission-resolved` always answers a card that existed — what the hub may not yet
know is that it did, in the one-commit window ADR 0030 records, where an answer is forwarded rather
than refused.

**The turn is the companion's report.** It emits `turn_start` when a prompt goes down and
`agent_settled` when the turn ends — including on a `result`, which is the CLI's own end-of-turn
record. That is the same vocabulary pi uses, so the relay's busy flag, unread and the idle sweep need
nothing new, and a companion that ends without settling leaves a session the sweep can see is still
busy.

**A skill's expansion is waited for at most two seconds, and never after the answer.** A skill's
expanded `SKILL.md` never reaches the stream — it is an `isMeta` child record in the CLI's transcript —
so on a replayed prompt that invoked one of the skills `system/init` listed, the companion reads a
2 MB tail of the transcript, polling every 100 ms with a 2 s deadline. The lookup is a promise in the
output queue, not a blocking await: one that never resolves must cost its own slot and nothing else,
or the deltas, thinking and tool cards behind it stall too. A miss ships no `skill` frame at all — a
skill landing after the answer would misreport the order of what the model read. The transcript path
is the CLI's config dir (`CLAUDE_PROJECTS_DIR`, else `CLAUDE_CONFIG_DIR`, else `~/.claude/projects`),
a fact the companion owns because it launched that CLI.

**Frames the hub cannot bridge are reported, and nothing is invented.** Every one of these is a row a
reader can see, never a guess:

| Frame                                           | What the transcript gets                                                            |
| ----------------------------------------------- | ----------------------------------------------------------------------------------- |
| `host_error`                                    | `notice` error — the SDK missing, auth failing, the query throwing                  |
| a `request` answered `{ok: false}`              | `notice` warning — a control this build asked for and did not get                   |
| an SDK record type the translator does not know | one `notice`, id `claude-unbridged:<type>`, naming it; the raw log keeps the record |
| `host_exit` with no `result` and no stop        | `notice` warning — the agent ended without finishing its turn                       |
| `host_exit` otherwise, and the exit record      | nothing; the relay's own `exit` record already says the process ended               |

A record the translator does not understand is never mapped to a `message`, a `tool` or a
`permission-resolved`. The raw log holds it, a reindex produces the same notice, and G13 is satisfied
by saying so rather than by drawing something plausible.

**The deferred-builtins line is this harness's to say.** With tool search on, the CLI defers `Agent`,
`AskUserQuestion` and `ListAgents` behind `ToolSearch` without listing them as deferred, so the model
concludes it cannot spawn a subagent and works around it with a background shell. The append-system
prompt says they exist and how to load one; the memory prompt joins it only when the session actually
has the MCP config.

**The dependency a session needs is the Agent SDK, not the CLI.** `claude --version` proves a CLI is
installed; the companion needs the **SDK**, which runs its own vendored CLI, so a host with the CLI and
no SDK cannot run a claude session and one with the SDK but no CLI can. Detecting that honestly needs a
probe that resolves a package, and hostd's inventory takes one argv per harness with a resolution base
the hub does not choose. So for M2 the companion reports the missing SDK itself: a spawn that cannot
load it emits `host_error` naming the package and exits, and the hub turns that into the first and only
line of the session — a session that fails in one visible sentence rather than a turn that dies in the
middle. A pre-spawn refusal needs the probe, and the probe belongs with the recipe that installs the SDK
(§ Put to you, 1).

## What it locks in

- A host changes when the companion's bytes change, and at no other time. Hub-side claude work — the
  translator, the command mapping, the capability list — is a hub deploy that touches no host (G6, G7).
- The fake companion's frame vocabulary is the contract. A new frame type is a `packages/testing`
  change in the same pull request as the companion and translator that use it.
- The companion holds no durable state: no queue, no card list, no session table. What it keeps in
  memory is one turn's output order — the out-queue a skill lookup can hold — and it dies with the
  process. Anything durable is the hub's, and anything the hub must know is a frame.
- The one file the companion reads outside its own process is the CLI's transcript, only when a skill
  was invoked, only inside the deadline, and a miss is silence.
- Claude declares the capabilities its frames prove. Nothing is declared because another harness has
  it, and the card shapes are the protocol's existing `permission` and `question` events.

Rejected: **keeping the query on the hub** (v0.1's original arrangement, and the reason a console
restart ended a turn); **a companion protocol of its own** (a second vocabulary for the same
problem — the relay, the raw log and the translator would each learn it); **a second relay kind or a
new host operation for companions** (G5: `companion` on the spec plus `companion.install` is
enough); **translating an unknown SDK record into an approximate event** (a transcript that guesses is
worth less than one that says "the harness reported something this build cannot show").

## Put to you

These are the choices this record does not settle. Each is stated with the recommendation the
implementation would follow.

**1. Where the SDK comes from.** The companion cannot be one file with no dependency but the SDK it
exists to drive.

- _Recommended:_ the SDK is a **host tool**, installed by a recipe and resolved at runtime. Small
  bundle, the hash still means exactly the code the hub installed, and the recipe architecture (M3)
  already exists to install a thing on a host — including the probe that turns "no SDK here" into a
  refusal at spawn instead of a `host_error` on the first one.
- Bundled into the companion: hermetic and the hash covers everything, but the SDK is large, its own
  dynamic imports are not guaranteed to survive bundling, and a rebundle is a new hash for every SDK
  bump.
- External from the companion's install directory: still needs an `npm install` per companion version
  on the host, and then the hash describes less than what runs.

**2. Reconciling the mode's two writers.** `SessionEvent` has no mode event, so today a CLI-side mode
change reaches nothing and the chip can show a mode the session has left.

- _Recommended:_ a `{type: "mode", mode}` event, emitted from the frames that carry one; the hub sets
  `SessionInfo.mode` from it unless a mode request is in flight, cleared when the requested value
  arrives or a bounded timeout passes (v0.1's guard, moved to the hub because the translator is pure
  and cannot hold it).
- Companion-side only: the companion emits a mode frame only for values the CLI changed by itself.
  Cheaper, but the CLI's report of what it actually started in disappears, and a policy change is
  invisible.
- Client-side: the chip ignores the hub until its own tap is confirmed. Honest locally and wrong
  everywhere else — a second client never learns.

**3. Whether the question card arrives here.** ADR 0031 deferred it to this harness on purpose.
claude's `AskUserQuestion` goes through `canUseTool`, so the card can be raised — but how an answer
gets back to the CLI (an `updatedInput` carrying the answers, or a denial carrying the refusal) is
unverified, and getting it wrong tells the model something the operator did not say.

- _Recommended:_ a bounded spike first — one fake, one real session — and bridge it if the answer
  channel holds. `questions` stays undeclared until then, which is the honest state rather than a card
  that cannot be answered.
- Or: leave `questions` undriven here too and build the card with the first harness whose channel is
  proven, exactly as ADR 0031 argued.

**4. Which capabilities claude declares.** `steer`, `followUp`, `images` and `subagents` are each
plausible for streaming input and none is proven by a frame yet. The recommendation is to declare
only what a frame shows — permissions, permissionModes, models, abort, resume, fork, slashCommands,
usageLimits, and the rest once there is a frame to point at.
