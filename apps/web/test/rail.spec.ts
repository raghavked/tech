import { expect, type Page, test } from "@playwright/test";

/**
 * The rail is drawn once (design/henosis BACKLOG.md W5): the same roster on every route apart
 * from the active row; folded to 72 px below 1180 with the hover card beside it; a drawer on a
 * phone with the "who · where" line.
 */

async function signIn(page: Page, name: string, userId: string) {
  await page.goto("/");
  await page.getByLabel("Your name").fill(name);
  await page.getByLabel("User id").fill(userId);
  await page.getByRole("button", { name: "Continue" }).click();
  await expect(page.getByText(`Signed in as ${name}`)).toBeVisible();
}

const rail = (page: Page) => page.getByRole("navigation", { name: "Sidebar" });

/** The rail's markup with the active state and anything that polls (counts) taken out. */
async function shape(page: Page): Promise<string> {
  return rail(page).evaluate((nav) => {
    const clone = nav.cloneNode(true) as HTMLElement;
    for (const el of clone.querySelectorAll("[aria-current]")) el.removeAttribute("aria-current");
    for (const el of clone.querySelectorAll(".active")) el.classList.remove("active");
    for (const el of clone.querySelectorAll(".count")) el.remove();
    // the me row's role line follows the person's sessions, which another spec may open meanwhile
    for (const el of clone.querySelectorAll(".me .role")) el.remove();
    // the roster itself is live data (other specs open and close sessions meanwhile)
    for (const el of clone.querySelectorAll(
      ".agent, .crew, .crew-block, .solo-block, .rail-empty, .hint, .n, .chatrow:not(.new-group), .item.recent, .item.mem",
    ))
      el.remove();
    for (const el of clone.querySelectorAll("[style]")) el.removeAttribute("style");
    return clone.innerHTML;
  });
}

test("the rail is the same on every route apart from the active row", async ({ page }) => {
  await signIn(page, "Lee", "lee");
  await page.goto("/#/p/default");
  await expect(page.getByRole("heading", { level: 1 })).toContainText("Default project");
  await expect(rail(page)).toContainText("Agents");
  const base = await shape(page);
  const order = [
    "New session",
    "Inbox",
    "Approvals",
    "Agents",
    "Default project",
    "Overview",
    "Groups",
    "Memory",
    "Chats",
    "New group",
    "Lee",
  ];
  await expect(rail(page).getByPlaceholder("Search or jump to")).toBeVisible();
  // textContent, not innerText: the section kickers are set in capitals by CSS
  const text = (await rail(page).evaluate((nav) => nav.textContent)) ?? "";
  let at = -1;
  for (const word of order) {
    const next = text.indexOf(word, at + 1);
    expect(next, `${word} comes after the item before it`).toBeGreaterThan(at);
    at = next;
  }
  for (const route of [
    "/#/m/default",
    "/#/inbox",
    "/#/approvals",
    "/#/memory/default",
    "/#/settings",
  ]) {
    await page.goto(route);
    await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
    expect(await shape(page), `the rail on ${route}`).toBe(base);
  }
  // the active row is the only difference (the fixtures also have a project called Inbox)
  await page.goto("/#/inbox");
  await expect(rail(page).locator("a.item.inbox", { hasText: "Inbox" })).toHaveAttribute(
    "aria-current",
    "page",
  );
  await expect(rail(page).locator("a.item.inbox", { hasText: "Approvals" })).not.toHaveAttribute(
    "aria-current",
    "page",
  );
});

