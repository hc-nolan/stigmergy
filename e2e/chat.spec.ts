import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { expect, type Page, test } from "@playwright/test";
import { SEED_DIR, SEED_HARNESS, SEED_HOST, SEED_TURNS, seedPrompt } from "./seed.ts";
import { overflow, watch } from "./support.ts";

// The chat client against the real hub (ADR 0010, 0014), at both widths. The transcript the
// launcher seeds is the only fixture: everything a test reads here came through the event log, the
// WebSocket and the browser.

const CONFIG = join(homedir(), ".config", "stigmergy");

/** A prompt this test types, which no seeded turn and no other project's test contains. */
function typed(project: string): string {
  return `a prompt typed at ${project}`;
}

/** The one seeded session, opened from the list and read as far as its newest page. */
async function openSession(page: Page): Promise<void> {
  await page.goto("/");
  const row = page.getByTestId("session-row");
  await expect(row).toHaveCount(1);
  await row.click();
  await expect(page.getByTestId("transcript")).toBeVisible();
  // The tail page is what has to be there before anything else is measured.
  await expect(page.getByText(seedPrompt(SEED_TURNS), { exact: true })).toBeVisible();
}

test("runs with no Stigmergy config to read", () => {
  // Where the property is load-bearing: the e2e job gives the browser an empty HOME (ADR 0014).
  // A developer who uses Stigmergy on the same machine has one, and is not the case under test.
  test.skip(!process.env.CI, "the container run is the one that proves a fresh machine");
  // If this ever fails, the run is not proving what it claims: a default that only works on a
  // set-up machine would pass it.
  expect(existsSync(CONFIG)).toBe(false);
});

test("boots and lists the seeded session", async ({ page }) => {
  const problems = watch(page);
  await page.goto("/");

  const row = page.getByTestId("session-row");
  await expect(row).toHaveCount(1);
  // Title, host and harness: what the hub says about the session, with nothing entered by hand.
  await expect(row).toContainText(SEED_DIR);
  await expect(row).toContainText(SEED_HOST);
  await expect(row).toContainText(SEED_HARNESS);
  // It connected: no banner, and nothing the browser called an error on the way.
  await expect(page.getByTestId("connection")).toHaveCount(0);
  expect(problems).toEqual([]);
});

test("says so when the hub refuses the page's token", async ({ page }) => {
  // The hub answers a bad `hello` with an error carrying id 0 and then closes: there is no reply
  // to wait for, so the page has to say what happened rather than sit on "Connecting".
  await page.route("**/token", (route) => route.fulfill({ body: "not-the-token" }));
  await page.goto("/");

  await expect(page.getByTestId("connection")).toContainText("token");
  await expect(page.getByTestId("session-row")).toHaveCount(0);
});

test("opens the session on its newest page", async ({ page }) => {
  await openSession(page);

  // The tail: the last turn's prompt, its reply, and the card it left answered. The first turn is
  // a page this client has not read yet.
  await expect(page.getByText("Hello world").last()).toBeVisible();
  await expect(page.getByText(seedPrompt(1), { exact: true })).toHaveCount(0);

  // The controls are the ones this session's capabilities name: the abort it can do, the model and
  // thinking level the agent listed, and a line saying so for the capabilities this build has no
  // control for instead of a button that could not work. The line is derived from the capability
  // list (STIG-97), so it has to leave out the ones that do have a control beside it.
  await expect(page.getByRole("button", { name: "Abort" })).toBeVisible();
  const reported = page.getByTestId("reported-not-answerable");
  await expect(reported).toContainText("permissionModes");
  await expect(reported).not.toContainText("models");
  await expect(reported).not.toContainText("abort");
});

test("fills the model and level pickers from what the agent reported", async ({ page }) => {
  await openSession(page);

  // The hub asked the live session what it offers when this page attached, so the pickers are the
  // agent's own answer and the selection is the model the row says is running (ADR 0037). Nothing
  // here switches the model: this hub is shared by the tests in the file.
  const model = page.getByTestId("model-picker");
  await expect(model).toBeVisible();
  await expect(model.locator("option").first()).toHaveText(/fake-model|Fake/);
  await expect(model).toHaveValue("fake/fake-model");
  await expect(page.getByTestId("thinking-picker")).toBeVisible();
});

