/** The environment variables the fake pi reads. */
export const FAKE_PI_ENV = {
  /** Path of a script (../script.ts) to run before the built-in behaviour. */
  script: "FAKE_PI_SCRIPT",
  /** Path to write `{argv, env}` to at startup. */
  record: "FAKE_PI_RECORD",
  /** `1`: `--help` lists no `--mcp-config`, like a pi without the extension that adds it. */
  noMcpFlag: "FAKE_PI_NO_MCP_FLAG",
  /** The thinking level the session starts at: `off`, `low` or `high` (the default). */
  thinking: "FAKE_PI_THINKING",
  /** The `asyncDir` a detached subagent run reports. */
  asyncDir: "FAKE_PI_ASYNC_DIR",
} as const;

/** What `pi --version` prints. */
export const FAKE_PI_VERSION = "0.0.0-fake";
