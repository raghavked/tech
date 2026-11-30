import { expect, type Page, test } from "@playwright/test";

/**
 * The work beside the agent (docs/23_work_panel.md): the Work panel's files, changes, document
 * and preview, a passage that steers the agent, a person's own edit, and the way from an
 * artifact back to its session (the project page, search, the stable link).
 *
 * All in the `e2e-work` project. Path claims are per project and never expire, so each flow
 * writes paths no other flow writes: the two document flows name their document after a token,
 * one flow builds the page, one builds the module with its PLAN.md.
 */
test.describe.configure({ timeout: 45_000 });

const token = () => `w${Date.now().toString(36).slice(-5)}`;

async function signIn(page: Page, name: string, userId: string) {
  await page.goto("/");
  await page.getByLabel("Your name").fill(name);
  await page.getByLabel("User id").fill(userId);
  await page.getByRole("button", { name: "Continue" }).click();
  await expect(page.getByText(`Signed in as ${name}`)).toBeVisible();
}

async function enter(page: Page, name: string, userId: string, session: string) {
  await signIn(page, name, userId);
  await page.goto(`/#/p/e2e-work/s/${session}`);
  await expect(page.getByLabel("Directive", { exact: true })).toBeVisible();
}

const conversation = (page: Page) => page.getByLabel("Conversation");
const composer = (page: Page) => page.getByLabel("Directive", { exact: true });
const workButton = (page: Page) => page.getByRole("button", { name: "Work", exact: true });
/** Beside the stream the panel is a complementary region; over it, a dialog. */
const panel = (page: Page) => page.getByRole("complementary", { name: "Work", exact: true });

async function steer(page: Page, text: string) {
  await composer(page).fill(text);
  await composer(page).press("Enter");
}

/** Every uncaught exception and console error a page reports. */
function pageErrors(page: Page): string[] {
  const out: string[] = [];
  page.on("pageerror", (e) => out.push(`pageerror: ${e.message}`));
  page.on("console", (m) => {
    if (m.type() === "error") out.push(`console: ${m.text()}`);
  });
  return out;
}