test("lists the agent's slash commands when the composer starts with a slash", async ({ page }) => {
  await openSession(page);

  // The list is the agent's own answer to the hub's question. Choosing one fills the box and sends
  // nothing, so the shared hub's transcript is left alone.
  const box = page.getByTestId("composer");
  await box.fill("/");
  const menu = page.getByTestId("commands");
  await expect(menu).toBeVisible();
  await expect(menu.getByTestId("command")).toHaveText([/\/skill:audit/, /\/fix-tests/]);
  await expect(menu).toBeInViewport({ ratio: 1 });

  await box.press("ArrowDown");
  await box.press("Enter");
  await expect(box).toHaveValue("/fix-tests ");
  await expect(menu).toBeHidden();
});

test("scrolls back to the first event", async ({ page }) => {
  await openSession(page);
  const transcript = page.getByTestId("transcript");
  const start = page.getByTestId("transcript-start");

  // Reaching the top asks for the page before it; the transcript only says it is at the beginning
  // once the log has no older events, so this loops until the first turn is on screen.
  for (let attempt = 0; attempt < 30; attempt += 1) {
    if (await start.isVisible()) break;
    await transcript.evaluate((element) => {
      element.scrollTop = 0;
    });
    await page.waitForTimeout(120);
  }

  await expect(start).toBeVisible();
  await expect(page.getByText(seedPrompt(1), { exact: true })).toBeVisible();
  // The last turn went off screen as the first arrived: this was a scroll, not a re-render.
  await expect(page.getByText(seedPrompt(SEED_TURNS), { exact: true })).not.toBeInViewport();
});

test("takes a prompt and answers the card it raises", async ({ page }, testInfo) => {
  const prompt = typed(testInfo.project.name);
  await openSession(page);
  const replies = page.getByTestId("message-assistant");
  const before = await replies.count();

  const composer = page.getByTestId("composer");
  await composer.fill(prompt);
  await composer.press("Enter");

  // The prompt is the operator's own row, and the agent's answer arrives as events: `ok` was only
  // the hub taking the command (ADR 0010).
  await expect(page.getByTestId("message-user").filter({ hasText: prompt })).toBeVisible();
  await expect(replies).toHaveCount(before + 1);
  // The reply is one row: the deltas that streamed into it are gone, not shown twice (ADR 0017).
  await expect(page.getByTestId("row-streaming")).toHaveCount(0);

  // The turn stops on a card, which is the only channel a harness has for a permission.
  const card = page.getByTestId("permission-card").last();
  await card.getByRole("button", { name: "Allow" }).click();
  await expect(card.getByTestId("permission-decision")).toHaveText("Answered: Allow");
  await expect(page.getByRole("button", { name: "Allow" })).toHaveCount(0);
  // And it settles: the hub's row is idle again, which is a `session` frame, not an event.
  await expect(page.getByTestId("session-status")).toHaveText("idle");
});

test("fits the width it is given", async ({ page }, testInfo) => {
  await page.goto("/");
  expect(await overflow(page), `the session list at ${testInfo.project.name}`).toBeLessThanOrEqual(
    0,
  );

  await page.getByTestId("session-row").click();
  const transcript = page.getByTestId("transcript");
  await expect(transcript).toBeVisible();
  expect(await overflow(page), `an open session at ${testInfo.project.name}`).toBeLessThanOrEqual(
    0,
  );
  // And nothing inside the transcript is wider than it: long lines wrap rather than hide.
  const inside = await transcript.evaluate((element) => element.scrollWidth - element.clientWidth);
  expect(inside, `the transcript at ${testInfo.project.name}`).toBeLessThanOrEqual(0);
});