test("the rail is glass under one lamp: one frosted pane, a window per agent, solid when the system asks for less", async ({
  page,
}) => {
  await signIn(page, "Gil", "gil");
  const session = `glass-${Date.now()}`;
  await page.goto(`/#/p/default/s/${session}`);
  await expect(page.getByLabel("Directive", { exact: true })).toBeVisible();
  const nav = rail(page);
  // the waits pane holds the two rows that can carry a count
  const waits = nav.locator(".pane.frost");
  await expect(waits).toHaveCount(1);
  await expect(waits.locator("a.item", { hasText: "Inbox" })).toBeVisible();
  await expect(waits.locator("a.item", { hasText: "Approvals" })).toBeVisible();
  // the session's card is a window in its project's pane
  const card = nav.locator(".pane.roster a.agent.pane", { hasText: session });
  await expect(card).toHaveAttribute("aria-current", "page", { timeout: 15_000 });
  const read = () =>
    page.evaluate(() => {
      const el = document.querySelector("nav.sidebar.rail") as HTMLElement;
      const pane = el.querySelector(".pane.frost") as HTMLElement;
      const win = el.querySelector(".pane.roster a.agent.pane") as HTMLElement;
      const blurOf = (e: Element) => getComputedStyle(e).backdropFilter || "none";
      return {
        frost: blurOf(pane),
        frosted: [...el.querySelectorAll("*")].filter((e) => blurOf(e) !== "none").length,
        ground: getComputedStyle(el).backgroundImage,
        grain: getComputedStyle(el, "::before").display,
        tile: getComputedStyle(el, "::before").backgroundImage,
        pane: getComputedStyle(pane).backgroundImage,
        corners: [
          getComputedStyle(win).borderTopLeftRadius,
          getComputedStyle(win).borderBottomLeftRadius,
        ],
      };
    });
  const glass = await read();
  // one lamp and one sheen on the lacquer, the grain as a tile, and exactly one backdrop blur
  expect(glass.ground).toContain("radial-gradient");
  expect(glass.ground).toContain("linear-gradient");
  expect(glass.tile).toContain("data:image/svg+xml");
  expect(glass.frost).toContain("blur(10px)");
  expect(glass.frosted).toBe(1);
  // the window keeps the agent's tight bottom-left corner
  expect(glass.corners).toEqual(["14px", "5px"]);

  // prefers-reduced-transparency: no blur and no grain, and the pane stands on a solid ground
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Emulation.setEmulatedMedia", {
    features: [{ name: "prefers-reduced-transparency", value: "reduce" }],
  });
  const solid = await read();
  expect(solid.frost).toBe("none");
  expect(solid.frosted).toBe(0);
  expect(solid.grain).toBe("none");
  expect(solid.pane).toContain("linear-gradient");
});

test.describe("folded", () => {
  test.use({ viewport: { width: 960, height: 760 } });
  test("below 1180 the rail folds to 72 px and the card opens on a rest", async ({ page }) => {
    // its own person: this block runs in its own worker, beside the shape test above
    await signIn(page, "Rae", "rae");
    const session = `rail-${Date.now()}`;
    await page.goto(`/#/p/default/s/${session}`);
    await expect(page.getByLabel("Directive", { exact: true })).toBeVisible();
    const nav = rail(page);
    await expect(nav).toHaveClass(/collapsed/);
    const box = await nav.boundingBox();
    expect(box?.width).toBe(72);
    const me = nav.getByRole("link", { name: new RegExp(`^${session} · `) });
    await expect(me).toHaveAttribute("aria-current", "page", { timeout: 15_000 });
    await me.hover();
    await expect(page.getByRole("tooltip")).toContainText(session);
    await page.mouse.move(600, 400);
    await expect(page.getByRole("tooltip")).toHaveCount(0);
    // `]` unfolds it, `[` folds it again
    await page.keyboard.press("]");
    await expect(nav).not.toHaveClass(/collapsed/);
    await expect(nav.getByRole("link", { name: "New group" })).toBeVisible();
    await page.keyboard.press("[");
    await expect(nav).toHaveClass(/collapsed/);
  });
});

test.describe("phone", () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true });
  test("the drawer carries who · where and closes from its own button", async ({ page }) => {
    await signIn(page, "Lee", "lee");
    await page.goto("/#/p/default");
    await expect(page.getByRole("heading", { level: 1 })).toContainText("Default project");
    const nav = rail(page);
    await expect(nav).not.toBeInViewport();
    await page.getByRole("button", { name: "Menu" }).click();
    await expect(nav).toBeInViewport();
    await expect(nav).not.toHaveClass(/collapsed/);
    await expect(nav.locator(".sys")).toContainText("Lee · Default team");
    await nav.getByRole("button", { name: "Close the rail" }).click();
    await expect(nav).not.toBeInViewport();
  });

  test("the closed drawer is out of reach, and the open one is a modal from the keyboard", async ({
    page,
  }) => {
    // Her own person: nobody else's toast answers her Escape first.
    await signIn(page, "Noa", "noa");
    await page.goto("/#/settings");
    await expect(page.getByRole("heading", { level: 1 })).toContainText("Settings");
    const drawer = page.locator("nav.sidebar");
    // Closed, it is off screen: nothing in it takes focus, so Tab never walks thirty links
    // that cannot be seen (the same layout a desktop window gets at 400% zoom).
    await expect(drawer).toHaveAttribute("inert", "");
    await page.locator("body").press("Tab");
    for (let i = 0; i < 12; i++) {
      await page.keyboard.press("Tab");
      expect(
        await page.evaluate(() => Boolean(document.activeElement?.closest("nav.sidebar"))),
        `Tab ${i + 1} stays out of the closed drawer`,
      ).toBe(false);
    }
    // Open from the keyboard: focus moves into the drawer and the page behind it is inert.
    const menu = page.getByRole("button", { name: "Menu" });
    await menu.focus();
    await page.keyboard.press("Enter");
    const nav = rail(page);
    await expect(nav).toBeInViewport();
    await expect(nav.getByRole("button", { name: "Close the rail" })).toBeFocused();
    await expect(page.locator("main")).toHaveAttribute("inert", "");
    await expect(drawer).not.toHaveAttribute("inert", "");
    // Escape closes it (it does not jump to the search field) and focus is back on Menu.
    await page.keyboard.press("Escape");
    await expect(drawer).toHaveAttribute("inert", "");
    await expect(page.locator("main")).not.toHaveAttribute("inert", "");
    await expect(menu).toBeFocused();
    // With a query typed, Escape clears the query first and the drawer stays.
    await page.keyboard.press("Enter");
    const search = nav.getByRole("searchbox", { name: "Search sessions" });
    await search.fill("zz");
    await page.keyboard.press("Escape");
    await expect(search).toHaveValue("");
    await expect(nav).toBeInViewport();
    await page.keyboard.press("Escape");
    await expect(drawer).toHaveAttribute("inert", "");
  });
});

