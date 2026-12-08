import { type Script, writeScript } from "../script.ts";
import { FAKE_PI_ENV } from "./env.ts";

export { FAKE_PI_ENV, FAKE_PI_VERSION } from "./env.ts";

export interface FakePiOptions {
  script?: Script;
  /** Where the fake writes `{argv, env}` at startup. */
  record?: string;
  /** `--help` without `--mcp-config`. */
  noMcpFlag?: boolean;
  thinking?: "off" | "low" | "high";
  asyncDir?: string;
}

/**
 * The environment entries that set up the fake pi for one spawn. Merge them over an isolation's
 * `env`, which already puts the fake first on `PATH`. A script is written into `dir`.
 */
export function fakePiEnv(dir: string, options: FakePiOptions = {}): Record<string, string> {
  const env: Record<string, string> = {};
  if (options.script) env[FAKE_PI_ENV.script] = writeScript(dir, options.script);
  if (options.record) env[FAKE_PI_ENV.record] = options.record;
  if (options.noMcpFlag) env[FAKE_PI_ENV.noMcpFlag] = "1";
  if (options.thinking) env[FAKE_PI_ENV.thinking] = options.thinking;
  if (options.asyncDir) env[FAKE_PI_ENV.asyncDir] = options.asyncDir;
  return env;
}
