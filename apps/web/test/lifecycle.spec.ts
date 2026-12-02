import { expect, type Page, test } from "@playwright/test";

/**
 * A session's life, in the browser, on a server of workspaces: a session that finished holds
 * no files, so the next session in the same project writes the same files without being
 * refused; the project opens no contention between them; and the counts the server answers
 * say that both are open and neither is live.
 */
const WEB_PORT = Number(process.env.HENOSIS_SMOKE_PORT ?? 4173) + 1;
test.use({ baseURL: `http://127.0.0.1:${WEB_PORT}` });
test.describe.configure({ timeout: 120_000 });

const token = () => Date.now().toString(36).slice(-4);

async function signIn(page: Page, name: string, userId: string) {
  await page.goto("/");
  await page.getByLabel("Your name").fill(name);
  await page.getByLabel("User id").fill(userId);
  await page.getByRole("button", { name: "Continue" }).click();
  await expect(page.getByText(`Signed in as ${name}`)).toBeVisible();
}

/** Open a session by its route, give it the goal, and wait for the agent to finish. */
async function runToDone(page: Page, project: string, session: string, goal: string) {
  await page.goto(`/#/p/${project}/s/${session}`);
  const box = page.getByLabel("Directive", { exact: true });
  await expect(box).toBeVisible();
  await box.fill(goal);
  await box.press("Enter");
  const conversation = page.getByLabel("Conversation");
  await expect(conversation).toContainText(goal);
  await expect(conversation).toContainText("Done: plan", { timeout: 45_000 });
}

test("a second session writes the files a finished session wrote, and nothing is left held or contended", async ({
  page,
}) => {
  const t = token();
  const ana = `ana-l${t}`;
  const org = `calm-${t}`;
  const project = `${org}-main`;
  await signIn(page, "Ana", ana);
  await page.getByLabel("Workspace name").fill(`Calm ${t}`);
  await page.getByRole("button", { name: "Create workspace" }).click();
  await expect(page.getByRole("button", { name: /^General/ })).toBeVisible();

  const goal = `Build a doubling helper ${t}`;
  await runToDone(page, project, `first-${t}`, goal);
  // The same goal writes the same files. Before, the second session was refused PLAN.md,
  // held by the first for ever, and stopped on it.
  await runToDone(page, project, `second-${t}`, goal);
  const conversation = page.getByLabel("Conversation");
  await expect(conversation).not.toContainText("is held by");
  await expect(conversation).not.toContainText("was refused");

  // What the server answers a list with: two sessions, both open, neither live, nothing
  // held, nothing contended; a row carries no brief, the one row does.
  const rail = (await (await page.request.get(`/api/rail?user=${ana}`)).json()) as {
    projects: {
      projectId: string;
      sessions: number;
      open: number;
      live: number;
      contentions: number;
      claims: number;
      recent: { sessionId: string; phase: string }[];
    }[];
  };
  const mine = rail.projects.find((p) => p.projectId === project);
  expect(mine).toMatchObject({ sessions: 2, open: 2, live: 0, contentions: 0, claims: 0 });
  expect(mine?.recent.map((r) => r.phase)).toEqual(["rested", "rested"]);
  const glance = (await (await page.request.get(`/api/glance?user=${ana}`)).json()) as {
    agents: { open: number; live: number };
  };
  expect(glance.agents).toMatchObject({ open: 2, live: 0 });
  const rows = (await (
    await page.request.get(`/api/projects/${project}/sessions?user=${ana}`)
  ).json()) as { sessionId: string; briefs: unknown[]; phase: string }[];
  expect(rows.map((r) => [r.briefs.length, r.phase])).toEqual([
    [0, "rested"],
    [0, "rested"],
  ]);

  // The project page agrees: both sessions are listed and no contention waits for anyone.
  await page.goto(`/#/p/${project}`);
  await expect(page.getByText(`second-${t}`).first()).toBeVisible();
  await expect(page.getByText(/contentions? waits? for you/)).toHaveCount(0);
});
