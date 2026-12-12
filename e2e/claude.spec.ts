import { expect, test } from "@playwright/test";
import { innerOverflow, overflow, watch } from "./support.ts";

// The claude harness, end to end, against the fake companion (ADR 0012, 0032). The hub installs the
// bundle by hash, the relay runs the installed file with the harness's argv, and the frames the
// companion writes are what the transcript shows — nothing here is the real SDK, and nothing here is
// a shortcut around the install either.
//
// It spawns, so it runs in the wide project only: a session the hub keeps is a row the phone
// project's "one seeded session" assertions would then see. The phone is not left out of what
// matters: the questionnaire test answers its card after the window is resized to a phone's.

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

test("answers a questionnaire, at the desk's width and on the phone", async ({
  page,
}, testInfo) => {
  // This spawns, so it cannot run in the phone project: a session the hub keeps is a row the phone's
  // "one seeded session" assertions would then see. The phone is not left out, though — it is where
  // answering matters — so the card is read at the project's width and answered after the window is
  // resized to 390×844, which is the narrow case this is for.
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

  // "ask" is the fake companion's questionnaire turn: an `AskUserQuestion` card with a
  // single-select question, a multi-select one, and one with no options at all. The hub raises it
  // and holds it while the turn waits (ADR 0030).
  const composer = page.getByTestId("composer");
  await composer.fill("ask me something");
  await composer.press("Enter");

  const card = page.getByTestId("question-card").last();
  await expect(card).toBeVisible();
  await expect(card.getByTestId("question")).toHaveCount(3);
  await expect(card).toContainText("Which way should this go?");
  await expect(card).toContainText("What should it keep?");
  await expect(card).toContainText("Choose all that apply.");
  await expect(card).toContainText("Anything to add?");
  // The question with no options is answerable in words, which is the only way it can be.
  await expect(card.getByLabel("Your answer to question 3")).toBeVisible();
  // One answer per question, and the card says so instead of sending half an answer.
  const send = card.getByRole("button", { name: "Send" });
  await expect(send).toBeDisabled();
  await expect(card).toContainText("3 of 3 still to answer");

  // Drawn at the desk's width first: the card is a card there, not a fullscreen panel, and nothing
  // in it is wider than the transcript that holds it.
  await expect(page.getByTestId("question-option").first()).toBeVisible();
  expect(await overflow(page), `the page at ${testInfo.project.name}`).toBeLessThanOrEqual(0);
  expect(await innerOverflow(card), `the card at ${testInfo.project.name}`).toBeLessThanOrEqual(0);

  // The phone, which is the width this has to work at: answer it there.
  await page.setViewportSize({ width: 390, height: 844 });
  expect(await overflow(page), "the page on the phone").toBeLessThanOrEqual(0);
  expect(await innerOverflow(card), "the card on the phone").toBeLessThanOrEqual(0);

  const route = card.getByTestId("question").nth(0);
  const notes = card.getByTestId("question").nth(1);
  await route.getByRole("button", { name: "Straight down" }).click();
  await expect(route.getByRole("button", { name: "Straight down" })).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  await expect(card).toContainText("2 of 3 still to answer");

  // A multi-select question takes more than one row, and the row tapped twice is not counted twice.
  await notes.getByRole("button", { name: "Nothing" }).click();
  await notes.getByRole("button", { name: "Everything" }).click();
  await notes.getByRole("button", { name: "Everything" }).click();
  await notes.getByRole("button", { name: "Everything" }).click();
  await expect(card).toContainText("1 of 3 still to answer");
  await expect(send).toBeDisabled();

  await card.getByLabel("Your answer to question 3").fill("a note");
  await expect(send).toBeEnabled();

  await send.click();

  // The harness settled the card, so the controls are gone and the row says what the log said — the
  // decision, not the options, which only ever travelled in the command.
  await expect(card.getByTestId("question-decision")).toHaveText("Answered.");
  await expect(card.getByTestId("question-option")).toHaveCount(0);
  // And the answers reached the agent: the option index that was tapped, the two the multi-select
  // question kept, and the words typed for the question with no options.
  await expect(page.getByTestId("message-assistant").last()).toContainText(
    "Answered: q0=o1, q1=o0,o2, q2=a note",
  );
  await expect(page.getByTestId("session-status")).toHaveText("idle");
  expect(problems).toEqual([]);
});
