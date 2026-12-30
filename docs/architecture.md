# Architecture

Stigmergy is a hub you talk to and a small agent you install on each of your machines. The hub owns
the transcript, the UI, the slots (harness, forge, tracker) and the memory graph. The host owns
nothing but the agent processes it can see and the filesystem it can reach. This document describes
that split, the data it keeps, and the interfaces between the parts.

Read [north-star.md](north-star.md) first for what the product is. Decision records for the choices
below live in [decisions/](decisions/).

## Shape

```
phone/desktop ──HTTPS/WS──► HUB ───────────────────────────────────────────────┐
                            ├─ web (Svelte, static build)                     │
                            ├─ api + ws (auth, routes, cursors)               │
                            ├─ sessions  (queue, cards, unread, idle-close)   │
                            ├─ harness/<name>/hub   raw frames → wire events  │
                            ├─ eventlog  (SQLite + FTS5)  ◄── L2              │
                            ├─ memory    (graph, L1/L0, MCP endpoint)         │
                            ├─ forge/<name>, tracker/<name>                   │
                            ├─ recipes   (catalog, per-host install state)    │
                            └─ hosts     (ssh transport, hostd install)       │
                                 │ ssh: -L to hostd, -R back to hub MCP        │
                 ┌───────────────┴──────────────┐                              │
              HOST "desk"                     HOST "laptop"     (the hub can   │
              hostd (bundled, versioned)      hostd             also be a host)┘
              ├─ relay per session ─ raw log on disk
              │    └─ harness/<name>/host companion (if the harness needs one) ─► agent
              ├─ fs read/watch, exec (streamed), inventory
```

### What runs where

| Concern                                                            | Host (hostd + relay)  | Hub                    |
| ------------------------------------------------------------------ | --------------------- | ---------------------- |
| Agent process, its stdin/stdout                                    | ✓ (the relay owns it) |                        |
| Raw frame log, byte-offset cursor                                  | ✓ disk, append-only   |                        |
| Harness host companion (only if the harness needs in-process code) | ✓ pushed by the hub   |                        |
| Translating raw frames to wire events                              |                       | ✓ `harness/<name>/hub` |
| Normalized event log, search, cursors                              |                       | ✓                      |
| Queue, cards, unread, idle clock, naming                           |                       | ✓                      |
| Forge, tracker, memory, recipes catalog                            |                       | ✓                      |
| fs/exec/inventory operations                                       | ✓                     | calls them             |

So most changes — UI, translation, cards, any slot — are a **hub deploy only**. A host changes only
when the relay, hostd or a harness's host companion changes, and installing that is automatic (§3).

## hostd: the fixed basic operations

Small, boring and versioned. Slots and recipes build on these; they never add operations. If a
harness, forge, tracker or recipe wants a new host operation, the design is wrong — raise it.

- `relay.spawn {sessionId, argv, env, cwd}` · `relay.list` · `relay.stop {id}` · `relay.delete {id}` · `relay.input {id, frame}`
  `relay.delete` removes a stopped session's raw log and relay log plus stale descriptor and socket
  files; it refuses while a relay is alive and treats missing files as success (ADR 0049).
- `relay.read {id, after: offset} → stream of raw records + offsets`, following live once caught up.
  A record is one line of the raw log (§6): a frame in either direction, or the agent's exit.
- `fs.read`, `fs.list`, `fs.watch` (any absolute path; a host with `exec` is a shell, so
  scoping would be theatre — ADR 0021)
