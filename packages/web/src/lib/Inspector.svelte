<script lang="ts">
// The session's facts beside its transcript: where it runs, what it runs, and what is waiting on
// it. Every line is a field of the session row or the queue the hub sends, or the newest context
// reading and whole-log usage totals; a field nobody reported is left out rather than guessed.
// Nothing here looks at the harness's name to decide what to show, so a harness this client has
// never heard of gets the same rail.
import type { QueuedMessage, SessionInfo, SessionUsage } from "@stigmergy-dev/protocol";
import { dollars, tokens } from "./format.ts";

let {
  session,
  queued,
  context,
}: {
  session: SessionInfo;
  queued: readonly QueuedMessage[];
  context?: { used: number; window: number } | undefined;
} = $props();

interface Fact {
  key: string;
  label: string;
  value: string;
  /** Shown in the monospace face, for paths and ids someone may copy. */
  code?: boolean;
  /** An epoch-ms value, rendered as a `<time>` so the exact instant stays readable. */
  at?: number;
  title?: string;
}

/** A session's whole-log token totals, in the words the transcript's usage row uses. */
function totalTokens(total: SessionUsage): string | undefined {
  const parts: string[] = [];
  if (total.input !== undefined) parts.push(`in ${tokens(total.input)}`);
  if (total.output !== undefined) parts.push(`out ${tokens(total.output)}`);
  if (total.cacheRead !== undefined) parts.push(`cache ${tokens(total.cacheRead)} read`);
  if (total.cacheWrite !== undefined) parts.push(`${tokens(total.cacheWrite)} written`);
  return parts.length === 0 ? undefined : parts.join(" · ");
}

/** The status line: what the hub says the session is doing, loudest first. */
const status = $derived.by(() => {
  if (session.waiting === true) return "waiting for you";
  if (session.busy) return "working";
  if (session.background !== undefined && session.background > 0) {
    return session.background === 1
      ? "1 subagent still working"
      : `${session.background} subagents still working`;
  }
  return session.status;
});

function when(ms: number): string {
  return new Date(ms).toLocaleString();
}

const facts = $derived.by(() => {
  const usageTokens = session.usage === undefined ? undefined : totalTokens(session.usage);
  const all: (Fact | undefined)[] = [
    { key: "host", label: "host", value: session.host },
    { key: "harness", label: "harness", value: session.harness },
    { key: "cwd", label: "directory", value: session.cwd, code: true },
    session.branch === undefined
      ? undefined
      : { key: "branch", label: "branch", value: session.branch, code: true },
    session.model === undefined
      ? undefined
      : { key: "model", label: "model", value: session.model, code: true },
    session.thinkingLevel === undefined
      ? undefined
      : { key: "thinking", label: "thinking", value: session.thinkingLevel },
    session.mode === undefined ? undefined : { key: "mode", label: "mode", value: session.mode },
    session.command === undefined
      ? undefined
      : { key: "command", label: "command", value: session.command, code: true },
    usageTokens === undefined ? undefined : { key: "usage", label: "usage", value: usageTokens },
    session.usage?.costUsd === undefined
      ? undefined
      : {
          key: "cost",
          label: "session cost",
          value: `est. ${dollars(session.usage.costUsd)}`,
          title: "Estimated from the usage the agent reported, not a bill",
        },
    context === undefined
      ? undefined
      : {
          key: "context",
          label: "context",
          value: `${tokens(context.used)} of ${tokens(context.window)}`,
        },
    {
      key: "queue",
      label: "queue",
      value:
        queued.length === 0
          ? "empty"
          : queued.length === 1
            ? "1 message waiting"
            : `${queued.length} messages waiting`,
    },
    {
      key: "started",
      label: "started",
      value: when(session.createdAt),
      at: session.createdAt,
    },
    session.busySince === undefined
      ? undefined
      : {
          key: "busy-since",
          label: "turn began",
          value: when(session.busySince),
          at: session.busySince,
        },
    session.idleSince === undefined || session.busy
      ? undefined
      : {
          key: "idle-since",
          label: "last turn ended",
          value: when(session.idleSince),
          at: session.idleSince,
        },
    session.resumedFrom === undefined
      ? undefined
      : { key: "resumed-from", label: "resumed from", value: session.resumedFrom, code: true },
    session.forkedFrom === undefined
      ? undefined
      : { key: "forked-from", label: "forked from", value: session.forkedFrom, code: true },
    session.agentSessionId === undefined
      ? undefined
      : {
          key: "agent-session",
          label: "agent session",
          value: session.agentSessionId,
          code: true,
        },
    session.pid === undefined
      ? undefined
      : { key: "pid", label: "process", value: String(session.pid), code: true },
    { key: "session", label: "session id", value: session.id, code: true },
  ];
  return all.filter((fact): fact is Fact => fact !== undefined);
});
</script>

<section class="inspector" data-testid="inspector" aria-label="Session details">
  <p class="status" data-testid="inspector-status" data-status={session.status}>{status}</p>
  {#if session.activity !== undefined}
    <p class="activity" data-testid="inspector-activity">{session.activity.label}</p>
  {/if}
  <dl>
    {#each facts as fact (fact.key)}
      <dt>{fact.label}</dt>
      <dd data-fact={fact.key} title={fact.title}>
        {#if fact.at !== undefined}
          <time datetime={new Date(fact.at).toISOString()}>{fact.value}</time>
        {:else if fact.code}
          <code>{fact.value}</code>
        {:else}
          {fact.value}
        {/if}
      </dd>
    {/each}
  </dl>
</section>

<style>
  .inspector {
    display: flex;
    flex-direction: column;
    gap: 0.5rem;
    padding: 0.75rem;
    font-size: 0.8rem;
    min-width: 0;
  }

  .status {
    margin: 0;
    font-weight: 600;
  }

  .status[data-status="error"] {
    color: var(--error);
  }

  .activity {
    margin: 0;
    color: var(--quiet);
    overflow-wrap: anywhere;
  }

  dl {
    display: grid;
    grid-template-columns: max-content minmax(0, 1fr);
    gap: 0.3rem 0.75rem;
    margin: 0;
  }

  dt {
    color: var(--quiet);
  }

  dd {
    margin: 0;
    min-width: 0;
    overflow-wrap: anywhere;
  }

  code {
    font-family: var(--mono);
    font-size: 0.75rem;
  }
</style>
