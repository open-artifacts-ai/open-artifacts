// #4296 (P0): /@<handle>/<slug> in a real browser against the real server.
// The server resolves and authorizes the slug and serves the shell with
// <meta name="oa-artifact-id">; the dashboard must render the viewer there,
// never its Not found page. artifacts.slug_urls is on for this install
// (fixtures.ts); flag off is the server tests' and the mocked spec's.
import { type ArtifactSummary, AUTH, R } from "@oa/shared";
import type { Page } from "@playwright/test";
import {
  APP,
  artifactFrame,
  expect,
  freshEmail,
  loginAs,
  publishViaApi,
  test,
  uniq,
} from "./fixtures";

const setHandle = async (page: Page) => {
  const handle = `e2e-${uniq()}`;
  const r = await page.request.patch(`${APP}${R.me}`, {
    headers: { "X-OA-Request": "1" },
    data: { handle },
  });
  expect(r.ok(), await r.text()).toBe(true);
  return handle;
};

const slugUrlOf = async (page: Page, id: string) => {
  const r = await page.request.get(`${APP}${R.artifact(id)}`);
  expect(r.ok(), await r.text()).toBe(true);
  const s = (await r.json()) as ArtifactSummary;
  expect(
    s.slugUrl,
    "artifacts.slug_urls is on for the real suite",
  ).toBeTruthy();
  return s.slugUrl as string;
};

const publishPage = (
  pat: string,
  heading: string,
  visibility: "private" | "public" = "private",
) =>
  publishViaApi(pat, {
    title: `${heading} ${uniq()}`,
    format: "markdown",
    content: `# ${heading}\n\nHello.`,
    visibility,
  });

const heading = (page: Page, name: string) =>
  artifactFrame(page).getByRole("heading", { level: 1, name });

/** The viewer owns its chrome: #oa-main.oa-bare, with no Library sidebar. */
const expectBareViewer = async (page: Page) => {
  await expect(page.locator("#oa-main.oa-bare")).toHaveCount(1);
  await expect(page.getByRole("navigation", { name: "Primary" })).toHaveCount(
    0,
  );
};

test("a readable link opened directly renders the artifact, not Not found", {
  tag: "@smoke",
}, async ({ page, member }) => {
  const handle = await setHandle(page);
  const { id } = await publishPage(member.pat, "Readable link");
  const slugUrl = await slugUrlOf(page, id);
  expect(slugUrl.startsWith(`/@${handle}/`)).toBe(true);

  // ?v= reaches the viewer through the readable link too.
  const res = await page.goto(`${slugUrl}?v=1`);
  expect(res?.status()).toBe(200);
  await expect(heading(page, "Readable link")).toBeVisible();
  await expect(page.getByText("Page not found")).toHaveCount(0);
  await expectBareViewer(page);
  expect(new URL(page.url()).pathname).toBe(slugUrl);
  expect(new URL(page.url()).searchParams.get("v")).toBe("1");
});

test("a signed-out visitor opens a public readable link in the bare viewer, with no sign-in bounce", async ({
  page,
  member,
  browser,
}) => {
  await setHandle(page);
  const { id } = await publishPage(member.pat, "Public link", "public");
  const slugUrl = await slugUrlOf(page, id);

  const anon = await browser.newContext();
  try {
    const p = await anon.newPage();
    const logins: string[] = [];
    p.on("request", (r) => {
      if (r.url().includes(AUTH.login)) logins.push(r.url());
    });
    const res = await p.goto(`${slugUrl}?thread=t1`);
    expect(res?.status()).toBe(200);
    await expect(heading(p, "Public link")).toBeVisible();
    await expect(p.getByText("Page not found")).toHaveCount(0);
    await expectBareViewer(p);
    expect(new URL(p.url()).pathname).toBe(slugUrl);
    expect(logins).toEqual([]);
  } finally {
    await anon.close();
  }
});

test("an SPA navigation to another readable link resolves it, never the first load's meta", async ({
  page,
  member,
}) => {
  await setHandle(page);
  const a = await publishPage(member.pat, "First page");
  const b = await publishPage(member.pat, "Second page");
  const [urlA, urlB] = [
    await slugUrlOf(page, a.id),
    await slugUrlOf(page, b.id),
  ];

  await page.goto(urlA);
  await expect(heading(page, "First page")).toBeVisible();
  // A marker that survives only if no document load happens.
  await page.evaluate(() => {
    (window as unknown as { __oaSameDoc: boolean }).__oaSameDoc = true;
  });
  const resolved = page.waitForResponse(
    (r) => r.url().includes("/api/v1/resolve-slug/") && r.status() === 200,
  );
  await page.evaluate((to) => window.history.pushState(null, "", to), urlB);
  await resolved;
  await expect(heading(page, "Second page")).toBeVisible();
  await expect(page.getByText("Page not found")).toHaveCount(0);
  expect(
    await page.evaluate(
      () => (window as unknown as { __oaSameDoc?: boolean }).__oaSameDoc,
    ),
  ).toBe(true);
});

test("an old slug 308-redirects to the current one in the browser, keeping the query", async ({
  page,
  member,
}) => {
  const handle = await setHandle(page);
  const { id } = await publishPage(member.pat, "Moved page");
  const oldUrl = await slugUrlOf(page, id);
  const newSlug = `moved-${uniq()}`;
  const r = await page.request.patch(`${APP}${R.artifact(id)}`, {
    headers: { "X-OA-Request": "1" },
    data: { slug: newSlug },
  });
  expect(r.ok(), await r.text()).toBe(true);

  const res = await page.goto(`${oldUrl}?tab=versions`);
  const hop = await res?.request().redirectedFrom()?.response();
  expect(hop?.status()).toBe(308);
  expect(new URL(page.url()).pathname).toBe(`/@${handle}/${newSlug}`);
  expect(new URL(page.url()).searchParams.get("tab")).toBe("versions");
  await expect(heading(page, "Moved page")).toBeVisible();
});

test("a readable link the visitor cannot open, or that does not exist, shows the standard Not found", async ({
  page,
  member,
  browser,
}) => {
  await setHandle(page);
  const { id } = await publishPage(member.pat, "Private page");
  const privateUrl = await slugUrlOf(page, id);

  const other = await browser.newContext();
  try {
    const p2 = await other.newPage();
    await loginAs(p2, freshEmail("slug-other"), "member");
    for (const url of [privateUrl, `${privateUrl}-nope`]) {
      const res = await p2.goto(url);
      expect(res?.status(), url).toBe(404);
      expect(res?.headers().location).toBeUndefined();
      await expect(p2.getByText("Page not found")).toBeVisible();
      await expect(p2.locator("iframe.oa-vframe")).toHaveCount(0);
      await expect(p2.getByText("Private page")).toHaveCount(0);
    }
  } finally {
    await other.close();
  }

  // Signed out: the sign-in flow, coming back to the readable link.
  const anon = await browser.newContext();
  try {
    const p3 = await anon.newPage();
    const login = p3.waitForRequest((r) => r.url().includes(AUTH.login));
    await p3.goto(privateUrl);
    const next = new URL((await login).url()).searchParams.get("next");
    expect(next).toBe(privateUrl);
  } finally {
    await anon.close();
  }
});