test("a document beside the conversation: read it, steer a passage, see the change, edit it", async ({
  browser,
}) => {
  const t = token();
  const session = `e2e-doc-${t}`;
  const doc = `docs/${t}_onboarding_guide.md`;
  const ana = await browser.newPage();
  const errors = pageErrors(ana);
  await enter(ana, "Ana", "ana", session);
  await steer(ana, `Write the ${t} onboarding guide`);
  await expect(conversation(ana)).toContainText("Done: document");

  // "Wrote docs/…" in the stream opens that change: the turn's diff of that file, with its cause.
  await ana.getByRole("button", { name: `Open the change to ${doc}` }).click();
  await expect(panel(ana)).toBeVisible();
  await expect(workButton(ana)).toHaveAttribute("aria-pressed", "true");
  const change = panel(ana).getByRole("region", { name: `Change to ${doc}` });
  await expect(change).toContainText("Ana's agent");
  await expect(change).toContainText("From Ana's direction:");
  await expect(change).toContainText(`Write the ${t} onboarding guide`);
  const diff = panel(ana).getByRole("region", { name: `Diff of ${doc}` });
  await expect(diff).toContainText("## First day");
  await expect(diff.locator("tr.add").first()).toContainText("+");
  await expect(diff.locator("tr.del")).toHaveCount(0);
  // The address is the stable link to what is on screen.
  await expect(ana).toHaveURL(new RegExp(`file=docs%2F${t}_onboarding_guide\\.md&view=changes$`));

  // Files: the tree, each file with who wrote it last and in which turn.
  await panel(ana).getByRole("button", { name: "Files", exact: true }).click();
  const row = panel(ana).getByRole("button", {
    name: `${doc}, last written by Ana's agent in turn 1`,
  });
  await expect(row).toBeVisible();
  await row.click();

  // The document: headings, a list, a table, a code block and a link, rendered.
  const article = panel(ana).getByRole("article", { name: `Document ${doc}` });
  await expect(article.getByRole("heading", { name: "First day" })).toBeVisible();
  await expect(article.getByRole("columnheader", { name: "What happens" })).toBeVisible();
  await expect(article.getByRole("link", { name: "team handbook" })).toHaveAttribute(
    "rel",
    /noopener/,
  );
  await expect(article.locator("pre")).toContainText("[ ] access granted");
  await expect(ana).toHaveURL(new RegExp(`file=docs%2F${t}_onboarding_guide\\.md$`));

  // Select a passage: the two actions appear with the lines it covers.
  const passage = "Rate one plan and say why in a note.";
  await article.getByText(passage).click({ clickCount: 3 });
  const bar = panel(ana).getByRole("group", { name: "The selected passage" });
  await expect(bar).toContainText(/^line \d+/);
  await expect(bar.getByRole("button", { name: "Ask about this" })).toBeVisible();
  await bar.getByRole("button", { name: "Change this" }).click();

  // The composer holds the quoted reference, on the file's own scope, with the cursor after it.
  await expect(composer(ana)).toBeFocused();
  await expect(composer(ana)).toHaveValue(
    new RegExp(
      `^Change ${doc.replace(/[.]/g, "\\.")}, line \\d+:\\n> - ${passage.replace(/[.]/g, "\\.")}\\n\\n$`,
    ),
  );
  await expect(ana.getByRole("button", { name: "Mode and scope" })).toContainText("docs/");
  await composer(ana).pressSequentially("Say: Rate one plan from one to five, and say why.");
  await composer(ana).press("Enter");
  await expect(conversation(ana)).toContainText("Rewriting line");
  // The goal is still the goal, and the scope goes back to it for the next direction.
  await expect(ana.getByRole("button", { name: "Mode and scope" })).toContainText("goal");

  // The document updates live, and the passage the agent rewrote is marked until it is read.
  await expect(article).toContainText("Rate one plan from one to five, and say why.");
  await expect(article).not.toContainText(passage);
  const news = panel(ana).getByRole("status").filter({ hasText: "since you read it" });
  await expect(news).toContainText("changed since you read it, last by Ana's agent in turn 2.");
  await expect(article.locator(".changed")).not.toHaveCount(0);
  await expect(article.locator("li.changed")).toContainText("from one to five");
  await news.getByRole("button", { name: "Mark read" }).click();
  await expect(article.locator(".changed")).toHaveCount(0);
  await expect(news).toHaveCount(0);

  // A person edits the document: the write is recorded in their name, on this branch.
  await panel(ana).getByRole("button", { name: "Edit", exact: true }).click();
  const editor = panel(ana).getByRole("textbox", { name: `Editing ${doc}` });
  await expect(editor).toBeFocused();
  const source = await editor.inputValue();
  await editor.fill(source.replace("## First week", "## Your first week"));
  await panel(ana).getByRole("button", { name: "Save", exact: true }).click();
  await expect(article.getByRole("heading", { name: "Your first week" })).toBeVisible();
  // A person's own write is read by them: nothing is marked.
  await expect(article.locator(".changed")).toHaveCount(0);
  await panel(ana).getByRole("button", { name: "Files", exact: true }).first().click();
  await expect(
    panel(ana).getByRole("button", { name: `${doc}, last written by Ana in turn 2` }),
  ).toBeVisible();

  // Changes for the whole session: one file, three changes, the last one by hand.
  await panel(ana).getByRole("button", { name: "Changes", exact: true }).click();
  await panel(ana).getByLabel("Show").selectOption({ label: "The whole session" });
  await expect(change).toContainText("3 changes");
  await expect(change).toContainText("Edited by hand");
  // Turn 2 alone: the agent's rewrite and Ana's edit, as removed and added lines.
  await panel(ana).getByLabel("Show").selectOption({ label: "Turn 2 · 1 file" });
  await expect(diff.locator("tr.del").filter({ hasText: passage })).toHaveCount(1);
  await expect(diff.locator("tr.add").filter({ hasText: "from one to five" })).toHaveCount(1);
  await expect(diff.locator("tr.add").filter({ hasText: "## Your first week" })).toHaveCount(1);

  // Looking back: the panel follows the scrubber, and the file is as it was at that turn.
  await panel(ana).getByRole("button", { name: "Files", exact: true }).click();
  await panel(ana)
    .getByRole("button", { name: new RegExp(`^${doc.replace(/[.]/g, "\\.")}`) })
    .click();
  await expect(article.getByRole("heading", { name: "Your first week" })).toBeVisible();
  const slider = ana.getByRole("slider", { name: "Turn" });
  await slider.focus();
  await slider.press("ArrowLeft");
  await expect(panel(ana)).toContainText("as of turn 1");
  await expect(article).toContainText(passage);
  await expect(article.getByRole("heading", { name: "First week", exact: true })).toBeVisible();
  await expect(panel(ana).getByRole("button", { name: "Edit", exact: true })).toHaveCount(0);
  await ana.getByRole("button", { name: "Return to now" }).first().click();
  await expect(article.getByRole("heading", { name: "Your first week" })).toBeVisible();

  // The stable link opens the same file in the same session for someone else on the team.
  const link = ana.url();
  const bo = await browser.newPage();
  await signIn(bo, "Bo", "bo");
  await bo.goto(link);
  await expect(
    panel(bo)
      .getByRole("article", { name: `Document ${doc}` })
      .getByRole("heading", {
        name: "Your first week",
      }),
  ).toBeVisible();
  // Closing the panel is remembered, and takes the file out of the address.
  await panel(bo).getByRole("button", { name: "Close work" }).click();
  await expect(panel(bo)).toHaveCount(0);
  await expect(bo).toHaveURL(new RegExp(`#/p/e2e-work/s/${session}$`));
  expect(errors).toEqual([]);
});