test("shows the session's details beside the transcript, or in a sheet on a phone", async ({
  page,
}, testInfo) => {
  // Earlier turns have moved the seeded prompts off the tail page by now; any open pane will do.
  await page.goto("/");
  await page.getByTestId("session-row").first().click();
  await expect(page.getByTestId("transcript")).toBeVisible();
  const inspector = page.getByTestId("inspector");
  const toggle = page.getByTestId("inspector-toggle");

  if (testInfo.project.name === "phone") {
    // No room for a column: the details wait behind the header's button, and Escape puts them away.
    await expect(inspector).toBeHidden();
    await toggle.click();
    await expect(inspector).toBeVisible();
    expect(await overflow(page), "the open sheet").toBeLessThanOrEqual(0);
    await page.keyboard.press("Escape");
    await expect(inspector).toBeHidden();
    await toggle.click();
  } else {
    // A desk's width has the column open with no button to reach it.
    await expect(toggle).toBeHidden();
    await expect(inspector).toBeVisible();
  }

  // What the hub said about the session, word for word.
  await expect(inspector.locator('[data-fact="host"]')).toHaveText(SEED_HOST);
  await expect(inspector.locator('[data-fact="harness"]')).toHaveText(SEED_HARNESS);
  await expect(inspector.locator('[data-fact="cwd"]')).toContainText(SEED_DIR);
  await expect(page.getByTestId("inspector-status")).toHaveText("idle");
  expect(await overflow(page), `the details at ${testInfo.project.name}`).toBeLessThanOrEqual(0);
});

test("answers an app route the build didn't prerender", async ({ request }) => {
  const response = await request.get("/sessions/anything");
  expect(response.status()).toBe(200);
  expect(response.headers()["content-type"]).toBe("text/html; charset=utf-8");
  // The shell, not a rendered page: the app is client-only, so the body holds the entry script and
  // the title arrives once the browser runs it.
  expect(await response.text()).toContain("/_app/immutable/entry/start.");
});

test("renders the new-session form on the phone", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== "phone", "a layout check for the phone width only");

  await page.goto("/");
  await expect(page.getByTestId("session-row")).toHaveCount(1);
  await page.getByTestId("new-session").click();
  const form = page.getByTestId("new-session-form");
  await expect(form).toBeVisible();
  await expect(form.getByTestId("harness-picker")).toContainText("pi");
  // And claude, which this hub also carries: the e2e launcher reports an Agent SDK and a built
  // companion for it, the two things a claude session needs (ADR 0034). Nothing here spawns one.
  await expect(form.getByTestId("harness-picker")).toContainText("claude");
  await expect(form.getByTestId("cwd-input")).toBeVisible();
  // Close without spawning: a second row would leak into the shared hub for the wide project.
  await page.getByTestId("new-session").click();
  await expect(form).toBeHidden();
});

test("spawns a new session and drives a turn", async ({ page }, testInfo) => {
  // Spawning adds a session to the one shared hub; run it once, in the project that runs after the
  // other, so the other project's "one seeded session" assertions never see the new row.
  test.skip(testInfo.project.name === "phone", "the spawn leaks a row into the shared hub");

  const problems = watch(page);
  await page.goto("/");
  // Whatever the hub already holds: this test adds one, and asserts the addition rather than a total
  // another test's spawn could have changed. Wait for the snapshot first — a `count()` does not
  // retry, and a cold page has no rows until the hub's first `session` frame arrives.
  await expect(page.getByTestId("session-row").first()).toBeVisible();
  const before = await page.getByTestId("session-row").count();

  await page.getByTestId("new-session").click();
  const form = page.getByTestId("new-session-form");
  await expect(form).toBeVisible();
  await form.getByTestId("harness-picker").selectOption("pi");
  // The cwd the hub spawns the fake pi into; the repo root exists on the host the launcher runs on.
  await form.getByTestId("cwd-input").fill(process.cwd());
  await form.getByTestId("spawn-button").click();

  // The new session joins the ones the hub already had, and opening it shows its empty transcript.
  await expect(page.getByTestId("session-row")).toHaveCount(before + 1);
  await expect(page.getByTestId("transcript")).toBeVisible();

  const prompt = `${typed(testInfo.project.name)} spawned`;
  const composer = page.getByTestId("composer");
  await composer.fill(prompt);
  await composer.press("Enter");

  await expect(page.getByTestId("message-user").filter({ hasText: prompt })).toBeVisible();
  const card = page.getByTestId("permission-card").last();
  await card.getByRole("button", { name: "Allow" }).click();
  await expect(card.getByTestId("permission-decision")).toHaveText("Answered: Allow");
  await expect(page.getByTestId("session-status")).toHaveText("idle");
  expect(problems).toEqual([]);
});

