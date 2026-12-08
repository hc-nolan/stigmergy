/** The environment variables the fake claude companion reads. */
export const FAKE_CLAUDE_ENV = {
  /** Path of a script (../script.ts) to run before the built-in behaviour. */
  script: "FAKE_CLAUDE_SCRIPT",
  /** Path to write `{argv, env}` to at startup. */
  record: "FAKE_CLAUDE_RECORD",
} as const;

/** The CLI session id the fake reports, unless it was resumed (then it is the resumed one). */
export const FAKE_CLAUDE_SESSION = "fake-claude-session";