test("a page the agent builds runs beside the chat as a static preview", async ({ browser }) => {
  const t = token();
  const ana = await browser.newPage();
  await enter(ana, "Ana", "ana", `e2e-page-${t}`);
  await steer(ana, `Build a landing page for ${t}`);
  await expect(conversation(ana)).toContainText("Done: page");
  await workButton(ana).click();
  await panel(ana)
    .getByRole("button", { name: /^site\/index\.html/ })
    .click();

  // The view says what it is, and the frame is sandboxed: scripts only, no same origin.
  await expect(panel(ana).getByRole("note")).toContainText("Static preview");
  await expect(panel(ana).getByRole("note")).toContainText("Nothing is fetched from the network");
  const frame = panel(ana).locator("iframe");
  await expect(frame).toHaveAttribute("sandbox", "allow-scripts");
  await expect(frame).toHaveAttribute("title", "Preview of site/index.html");

  // The page runs: its stylesheet and its script came from the workspace, set inline.
  const page = ana.frameLocator(".workpanel iframe");
  await expect(page.getByRole("heading", { level: 1 })).toContainText(`Landing page for ${t}`);
  const button = page.getByRole("button");
  await expect(button).toHaveText("Pressed 0 times");
  // The frame is written again whenever the agent writes one of the page's files, which starts
  // the page (and its count) over: press until a press is counted.
  await expect(async () => {
    await button.click();
    await expect(button).toHaveText(/Pressed [1-9]\d* times?/, { timeout: 1_000 });
  }).toPass({ timeout: 20_000 });
  await expect(button).toHaveCSS("border-radius", "999px");
  // From inside, the app around it cannot be reached and nothing can be fetched.
  const probe = await page.locator("body").evaluate(async () => {
    let parentReached = false;
    try {
      parentReached = Boolean(window.parent.document.body);
    } catch {
      parentReached = false;
    }
    let fetched = false;
    try {
      await fetch("/api/me");
      fetched = true;
    } catch {
      fetched = false;
    }
    let stored = false;
    try {
      localStorage.setItem("probe", "1");
      stored = true;
    } catch {
      stored = false;
    }
    return { parentReached, fetched, stored, origin: window.origin };
  });
  expect(probe).toEqual({ parentReached: false, fetched: false, stored: false, origin: "null" });

  // The source is one view away, with line numbers.
  await panel(ana).getByRole("button", { name: "Source", exact: true }).click();
  await expect(panel(ana).getByRole("region", { name: "Source of site/index.html" })).toContainText(
    '<link rel="stylesheet" href="style.css" />',
  );
});

