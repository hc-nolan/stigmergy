import { expect, test } from "@playwright/test";
import { overflow, watch } from "./support.ts";

// A terminal session end to end: the hub spawns the pty harness and its companion on the fake host,
// the companion runs util-linux `script` over a shell, and the page draws the output in xterm.js.

test("runs a terminal, types into it, and shows the same screen again after a reload", async ({
  page,
}, testInfo) => {
  test.skip(testInfo.project.name === "phone", "the spawn leaks a row into the shared hub");
  const problems = watch(page);

  await page.goto("/");
  await page.getByTestId("new-session").click();
  const form = page.getByTestId("new-session-form");
  await form.getByTestId("harness-picker").selectOption("pty");
  await form.getByTestId("cwd-input").fill(process.cwd());
  await form.getByTestId("command-input").fill("sh");
  await form.getByTestId("spawn-button").click();

  await expect(page.getByTestId("terminal-pane")).toBeVisible();
  const terminal = page.getByTestId("terminal");
  await terminal.click();
  await page.keyboard.type("echo terminal-$((20+22))\r");
  await expect(terminal).toContainText("terminal-42", { timeout: 10_000 });

  /** Ask the shell for its grid, wrapped in a token so the output is found among the prompt. */
  async function measure(token: string): Promise<{ rows: number; cols: number }> {
    await page.keyboard.type(`echo ${token}$(stty size)end\r`);
    const line = new RegExp(`${token}(\\d+) (\\d+)end`);
    await expect(terminal).toContainText(line, { timeout: 10_000 });
    const match = line.exec((await terminal.textContent()) ?? "");
    return { rows: Number(match?.[1]), cols: Number(match?.[2]) };
  }
  const wide = await measure("wide");

  // A reload at the desk starts from nothing but the hub's log: the screen is replayed from the
  // first event.
  await page.reload();
  const openTerminal = async (): Promise<void> => {
    await page.getByTestId("session-row").filter({ hasText: "pty" }).click();
    await expect(page.getByTestId("terminal-pane")).toBeVisible();
    await expect(page.getByTestId("terminal")).toContainText("terminal-42");
  };
  await openTerminal();

  // The same session at a phone's width: the page does not scroll sideways, a resize reaches the
  // pty, and a reload there replays the same screen again.
  await page.setViewportSize({ width: 390, height: 844 });
  expect(await overflow(page), "the terminal on a phone").toBeLessThanOrEqual(0);
  const phoneTerminal = page.getByTestId("terminal");
  await phoneTerminal.click();
  const phone = await measure("phone");
  expect(phone.cols).toBeLessThan(wide.cols);
  expect(phone.rows).toBeLessThan(wide.rows);

  await page.reload();
  await openTerminal();
  expect(await overflow(page), "the replayed terminal on a phone").toBeLessThanOrEqual(0);
  expect(problems).toEqual([]);
});
