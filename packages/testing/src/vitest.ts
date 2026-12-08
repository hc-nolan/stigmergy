import { onTestFinished } from "vitest";
import { type Isolation, isolate } from "./isolation.ts";

/**
 * An isolation for the current test, cleaned up when the test finishes, pass or fail. For one
 * shared by a whole file, call `isolate()` in `beforeAll` and its `cleanup` in `afterAll`.
 */
export function useIsolation(): Isolation {
  const isolation = isolate();
  onTestFinished(() => isolation.cleanup());
  return isolation;
}