test("queues what is typed during a turn, and edits or drops it", async ({ page }, testInfo) => {
  // It spawns a session, which the shared hub keeps for whatever runs next: the wide project only,
  // and it settles its own turn before it finishes.
  test.skip(testInfo.project.name === "phone", "the spawn leaks a row into the shared hub");

  const problems = watch(page);
  await page.goto("/");
  await page.getByTestId("new-session").click();
  const form = page.getByTestId("new-session-form");
  await expect(form).toBeVisible();
  await form.getByTestId("harness-picker").selectOption("pi");
  await form.getByTestId("cwd-input").fill(process.cwd());
  await form.getByTestId("spawn-button").click();
  await expect(page.getByTestId("transcript")).toBeVisible();

  // A turn in flight: the fake pi stops on its permission card.
  const composer = page.getByTestId("composer");
  await composer.fill(`${typed(testInfo.project.name)} first`);
  await composer.press("Enter");
  await expect(page.getByTestId("permission-card").last()).toBeVisible();

  // Typed while the turn runs: the hub holds it rather than the agent, and it says so (ADR 0029).
  const waiting = `${typed(testInfo.project.name)} waiting`;
  await composer.fill(waiting);
  await composer.press("Enter");
  const queue = page.getByTestId("queue");
  await expect(queue).toBeVisible();
  await expect(queue).toContainText("1 message waiting");
  await expect(page.getByTestId("queue-item")).toHaveCount(1);
  await expect(queue).toContainText(waiting);
  // Nothing was sent: the transcript has no such prompt, and it is not the agent's yet.
  await expect(page.getByTestId("message-user").filter({ hasText: waiting })).toHaveCount(0);
  // pi declares `steer`, so send-now is offered; a harness without it would not show the button.
  await expect(page.getByTestId("queue-send-now")).toBeVisible();

  // Edit it in place.
  await page.getByTestId("queue-edit").click();
  await page.getByTestId("queue-edit-input").fill(`${waiting}, edited`);
  await page.getByTestId("queue-save").click();
  await expect(queue).toContainText(`${waiting}, edited`);

  // Drop it. The queue is the hub's own state, so the row goes without a word to the agent.
  await page.getByTestId("queue-remove").click();
  await expect(page.getByTestId("queue")).toHaveCount(0);
  await expect(page.getByTestId("message-user").filter({ hasText: waiting })).toHaveCount(0);

  // Settle the turn, so the session is not left running for whatever runs after this.
  const card = page.getByTestId("permission-card").last();
  await card.getByRole("button", { name: "Allow" }).click();
  await expect(page.getByTestId("session-status")).toHaveText("idle");
  expect(problems).toEqual([]);
});

test("interrupts the turn when the composer is told to send now", async ({ page }, testInfo) => {
  // It spawns a session, which the shared hub keeps for whatever runs next: the wide project only,
  // and it settles its own turn before it finishes.
  test.skip(testInfo.project.name === "phone", "the spawn leaks a row into the shared hub");

  const problems = watch(page);
  await page.goto("/");
  await page.getByTestId("new-session").click();
  const form = page.getByTestId("new-session-form");
  await expect(form).toBeVisible();
  await form.getByTestId("harness-picker").selectOption("pi");
  await form.getByTestId("cwd-input").fill(process.cwd());
  await form.getByTestId("spawn-button").click();
  await expect(page.getByTestId("transcript")).toBeVisible();

  // A turn in flight: the fake pi stops on its permission card.
  const composer = page.getByTestId("composer");
  await composer.fill(`${typed(testInfo.project.name)} first`);
  await composer.press("Enter");
  await expect(page.getByTestId("permission-card").last()).toBeVisible();

  // While it runs the plain send says it queues, and pi's `steer` earns the interrupt beside it.
  await expect(page.getByTestId("send")).toHaveText("Queue");
  const steer = page.getByTestId("composer-steer");
  await expect(steer).toBeVisible();

  // The modifier sends now: the words reach the agent rather than the queue.
  const now = `${typed(testInfo.project.name)} send now`;
  await composer.fill(now);
  await composer.press("Control+Enter");
  await expect(page.getByTestId("message-user").filter({ hasText: now })).toHaveCount(1);
  await expect(page.getByTestId("queue")).toHaveCount(0);
  await expect(composer).toHaveValue("");

  // Settle the turn, so the session is not left running for whatever runs after this.
  const card = page.getByTestId("permission-card").last();
  await card.getByRole("button", { name: "Allow" }).click();
  await expect(page.getByTestId("session-status")).toHaveText("idle");
  expect(problems).toEqual([]);
});