- `exec {argv, cwd, env} → streamed stdout/stderr + exit code`, used by recipes and harness probes
- `inventory → {os, arch, harnesses, tools: {node, python, git…}, roots}` (roots advisory).
  hostd knows no harness by
  name: the hub sends the probes it wants run (each harness's `detect` says what to probe), so
  `harnesses` is an open map rather than a list compiled into hostd.
- `companion.install {name, hash, bundle}` — store a harness companion bundle keyed by its hash

## Installing and updating hostd

hostd is bundled to one `.mjs` file, and that file's content hash **is** its version.

1. The hub connects over ssh and runs `~/.local/share/stigmergy/hostd-<hash>.mjs --version`, or finds
   it missing.
2. On a mismatch it copies the bundle over the same ssh connection and starts it under a systemd user
   unit (`stigmergy-hostd@<hash>`), or with `nohup` where systemd is absent.
3. The previous hostd keeps running while it still has live relays, and exits once it has none.
   Relays outlive the process that spawned them, so a unit that stops its whole control group would
   take running sessions with it.
4. Each relay records the protocol version it speaks. The hub supports **the current and the previous
   protocol version**, so a running session never has to restart because the hub moved. The hub
   reaches a relay only through hostd's `relay.*` operations, so there is one versioned protocol:
   hostd's.

Requirements on a host: ssh, Node 26, and whatever harnesses it should run (recipes can install
them).

## Transport and identity

- The hub reaches hostd by `ssh -L` to a loopback port, or by a direct `url` for a host on a trusted
  network. Tunnels are supervised and reopened; `BatchMode` keeps a missing key from hanging a deploy.
  ssh checks the host key against its configured `known_hosts` and refuses an unknown or changed key,
  and restricts the key exchange to a hybrid post-quantum one ([0045](decisions/0045-ssh-host-verification.md)).
- **An agent reaches the hub's memory MCP** through `ssh -R` on the same connection, so a remote
  agent sees `STIGMERGY_MCP_URL=http://127.0.0.1:<port>/mcp` with a per-session token.
- **Session id = `<host>:<uuid>`, minted by the hub at spawn** and stored in the relay descriptor. It
  is stable across hub and host restarts, and nothing durable is keyed off a harness's own id. The
  harness's session id (`agentSessionId`) is an attribute, used for resume and for linking
  transcripts.

## Data model

SQLite on the hub. A sketch, not a migration:

```sql
host      (name PK, transport, url, hostd_hash, last_seen, inventory JSON)
repo      (id PK, host, path, remote_url, forge, default_branch)
work_item (id PK, repo_id, branch, ticket_ref, pr_ref, title, state, created_at, updated_at)
session   (id PK "<host>:<uuid>", host, harness, cwd, repo_id, work_item_id NULL,
           agent_session_id, model, status, raw_offset, created_at, ended_at, unread, …)
event     (session_id, seq, ts, kind, payload JSON, PRIMARY KEY(session_id, seq))
event_fts (FTS5 over the text of message/delta-coalesced/tool args+results/notice/raw)
```

- **`event` is the transcript, and it is never trimmed.** No in-memory ring, no history fill, no
  re-fetch from the agent. A client pages older events on scroll instead of receiving thousands at
  attach. The one route that removes a whole session's transcript is an explicit operator `delete`,
  which removes the row, events, search entries, queue and host raw log (ADR 0049).
- Streaming deltas are kept for live followers and **coalesced into their final `message` when that
  message ends** for storage and search — not at turn end, because a turn with a tool call in it
  finishes several messages (ADR 0024). The deltas go in the same transaction as the message that
  replaces them, so the only compaction loses nothing.
- **Work items are derived, never entered.** The branch comes from `git` in the session's cwd. A
  ticket comes from the branch name or a ticket key in the first prompt, through the tracker's
  `parseRef`. A pull request comes from the forge by branch. A session with none of these is simply
  not linked to a work item.
- Durable state lives here or on disk next to the relay, never only in memory. Live state that is
  rewritten wholesale (queue, cards) is broadcast and snapshotted per attach, not appended to events.
- The hub mints session ids; nothing durable is keyed by a harness's or a host's local id.

## The transcript and the cursor

**One call:** `events(sessionId, after: seq, limit) → [event…]`, then live. It serves every case:

| Need                        | Mechanism                                       |
| --------------------------- | ----------------------------------------------- |
| First attach                | the tail page: `events(limit)`                  |
| Reattach                    | `events(after: lastSeq)`                        |
| Scroll back                 | `events(before: firstSeq, limit)`               |
| Stored conversation preview | the same table, imported once (below)           |
| Hub restart or adopt        | the hub resumes `relay.read(after: raw_offset)` |
| A session on a remote host  | still one buffer: the hub's                     |

**Raw to normalized.** The relay appends every frame **in both directions** to `<id>.raw.jsonl` and
serves it by byte offset. Each line is a record `{dir: "in" | "out" | "err", ts, data}`, and the relay
appends an `exit` record when the agent ends. `relay.input` is logged before it is written to the
agent, because operator input (a prompt the translator echoes as a user message, a permission or
question answer, a mode switch) would otherwise reach the agent and nowhere else, and a reindex would
lose it. The one exception is a terminal's keystrokes: a frame sent `unlogged` is recorded as a stub
with its time and length and no bytes, because nothing is translated from it and it can hold a
password ([ADR 0042](decisions/0042-the-pty-harness.md)). A terminal's output is logged like any
other frame. The hub's `harness/<name>/hub` translator turns raw
frames into wire events and records `raw_offset` alongside them; after a restart, translation resumes
exactly where it stopped.

Because the raw log is kept and translation is a pure function of it, **a translator fix can
re-derive a session's events** (`stigmergy reindex <session>`).

**History from before Stigmergy.** Each harness module can `import(jsonlPath)` its own stored
conversations into the event log. This backfills memory, and it is how the drawer lists stored
conversations.

**Rules that hold regardless of harness:**

- Attach the reader before awaiting open.
- Cap and chunk unbounded payloads on the sender.
- One live process per conversation: resume first looks for a live session, then an attached bridge,
  and only then spawns.
- Prompt echo stays a translator concern.

## Slots

A slot is something you would reasonably swap for an alternative. Everything else is core.

| Slot    | Chosen per                                            | Today                   | Next           |
| ------- | ----------------------------------------------------- | ----------------------- | -------------- |
| harness | session (several installed per host)                  | pi, claude              | opencode       |
| forge   | repo (inferred from the remote URL host, overridable) | github, onedev          | forgejo, gitea |
| tracker | repo or project (config)                              | github-issues, hyperfix | —              |

### Harness

A _harness_ is what wraps a model into an agent: the loop, tools, context and permissions. Pi, Claude
Code and OpenCode are harnesses. Stigmergy sits one level up, as a meta-harness: it spawns harnesses,
owns their stdio, translates what they emit and answers what they ask, but it never runs the loop.

In the repo, a harness is a folder with up to three parts. Beyond `@stigmergy-dev/protocol` they share
no code: parity is that harness's own job, and no base class is imposed on them.

```
packages/harnesses/claude/
  hub/       translator, command mapping, capability list, transcript import, memory-prompt injection
  host/      optional companion bundled for hostd (the claude SDK host process). pi has none.
  recipes/   how to install/update this harness and where its skills/MCP/config live (§8)
```

The contract is deliberately thin:

```ts
interface Harness {
  name: "pi" | "claude" | "opencode";
  capabilities: Capability[]; // drives which UI controls show, nothing else
  companion?: HarnessCompanion; // the bundle the hub installs on the host before a spawn
  detect(inv: Inventory): { installed: boolean; version?: string };
  spawn(req: SpawnRequest, ctx: SpawnContext): RelaySpec; // argv/env/cwd/companion for relay.spawn
  translator(session: SessionInfo): Translator; // raw frame → wire events
  command(cmd: ClientCommand, session: SessionInfo): RawFrame[] | Unsupported;
  discover?(session: SessionInfo): RawFrame[] | Unsupported; // what the agent offers: models, levels, commands
  importTranscript?(path: string): AsyncIterable<WireEvent>;
  listStored?(host: HostOps, cwd?: string): Promise<StoredConversation[]>;
  memoryPrompt(ctx: SpawnContext): Injection; // how §9's standing instruction gets in
}

type Capability =
  | "steer"
  | "followUp"
  | "abort"
  | "permissions"
  | "permissionModes"
  | "questions"
  | "models"
  | "thinkingLevels"
  | "fork"
  | "resume"
  | "slashCommands"
  | "images"
  | "subagents"
  | "usageLimits";
```

- **The client never checks a harness's name.** It checks capabilities, and anything without the
  capability is shown as "reported, not answerable".
- `pty` (a raw terminal) fills the harness slot too, though it wraps no model: it is simply a harness
  with almost no capabilities.
- Attaching to an agent already running in a terminal is a spawn mode (`attach`), not a separate kind
  of adapter.

### Forge

```ts
interface Forge {
  name: string;
  matches(remoteUrl: string): boolean;
  auth: { kind: "token" | "cli"; describe(): string };
  pullRequests(
    repo: RepoRef,
    q?: { branch?: string; state?: "open" | "all" },
  ): Promise<PullRequest[]>;
  builds(repo: RepoRef, q?: { ref?: string; limit?: number }): Promise<Build[]>; // CI runs
  deploys?(repo: RepoRef): Promise<Build[]>;
  merge(pr: PullRequestRef, opts: { method?: "squash" | "merge" | "rebase" }): Promise<MergeResult>;
  urls: { pr(ref): string; build(ref): string; commit(repo, sha): string };
}
```

`PullRequest` carries `ciState`, `mergeable` (`true | false | "unknown"`), `target`, `draft` and
`autoMerge`. A forge's own quirks stay inside its package: nothing above it learns them.

### Tracker

```ts
interface Tracker {
  name: string;
  parseRef(text: string): TicketRef[]; // "ABC-14", "#123", "owner/repo#123"
  get(ref: TicketRef): Promise<Ticket>; // title, status, statusCategory, labels, url
  setStatus?(ref: TicketRef, category: "open" | "active" | "done"): Promise<void>;
  comment?(ref: TicketRef, body: string): Promise<void>;
  queue?(): Promise<Ticket[]>; // what's next, for the desk
}
```

## Config recipes

The aim is to stop logging into each machine to pull and install things, not to describe and enforce a
host's desired state.

- **Catalog** (`~/.config/stigmergy/recipes/*.yaml` on the hub): one entry per skill, MCP server,
  extension, repo, harness or runtime. Each entry has `check`, `install` and `update` commands, plus
  per-harness variants where they differ:

  ```yaml
  id: my-extension
  kind: extension
  harnesses: [pi]
  check:   "git -C ~/src/my-extension rev-parse HEAD"
  remote:  "git ls-remote https://example.com/my-extension HEAD"   # 'behind' = check ≠ remote
  install: ["git clone https://example.com/my-extension ~/src/my-extension", "pi install ~/src/my-extension"]
  update:  ["git -C ~/src/my-extension pull --ff-only", "pi update --extensions"]
  ---
  id: my-mcp
  kind: mcp
  harnesses:
    claude: { install: "claude mcp add --scope user my-mcp …", check: "claude mcp get my-mcp" }
    pi:     { install: "…writes pi's MCP config entry…" }
  ```

- **Per host:** a checklist of catalog entries chosen for that host, each shown as `missing`,
  `installed` or `behind`, or `unknown` before a check has run or when one never exited. Three
  actions — `install`, `update`, `update all` — run through hostd `exec` and stream their output into
  the UI like a job. There is no planner, no diffing and no rollback.
- A harness's `recipes/` supplies its own install entry and its config locations, so a skill entry can
  say "skill" once and get linked into each harness's skill directory.

## Memory

### Why this shape

Searching an immutable raw log with SQL and full-text search matches or beats purpose-built memory
systems at a fraction of the cost, and the gap widens with stronger models, because they write better
queries. Pre-extracting facts loses information by guessing future queries. Curated memory is
therefore **derived views that make searching the log cheaper**: L0 a hot cache in context, L1 an index
one hop from the log, L2 the log itself. Summarising sessions afterwards ("dreaming") helps weaker
models and is neutral for the strongest.

That is right for **recall**, where the question tells you what to search for. It misses **transfer**:
a trap found in one task that applies to an unrelated one. An agent will not think to search for a
Python-version quirk while "adding retry to the uploader". So L1 is not only an index for speed; it
also holds knowledge that is **brought to the agent by context**, not fetched by query.

### The layers

**L2: the event log** (§5). Lossless and cross-harness, because every harness is already translated
into one vocabulary: a pi session can search what a claude session did. Retrieval tools:

- `sessions_search {query, repo?, harness?, since?}` — full-text, returns hits with session and seq
- `sessions_read {session, after?, before?, limit}`
- `sessions_query {sql}` — read-only, against **stable views** (`v_sessions`, `v_messages`,
  `v_tools`, `v_work_items`) rather than the raw tables, so the schema can change underneath

**L1: the graph.** Two node types, both linked back to the session that produced them:

|         | Procedure                                           | Finding                                                                                                |
| ------- | --------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| Is      | how to do something                                 | something true that was expensive to establish                                                         |
| Fields  | title, trigger ("when you need to…"), steps, verify | claim, how it was established, **conditions**, implications ("don't use M for this")                   |
| Example | how to time the test suite per file                 | "`x` silently copies in Python ≥ 3.12, so mutating the result does nothing", conditions `python>=3.12` |

Edges: `FROM_SESSION {session, seqFrom, seqTo}`, `APPLIES_TO → repo | path glob | package | tool`,
`SUPERSEDES`, `DEPENDS_ON`, `ABOUT → work_item`.

**What qualifies.** Record a memory only when all three hold:

1. **Expensive to rediscover.** It took several steps of reasoning, a dead end or a bisect. A docs
   lookup does not qualify.
2. **True until a named condition changes.** "Tests take 9 s" fails this: it is a fact the log can
   answer on demand.
3. **Likely to matter beyond this task.** It is a technique or a trap someone will hit again.

A finding must list its conditions. A finding with none is either rare universal knowledge or a sign
that the agent has not thought about when it stops being true.

**L0: the injected index.** At spawn, the hub builds a short block for the harness's `memoryPrompt`:
the titles and triggers — never bodies — of the procedures and findings whose `APPLIES_TO` and
conditions match this session (repo, host inventory versions, harness). They are ranked by use and
successful feedback, with a hard cap of a few hundred tokens.

### Write and feedback

- `procedure_record` / `finding_record`. The hub fills in `FROM_SESSION` itself, so an agent cannot
  get provenance wrong. Both tools search for similar memories first and return near-duplicates, so
  the agent can extend or supersede instead of adding a copy. Deleting a session removes its
  `FROM_SESSION` edges; the procedures and findings themselves survive (ADR 0049).
- `memory_feedback {id, outcome: worked | failed | outdated, note?}`. Usage and outcomes drive L0
  ranking; `outdated` or repeated `failed` mark a memory stale or superseded. Memories are never
  edited in place: a fix is a new node that `SUPERSEDES` the old one.
- **Staleness is checkable.** When a host's inventory changes (a Python or library version), findings
  whose conditions no longer hold are flagged `stale` instead of quietly misleading.
- **Beyond L0.** The hub watches tool events; the first time a session touches a path or package that
  a finding `APPLIES_TO`, it adds a short `notice` naming the finding, through that harness's notice
  path (an injected message, or a note on a tool result where the harness has no other channel).
- **Optional consolidation.** After a session ends, a cheap model can read it and propose memories the
  agent did not record, as drafts to confirm on the desk. Off by default; it is worth it only for
  weaker and local models.

### Teaching every session

One standing instruction, injected by each harness's `memoryPrompt` in its own way. In substance:

> Before working something out from scratch, or when stuck, search memory and prior sessions. After
> solving something non-obvious, record it if it passes the three-part test. Give feedback on any
> memory you used.

It names only tools the session actually has: an instruction promising tooling the session lacks is
worse than none.

### Safety

- **Secrets.** Tool output contains them. Redact at write time into `event` (known token formats,
  `*_KEY=`/`*_TOKEN=` assignments, and the hub's own credentials verbatim), and keep the raw log on
  the host only. `sessions_*` default to the session's repo; `scope: "all"` is an explicit argument.
  The hub does this in `packages/hub/src/redact.ts`, before an event is stored or indexed, so the log
  and its search index never hold one.
- **Credentials.** Each agent gets a per-session MCP token, never the console's.
- **Measurement.** Every memory tool call is in L2 anyway. The desk can show whether sessions
  retrieve, what they retrieve, and whether feedback is positive; a small eval set drawn from real
  sessions comes later.

## Desk and office

Both are queries over the data above, not new stores.

- **Desk:** work items, sorted by "needs you" (an open permission or question card, an unread answer,
  a failed build on its pull request, a memory draft awaiting confirmation), then by decision shape
  (yes/no → options → read-and-decide). Session chat is a drill-in.
- **Office:** a live, hands-off view of active sessions — current tool, activity stream, rhythm.
  Watchers (loop detection, empty-turn warning) add `notice` events that surface here.

## Client

- Svelte, with a small set of stores: `sessions`, `events` (per session, cursor-paged), `workItems`,
  `hosts`, `cards`.
- Capability-driven controls. Harness-specific rendering lives in a renderer registry keyed by event
  kind and tool shape, **never by harness name**.
- A raw terminal (xterm.js) for pty sessions, an inspector rail, and a mobile-first layout with a wide
  variant at 1500px.
- Component tests for pure logic, plus Playwright e2e against **fake harnesses** at 390×844 and 1500+
  widths. Nothing in the suite drives a real agent.

## Repo, build and CI

**Layout** (pnpm workspaces):

```
packages/
  protocol/          wire vocabulary + hostd/relay protocol, versioned
  hub/               server, sessions, eventlog, hosts, recipes, watchers
  hostd/             host daemon + relay (bundled to one .mjs)
  memory/            L1 graph, L0 builder, MCP endpoint
  web/               Svelte client
  harnesses/{pi,claude,pty,opencode}/
  forges/{github,onedev,forgejo}/
  trackers/{github-issues,hyperfix}/
  testing/           fake harnesses, fake hostd, fixtures
```

**Build.** hostd and each harness's `host/` companion are bundled to single files whose content hash
is their version (§3), and the hash is computed by whoever ships them rather than written into a file
name ([0033](decisions/0033-a-bundle-keeps-its-build-name.md)): `pnpm build:hostd` writes
`packages/hostd/dist/hostd.mjs` and `pnpm build:companions` writes
`packages/harnesses/claude/dist/claude.mjs`. The hub installs hostd under `hostd-<hash>.mjs` and a
companion under `companions/claude-<hash>.mjs`. The web is a static build served by the hub. The hub
ships as an npm package (`@stigmergy-dev/cli`, bin `stigmergy`) plus a tarball. Workspace packages are
scoped `@stigmergy-dev/*`.

**CI** (GitHub Actions) runs on every pull request and on `main`: typecheck, lint, unit tests, e2e
(Playwright against the fakes, in a fresh container as a user with no Stigmergy config), a denylist
check for personal paths, and CodeQL. Secret scanning and push protection are on at the repository
level. Releases are signed annotated tags; a deployment pins a tag and verifies its signature
([0046](decisions/0046-signed-release-tags.md)). When packages are published, they come from a
tagged release with npm provenance; hostd and companion bundles are shipped by the hub by
content hash.

**CD.** A deployment pins a release version and runs one job; hosts follow on their own (§3). Nobody
pulls inside a checkout that must stay pristine.

**Auth.** Token, plus generic OIDC; "sign in with GitHub" later. A hub reachable by anyone other than
its operator requires an allowlist.