test("every artifact leads back to its session: the project page, resume, search", async ({
  browser,
}) => {
  const t = token();
  const session = `e2e-mod-${t}`;
  const ana = await browser.newPage();
  await enter(ana, "Ana", "ana", session);
  await steer(ana, `Build a ${t} doubler`);
  // The module session writes PLAN.md, the module and its test, then asks to run the test.
  await expect(conversation(ana)).toContainText("Running tests");

  // The project page lists what its sessions wrote, each file with its session.
  await ana.goto("/#/p/e2e-work");
  const work = ana.getByRole("region", { name: "Work", exact: true });
  await expect(work).toContainText("PLAN.md");
  await expect(work).toContainText(session);
  await expect(work).toContainText("Ana's agent · turn 1");
  await work.getByRole("link", { name: `Open PLAN.md in ${session}` }).click();
  await expect(ana).toHaveURL(new RegExp(`#/p/e2e-work/s/${session}\\?file=PLAN\\.md$`));
  await expect(
    panel(ana).getByRole("article", { name: "Document PLAN.md" }).getByRole("heading").first(),
  ).toContainText("Plan (intent");

  // Resume: the recap line says where it was left, and the cursor is in the composer.
  await ana.goto("/#/p/e2e-work");
  await work
    .getByRole("link", { name: `Resume ${session}` })
    .first()
    .click();
  const recap = ana.getByRole("status").filter({ hasText: "Resumed" });
  await expect(recap).toContainText("Left at turn 1, awaiting approval");
  await expect(recap).toContainText("1 thing still open");
  await expect(recap).toContainText("3 files in the workspace");
  await expect(composer(ana)).toBeFocused();

  // Search finds a file by its path and by what it says, and opens it in its session.
  await ana.goto(`/#/search?q=${encodeURIComponent(`${t} kind:files`)}`);
  const hit = ana.getByRole("link", { name: new RegExp(`src/build_a_${t}_doubler\\.mjs`) });
  await expect(hit).toContainText(`in ${session}`);
  await expect(hit).toContainText("last written by Ana's agent");
  await hit.click();
  await expect(
    panel(ana).getByRole("region", { name: `Source of src/build_a_${t}_doubler.mjs` }),
  ).toContainText("return x * 2;");
  // By content: words only this session's test file says (the module is called with 2 there).
  await ana.goto(`/#/search?q=${encodeURIComponent(`${t}_doubler(2)`)}`);
  await expect(
    ana.getByRole("link", { name: new RegExp(`test/build_a_${t}_doubler\\.test\\.mjs`) }),
  ).toBeVisible();
});

test("on a phone the panel is a sheet: it opens over the stream, Escape closes it, focus returns", async ({
  browser,
}) => {
  const t = token();
  const doc = `docs/${t}_field_guide.md`;
  const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const ana = await context.newPage();
  await enter(ana, "Ana", "ana", `e2e-phone-${t}`);
  await steer(ana, `Write the ${t} field guide`);
  await expect(conversation(ana)).toContainText("Done: document");

  await workButton(ana).click();
  const sheet = ana.getByRole("dialog", { name: "Work", exact: true });
  await expect(sheet).toBeVisible();
  // The whole height but a sliver: a sheet, with the page behind it inert.
  const box = await sheet.boundingBox();
  expect(box?.width).toBe(390);
  expect((box?.height ?? 0) / 844).toBeGreaterThan(0.95);
  await sheet.getByRole("button", { name: new RegExp(`^${doc.replace(/[.]/g, "\\.")}`) }).click();
  await expect(sheet.getByRole("article").getByRole("heading").first()).toContainText(
    "field guide",
  );
  // Nothing in the sheet is wider than the phone.
  expect(await ana.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);

  // A passage steers the agent from the sheet: it closes so the composer can be typed in.
  await sheet.getByText("Pair with the person who drives").click({ clickCount: 3 });
  await sheet.getByRole("button", { name: "Ask about this" }).click();
  await expect(sheet).toHaveCount(0);
  await expect(composer(ana)).toHaveValue(
    new RegExp(`^About ${doc.replace(/[.]/g, "\\.")}, line \\d+:`),
  );
  await composer(ana).pressSequentially("Why pair first?");
  await composer(ana).press("Enter");
  await expect(conversation(ana)).toContainText(`About line`);
  await expect(conversation(ana)).toContainText('is under "First week"');

  // Escape closes the sheet and focus goes back to the button that opened it.
  await workButton(ana).click();
  await expect(sheet).toBeVisible();
  await ana.keyboard.press("Escape");
  await expect(sheet).toHaveCount(0);
  await expect(workButton(ana)).toBeFocused();
  await context.close();
});