test("renders an agent's markdown, and refuses a link it should not follow", async ({
  page,
}, testInfo) => {
  // The rendering path has one security property — agent text never becomes markup the client did
  // not write — and it is only testable in the browser. The fake pi's `markdown` turn answers with a
  // heading, a fence, emphasis, a link to follow and a `javascript:` href to refuse.
  test.skip(testInfo.project.name === "phone", "the spawn leaks a row into the shared hub");

  await page.goto("/");
  await page.getByTestId("new-session").click();
  const form = page.getByTestId("new-session-form");
  await expect(form).toBeVisible();
  await form.getByTestId("harness-picker").selectOption("pi");
  await form.getByTestId("cwd-input").fill(process.cwd());
  await form.getByTestId("spawn-button").click();
  await expect(page.getByTestId("transcript")).toBeVisible();

  const composer = page.getByTestId("composer");
  await composer.fill("show me markdown");
  await composer.press("Enter");

  const rendered = page.getByTestId("markdown").last();
  await expect(rendered).toBeVisible();
  // A heading is a paragraph with a level, not an `h2` element: the transcript owns its outline.
  await expect(rendered.locator("p.h")).toHaveText("What changed");
  await expect(rendered.locator("h1, h2, h3")).toHaveCount(0);
  // The fence is verbatim, `#` line and all, inside a code element.
  await expect(rendered.locator("pre code")).toContainText("# not a heading, but a comment");
  await expect(rendered.locator("pre code")).toContainText("const answer = 42;");
  // Inline shapes.
  await expect(rendered.locator("strong")).toHaveText("strong");
  await expect(rendered.locator("em")).toHaveText("emphasis");
  await expect(rendered.locator("li")).toHaveCount(2);

  // A link a client may follow is a link, and it cannot keep this page's window.
  const safe = rendered.locator('a[href="https://example.com/x"]');
  await expect(safe).toHaveText("safe link");
  await expect(safe).toHaveAttribute("target", "_blank");
  await expect(safe).toHaveAttribute("rel", "noopener noreferrer");

  // A `javascript:` href is not a link at all: the words stay words, and nothing injectable exists.
  await expect(rendered.locator('a[href^="javascript"]')).toHaveCount(0);
  await expect(rendered).toContainText("hostile one");
  await expect(rendered.locator("script, iframe, object, embed")).toHaveCount(0);

  // Settle the turn so the session is not left waiting on its card.
  const card = page.getByTestId("permission-card").last();
  await card.getByRole("button", { name: "Allow" }).click();
  await expect(page.getByTestId("session-status")).toHaveText("idle");
});

test("says so when the agent is stopped on a dialog only the host can answer", async ({
  page,
}, testInfo) => {
  // A desk prompt is the one state where the transcript shows a turn that stops for a reason this
  // build cannot fix. The fake pi raises an unknown dialog method and answers it on "its screen" a
  // moment later, so both states are visible (ADR 0031).
  test.skip(testInfo.project.name === "phone", "the spawn leaks a row into the shared hub");

  await page.goto("/");
  await page.getByTestId("new-session").click();
  const form = page.getByTestId("new-session-form");
  await expect(form).toBeVisible();
  await form.getByTestId("harness-picker").selectOption("pi");
  await form.getByTestId("cwd-input").fill(process.cwd());
  await form.getByTestId("spawn-button").click();
  await expect(page.getByTestId("transcript")).toBeVisible();

  const composer = page.getByTestId("composer");
  await composer.fill("show me a desk dialog");
  await composer.press("Enter");

  const desk = page.getByTestId("row-desk-prompt").last();
  await expect(desk).toBeVisible();
  await expect(desk).toContainText("on the host's screen");
  await expect(desk).toContainText("reported, not answerable");
  await expect(desk).toContainText("Edit on the host's screen");
  // No control: it is not this build's to answer.
  await expect(desk.getByRole("button")).toHaveCount(0);

  // Gone with its turn: the row stops claiming to wait, without pretending to know the verdict.
  await expect(desk).toContainText("no longer open");
  await expect(desk).toContainText("not part of this record");
  await expect(desk).not.toContainText("waiting on a dialogue");
  await expect(page.getByTestId("session-status")).toHaveText("idle");
});

