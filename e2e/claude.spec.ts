import { expect, type Page, test } from "@playwright/test";

// The claude harness, end to end, against the fake companion (ADR 0012, 0032). The hub installs the
// bundle by hash, the relay runs the installed file with the harness's argv, and the frames the
// companion writes are what the transcript shows — nothing here is the real SDK, and nothing here is
// a shortcut around the install either.
//
// It spawns, so it runs in the wide project only: a session the hub keeps is a row the phone
// project's "one seeded session" assertions would then see.

/** Everything the page complains about while a test runs, in the browser's own words. */
function watch(page: Page): string[] {
  const problems: string[] = [];
  page.on("console", (message) => {
    if (message.type() === "error") problems.push(`console: ${message.text()}`);
  });
  page.on("pageerror", (error) => problems.push(`page: ${error.message}`));
  page.on("requestfailed", (request) => problems.push(`request: ${request.url()}`));
  return problems;
}

test("spawns a claude session and answers the card its turn stops on", async ({
  page,
}, testInfo) => {
  test.skip(testInfo.project.name === "phone", "the spawn leaks a row into the shared hub");

  const problems = watch(page);
  await page.goto("/");
  await page.getByTestId("new-session").click();
  const form = page.getByTestId("new-session-form");
  await expect(form).toBeVisible();
  await form.getByTestId("harness-picker").selectOption("claude");
  await form.getByTestId("cwd-input").fill(process.cwd());
  await form.getByTestId("spawn-button").click();
  await expect(page.getByTestId("transcript")).toBeVisible();

  // "bash" is the fake companion's turn with a tool call in it: it stops on the card the frame
  // carries, and what happens next comes from the answer the browser gives.
  const composer = page.getByTestId("composer");
  await composer.fill("run a bash command");
  await composer.press("Enter");

  // The prompt is the operator's row, and the answer is the agent's: the companion streamed deltas,
  // which the hub coalesced into one message rather than showing twice (ADR 0017).
  await expect(
    page.getByTestId("message-user").filter({ hasText: "run a bash command" }),
  ).toBeVisible();

  // A permission is the only channel claude has for a tool call, and this is its card.
  const card = page.getByTestId("permission-card").last();
  await expect(card).toBeVisible();
  await card.getByRole("button", { name: "Allow once" }).click();
  await expect(card.getByTestId("permission-decision")).toHaveText("Answered: Allow once");

  // Allowed, the tool runs and the turn finishes: the companion's own words, then idle.
  await expect(page.getByTestId("message-assistant").last()).toContainText("Listed.");
  await expect(page.getByTestId("session-status")).toHaveText("idle");
  await expect(page.getByTestId("row-streaming")).toHaveCount(0);
  expect(problems).toEqual([]);
});
