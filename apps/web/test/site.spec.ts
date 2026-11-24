import { expect, type Locator, type Page, test } from "@playwright/test";

/**
 * The landing page (site/index.html), opened as the file it is: no server and no build stand
 * between the page and a visitor. The hero keeps the page's side gutter at every width and
 * lines up with the header and the sections; the header is one line of words that never wrap,
 * with the section links in a row of their own once the top row is full, so a phone reaches
 * every section from the top; the theme toggle remembers its choice under the app's key; and
 * the footer's tagline keeps a readable measure.
 */
const SITE = new URL("../../../site/index.html", import.meta.url).href;
const WIDTHS = [390, 600, 768, 880, 1024, 1280, 1440];
const SECTIONS = ["Session", "Council", "Plan first", "Workspace", "Editions"];

const left = (page: Page, selector: string) =>
  page.locator(selector).evaluate((el) => Math.round(el.getBoundingClientRect().left));
const right = (page: Page, selector: string) =>
  page.locator(selector).evaluate((el) => Math.round(el.getBoundingClientRect().right));
/** How many lines an element's words take: one rectangle of its text per line box. */
const linesOf = (target: Locator) =>
  target.evaluate((el) => {
    const range = document.createRange();
    range.selectNodeContents(el);
    return new Set([...range.getClientRects()].map((r) => Math.round(r.top))).size;
  });

test("the hero keeps the page's gutter and the header's words stay on one line, 390 to 1440", async ({
  page,
}) => {
  const nav = page.getByRole("navigation", { name: "Site" });
  for (const width of WIDTHS) {
    await page.setViewportSize({ width, height: 900 });
    await page.goto(SITE);
    await expect(page.getByRole("heading", { level: 1 })).toHaveText(
      "One team, people and agents.",
    );

    // One gutter: the hero's words start under the brand and its stage ends under the button.
    const gutter = await left(page, ".nav .brand");
    expect(gutter, `gutter at ${width}`).toBe(
      width <= 480 ? 16 : Math.max(32, (width - 1160) / 2 + 32),
    );
    expect(await left(page, ".hero .kicker"), `kicker at ${width}`).toBe(gutter);
    expect(await left(page, ".hero h1"), `h1 at ${width}`).toBe(gutter);
    expect(await right(page, ".hero .stage"), `stage at ${width}`).toBe(width - gutter);
    expect(await left(page, "#session .copy"), `section at ${width}`).toBe(gutter);

    // Nothing in the header wraps: every word of it is one line tall.
    const open = nav.getByRole("link", { name: "Open the app" });
    await expect(open).toBeVisible();
    expect(await linesOf(open), `the button's lines at ${width}`).toBe(1);
    for (const name of SECTIONS) {
      const link = nav.getByRole("link", { name, exact: true });
      await expect(link, `${name} at ${width}`).toBeVisible();
      expect(await linesOf(link), `${name}'s lines at ${width}`).toBe(1);
    }

    // And the page never scrolls sideways.
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth),
      `page width at ${width}`,
    ).toBe(width);
  }
});

test("on a phone every section is one touch from the top", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(SITE);
  const nav = page.getByRole("navigation", { name: "Site" });
  // The row sits under the brand, not beside it, and its last link is inside the screen.
  const brand = await nav.getByRole("link", { name: "Henosis, home" }).boundingBox();
  const first = await nav.getByRole("link", { name: "Session", exact: true }).boundingBox();
  const last = await nav.getByRole("link", { name: "Editions", exact: true }).boundingBox();
  expect(first?.y ?? 0).toBeGreaterThan((brand?.y ?? 0) + (brand?.height ?? 0));
  expect((last?.x ?? 0) + (last?.width ?? 0)).toBeLessThanOrEqual(390);
  expect(first?.height ?? 0).toBeGreaterThanOrEqual(40);

  await nav.getByRole("link", { name: "Editions", exact: true }).click();
  await expect(page).toHaveURL(/#editions$/);
  await expect(
    page.getByRole("heading", {
      name: "The same product from two people to a company of thousands.",
    }),
  ).toBeInViewport();
});

test("a theme chosen on the page is the one the app reads, and its night is the app's", async ({
  page,
}) => {
  await page.emulateMedia({ colorScheme: "light" });
  await page.goto(SITE);
  await page.getByRole("button", { name: "Switch to the dark theme" }).click();
  await expect(page.getByRole("button", { name: "Switch to the light theme" })).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  // apps/web/src/theme.ts reads this key and these two words.
  expect(await page.evaluate(() => localStorage.getItem("henosis.theme"))).toBe("dark");
  await expect(page.locator("body")).toHaveCSS("background-color", "rgb(18, 24, 38)");
  // The choice outlives the visit.
  await page.reload();
  await expect(page.getByRole("button", { name: "Switch to the light theme" })).toBeVisible();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
});

test("the footer's tagline keeps its measure and a name stays whole", async ({ page }) => {
  for (const width of [768, 860, 1000, 1280]) {
    await page.setViewportSize({ width, height: 900 });
    await page.goto(SITE);
    const tag = await page.locator("footer .tag").boundingBox();
    expect(tag?.width ?? 0, `tagline at ${width}`).toBeGreaterThanOrEqual(280);
    const name = page.locator(".synth .dissent b");
    await expect(name).toHaveText("Bo's agent");
    expect(await linesOf(name), `the dissent's name at ${width}`).toBe(1);
  }
  // The footer's links go where they say: the repository and the thesis, not back to the top.
  const footer = page.getByRole("contentinfo");
  await expect(footer.getByRole("link", { name: "GitHub" })).toHaveAttribute(
    "href",
    "https://github.com/raghavked/tech",
  );
  await expect(footer.getByRole("link", { name: "Thesis" })).toHaveAttribute(
    "href",
    /docs\/00_thesis_one_pager\.md$/,
  );
  await expect(footer).toContainText("Licence not yet chosen; all rights reserved.");
});