test("keeps three sessions open, each with its own scroll and draft", async ({
  page,
}, testInfo) => {
  // It spawns two sessions, so it runs in the wide project only and after the seeded-session tests.
  test.skip(testInfo.project.name === "phone", "the spawn leaks two rows into the shared hub");

  const problems = watch(page);
  /** How many `events` requests the page has sent, straight off its socket. */
  let reads = 0;
  page.on("websocket", (socket) => {
    socket.on("framesent", (frame) => {
      const text = typeof frame.payload === "string" ? frame.payload : String(frame.payload);
      try {
        if ((JSON.parse(text) as { type?: string }).type === "events") reads += 1;
      } catch {
        // A frame this test cannot read is not one it counts.
      }
    });
  });

  await page.goto("/");
  const visible = (id: string) => page.locator(`[data-testid="${id}"]:visible`);

  // The seeded session is the oldest row the hub lists, whatever the other tests spawned. Earlier
  // specs have added turns to it, so wait for a row rather than for a particular seeded prompt.
  const seeded = page.getByTestId("session-row").first();
  await seeded.click();
  await expect(visible("transcript")).toBeVisible();
  await expect(visible("message-user").first()).toBeVisible();

  for (const dir of ["docs", "scripts"]) {
    await page.getByTestId("new-session").click();
    const form = page.getByTestId("new-session-form");
    await expect(form).toBeVisible();
    await form.getByTestId("harness-picker").selectOption("pi");
    await form.getByTestId("cwd-input").fill(join(process.cwd(), dir));
    await form.getByTestId("spawn-button").click();
    await expect(visible("transcript")).toBeVisible();
  }

  // A short window makes every transcript scroll, so "keeps its scroll" is a real position even
  // on a session with one turn in it.
  await page.setViewportSize({ width: 1536, height: 240 });

  const drafts = new Map<string, string>();
  const positions = new Map<string, number>();
  const offsets = new Map([
    [SEED_DIR, 31],
    ["docs", 43],
    ["scripts", 57],
  ]);
  for (const title of [SEED_DIR, "docs", "scripts"]) {
    await page.getByTestId("tab").filter({ hasText: title }).click();
    const transcript = visible("transcript");
    await expect(transcript).toBeVisible();
    const composer = visible("composer");
    await composer.fill(`${typed(testInfo.project.name)} in ${title}`);
    await composer.press("Enter");
    // The fake pi's turn stops on its permission card: the session is mid-turn and stays there.
    await expect(visible("permission-card").last()).toBeVisible();
    // Let the transcript settle on the card before taking a position in it.
    await transcript.evaluate(
      () => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))),
    );
    const offset = offsets.get(title) ?? 0;
    await transcript.evaluate((element, top) => {
      element.scrollTop = top;
    }, offset);
    await transcript.evaluate(() => new Promise((done) => requestAnimationFrame(done)));
    const position = await transcript.evaluate((element) => ({
      top: element.scrollTop,
      max: element.scrollHeight - element.clientHeight,
    }));
    expect(position.max, `the transcript in ${title} scrolls`).toBeGreaterThan(offset);
    expect(position.top).toBe(offset);
    positions.set(title, position.top);
    const draft = `still typing in ${title}`;
    await composer.fill(draft);
    drafts.set(title, draft);
  }

  const before = reads;
  // Round the three tabs: each comes back on its own scroll position and its own draft, and none
  // of them asks the hub for its transcript again (G1: page by cursor, never a refill).
  for (const title of ["docs", "scripts", SEED_DIR, "docs", SEED_DIR]) {
    await page.getByTestId("tab").filter({ hasText: title }).click();
    const transcript = visible("transcript");
    await expect(transcript).toBeVisible();
    await expect
      .poll(() => transcript.evaluate((element) => element.scrollTop))
      .toBe(positions.get(title));
    await expect(visible("composer")).toHaveValue(drafts.get(title) ?? "");
  }
  expect(reads).toBe(before);

  // Settle each turn so the shared hub is not left holding three open cards.
  await page.setViewportSize({ width: 1536, height: 960 });
  for (const title of [SEED_DIR, "docs", "scripts"]) {
    await page.getByTestId("tab").filter({ hasText: title }).click();
    const card = visible("permission-card").last();
    await card.getByRole("button", { name: "Allow" }).click();
    await expect(visible("session-status")).toHaveText("idle");
  }
  expect(problems).toEqual([]);
});

