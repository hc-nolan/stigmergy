// Where a skill's expansion lives: the CLI's own transcript, read on a deadline (ADR 0032).
//
// A slash command's expanded `SKILL.md` never reaches the SDK's stream — the CLI writes it to the
// session transcript as an `isMeta` record whose parent is the prompt that invoked it. So the
// companion holds its own output behind this read for at most `SKILL_WAIT_MS`: an expansion that
// lands after the answer would misreport the order of what the model read, and a lookup that never
// resolves would stall the deltas, thinking and tool cards queued behind it.
//
// This is the one file the companion reads outside its own process, and the reason is that only the
// CLI knows where it put it. A miss is silence: no frame, nothing invented.

import { type FileHandle, open, readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

type Json = Record<string, unknown>;

/** How long the companion waits for a skill's expansion to reach the transcript. */
export const SKILL_WAIT_MS = 2_000;
const SKILL_POLL_MS = 100;
/** A transcript tail big enough for the newest records, including a long SKILL.md. */
const TRANSCRIPT_TAIL_BYTES = 2 * 1024 * 1024;

/** Finds the expanded body of a skill invocation; a test replaces it with a fixture. */
export type SkillLookup = (
  sessionId: string,
  cwd: string,
  recordUuid: string,
) => Promise<string | undefined>;

/** The CLI's transcript dir for a cwd: every non-alphanumeric character becomes `-`. */
export function claudeProjectDir(cwd: string): string {
  return cwd.replace(/[^a-zA-Z0-9]/g, "-");
}

/** The CLI's projects root: its own config dir, or the default under the home directory. */
export function claudeProjectsRoot(env: NodeJS.ProcessEnv = process.env): string {
  if (env.CLAUDE_PROJECTS_DIR) return env.CLAUDE_PROJECTS_DIR;
  return join(env.CLAUDE_CONFIG_DIR ?? join(env.HOME ?? homedir(), ".claude"), "projects");
}

function blocksText(content: unknown[], separator: string): string {
  return content
    .map((block) => ((block as Json)?.type === "text" ? String((block as Json).text ?? "") : ""))
    .filter((part) => part.length > 0)
    .join(separator);
}

/** The skill a replayed prompt invoked (`<command-name>/name</command-name>`), if any. */
export function invokedSkill(message: unknown): string | undefined {
  const content = (message as Json | undefined)?.content;
  const text =
    typeof content === "string" ? content : Array.isArray(content) ? blocksText(content, "\n") : "";
  return /<command-name>\/?([^<\s]+)<\/command-name>/.exec(text)?.[1];
}

/** The `isMeta` child of record `uuid` in a transcript tail: the expanded skill text. */
export function findSkillExpansion(tail: string, uuid: string): string | undefined {
  for (const line of tail.split("\n").reverse()) {
    if (!line.includes(uuid)) continue;
    let record: Json;
    try {
      record = JSON.parse(line) as Json;
    } catch {
      continue;
    }
    if (record.parentUuid !== uuid || record.isMeta !== true) continue;
    const content = (record.message as Json | undefined)?.content;
    const text =
      typeof content === "string"
        ? content
        : Array.isArray(content)
          ? blocksText(content, "\n\n")
          : "";
    return text.length > 0 ? text : undefined;
  }
  return undefined;
}

async function readTail(file: string, bytes: number): Promise<string | undefined> {
  let handle: FileHandle | undefined;
  try {
    handle = await open(file, "r");
  } catch {
    return undefined;
  }
  try {
    const { size } = await handle.stat();
    const start = Math.max(0, size - bytes);
    const buffer = Buffer.alloc(size - start);
    await handle.read(buffer, 0, buffer.length, start);
    return buffer.toString("utf8");
  } finally {
    await handle.close();
  }
}

async function isFile(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isFile();
  } catch {
    return false;
  }
}

async function transcriptFile(
  root: string,
  cwd: string,
  sessionId: string,
): Promise<string | undefined> {
  const name = `${sessionId}.jsonl`;
  const direct = join(root, claudeProjectDir(cwd), name);
  if (await isFile(direct)) return direct;
  // A long or symlinked cwd is named differently: find the session by its file name.
  let dirs: string[];
  try {
    dirs = await readdir(root);
  } catch {
    return undefined;
  }
  for (const dir of dirs) {
    const candidate = join(root, dir, name);
    if (await isFile(candidate)) return candidate;
  }
  return undefined;
}

/** Poll the session transcript, bounded, for the expansion the CLI writes next to the command. */
export async function transcriptSkillExpansion(
  sessionId: string,
  cwd: string,
  uuid: string,
  root: string = claudeProjectsRoot(),
  waitMs: number = SKILL_WAIT_MS,
): Promise<string | undefined> {
  const deadline = Date.now() + waitMs;
  let file: string | undefined;
  for (;;) {
    file ??= await transcriptFile(root, cwd, sessionId);
    if (file !== undefined) {
      const tail = await readTail(file, TRANSCRIPT_TAIL_BYTES);
      const text = tail === undefined ? undefined : findSkillExpansion(tail, uuid);
      if (text !== undefined) return text;
    }
    if (Date.now() >= deadline) return undefined;
    await new Promise((done) => setTimeout(done, SKILL_POLL_MS));
  }
}