test("the shell names the page, starts with a way past the rail, and its sheets hand focus back", async ({
  page,
}) => {
  await signIn(page, "Kit", "kit");
  // Signed in, home's own title is its heading; the tab is named for the page.
  await expect(page.getByRole("heading", { level: 1, name: "Home" })).toBeVisible();
  await expect(page).toHaveTitle("Home · Henosis");
  await page.goto("/#/p/default");
  await expect(page.getByRole("heading", { level: 1 })).toContainText("Default project");
  await expect(page).toHaveTitle("Default project · Henosis");
  await expect(page.getByRole("main")).toBeVisible();
  // The first stop is the skip link; it lands on the content, not in the rail's thirty links.
  await page.reload();
  await expect(page.getByRole("heading", { level: 1 })).toContainText("Default project");
  await page.keyboard.press("Tab");
  const skip = page.getByRole("button", { name: "Skip to content" });
  await expect(skip).toBeFocused();
  await expect(skip).toBeInViewport();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("main")).toBeFocused();

  // The shortcut sheet: focus goes in, Tab stays in, Escape hands focus back where it was.
  const from = rail(page).getByRole("link", { name: "Overview" });
  await from.focus();
  await page.keyboard.press("?");
  const sheet = page.getByRole("dialog", { name: "Keyboard shortcuts" });
  await expect(sheet.getByRole("button", { name: "Close" })).toBeFocused();
  // A handoff is the baton's, in the baton's words.
  await expect(sheet).toContainText("Hand off, or take the baton");
  await expect(sheet).not.toContainText("accept the fold");
  for (let i = 0; i < 6; i++) {
    await page.keyboard.press("Tab");
    expect(
      await page.evaluate(() => Boolean(document.activeElement?.closest('[role="dialog"]'))),
      `Tab ${i + 1} stays in the sheet`,
    ).toBe(true);
  }
  await page.keyboard.press("Escape");
  await expect(sheet).toHaveCount(0);
  await expect(from).toBeFocused();
  // The palette too, and its footer never shows more rows than it counts.
  await page.keyboard.press("Control+k");
  const palette = page.getByRole("dialog", { name: "Commands" });
  await expect(palette).toBeVisible();
  const [shown, total] = ((await palette.getByText(/^\d+ of \d+/).textContent()) ?? "")
    .split(" of ")
    .map((n) => Number.parseInt(n, 10));
  expect(shown).toBeGreaterThan(0);
  expect(shown).toBeLessThanOrEqual(total ?? 0);
  await page.keyboard.press("Escape");
  await expect(palette).toHaveCount(0);
  await expect(from).toBeFocused();

  // Single-key shortcuts can be switched off: a bare key then does nothing, the chord still does.
  await page.goto("/#/settings");
  const single = page.getByRole("checkbox", { name: "Single-key shortcuts" });
  await expect(single).toBeChecked();
  await single.uncheck();
  await page.getByRole("heading", { level: 1 }).click();
  await page.keyboard.press("?");
  await page.keyboard.press("n");
  await expect(page).toHaveURL(/#\/settings$/);
  await expect(sheet).toHaveCount(0);
  await page.keyboard.press("Control+/");
  await expect(sheet).toContainText("Single-key shortcuts are off.");
  await page.keyboard.press("Escape");
  await expect(sheet).toHaveCount(0);
  await single.check();
  await page.getByRole("heading", { level: 1 }).click();
  await page.keyboard.press("?");
  await expect(sheet).toBeVisible();
});