test("keeps a session's scroll and draft across the way back to the list", async ({
  page,
}, testInfo) => {
  // The Sessions back button is the phone's, and the phone does not spawn: this runs on the seeded
  // session alone, after the other phone tests have already added their turns to it.
  test.skip(testInfo.project.name !== "phone", "the Sessions back button is the phone's");

  await page.goto("/");
  await page.getByTestId("session-row").first().click();
  const transcript = page.getByTestId("transcript");
  await expect(transcript).toBeVisible();
  await expect(page.getByTestId("message-user").first()).toBeVisible();

  await transcript.evaluate((element) => {
    element.scrollTop = 30;
  });
  const position = await transcript.evaluate((element) => ({
    top: element.scrollTop,
    max: element.scrollHeight - element.clientHeight,
  }));
  expect(position.max, "the seeded transcript scrolls").toBeGreaterThan(30);
  expect(position.top).toBe(30);

  const composer = page.getByTestId("composer");
  await composer.fill("a draft kept across the list");
  await page.getByRole("button", { name: "Sessions" }).click();
  await expect(page.getByTestId("session-list")).toBeVisible();
  await page.getByTestId("session-row").first().click();
  await expect(transcript).toBeVisible();
  await expect(composer).toHaveValue("a draft kept across the list");
  await expect.poll(() => transcript.evaluate((element) => element.scrollTop)).toBe(30);
});

/** A one-pixel PNG, so the browser has a real picture to decode. */
const PIXEL =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

test("sends a pasted image, and shows it again after a reload, on a phone too", async ({
  page,
}, testInfo) => {
  // It spawns a session, which the shared hub keeps: the wide project only, and it takes the phone's
  // width itself once the page has reloaded.
  test.skip(testInfo.project.name === "phone", "the spawn leaks a row into the shared hub");

  await page.goto("/");
  await page.getByTestId("new-session").click();
  const form = page.getByTestId("new-session-form");
  await expect(form).toBeVisible();
  await form.getByTestId("harness-picker").selectOption("pi");
  await form.getByTestId("cwd-input").fill(join(process.cwd(), "e2e"));
  await form.getByTestId("spawn-button").click();
  await expect(page.getByTestId("transcript")).toBeVisible();

  const prompt = "what is in this picture?";
  const composer = page.getByTestId("composer");
  await composer.fill(prompt);
  // A real paste needs the system clipboard; this hands the box the same event a paste would.
  await composer.evaluate((box, data) => {
    const bytes = Uint8Array.from(atob(data), (char) => char.charCodeAt(0));
    const clipboard = new DataTransfer();
    clipboard.items.add(new File([bytes], "pixel.png", { type: "image/png" }));
    box.dispatchEvent(
      new ClipboardEvent("paste", { clipboardData: clipboard, bubbles: true, cancelable: true }),
    );
  }, PIXEL);
  await expect(page.getByTestId("composer-images").locator("img")).toHaveCount(1);
  await composer.press("Enter");

  const mine = page.getByTestId("message-user").filter({ hasText: prompt });
  await expect(mine.getByTestId("message-image")).toBeVisible();
  await page.getByTestId("permission-card").last().getByRole("button", { name: "Allow" }).click();
  await expect(page.getByTestId("session-status")).toHaveText("idle");

  // A reload starts from nothing but the hub's log, so the picture shown is the one the hub stored.
  await page.setViewportSize({ width: 390, height: 844 });
  await page.reload();
  await page.getByTestId("session-row").filter({ hasText: "e2e" }).click();
  const shown = page
    .getByTestId("message-user")
    .filter({ hasText: prompt })
    .getByTestId("message-image");
  await expect(shown).toBeVisible();
  expect(await shown.evaluate((image: HTMLImageElement) => image.naturalWidth)).toBe(1);
  expect(await overflow(page), "the image on a phone").toBeLessThanOrEqual(0);
});
