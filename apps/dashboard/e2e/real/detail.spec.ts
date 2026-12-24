/// <reference types="node" />
import { join } from "node:path";
import { R } from "@oa/shared";
import type { Locator, Page } from "@playwright/test";
import {
  APP,
  artifactFrame,
  expect,
  publishViaApi,
  test,
  uniq,
} from "./fixtures";

/**
 * A thumbnail can 404 while the server is still rendering the new version's
 * image; the card shows its placeholder, so that is expected, not a problem.
 */
const thumbPending = (url: string, status: number) =>
  status === 404 &&
  /\/api\/v1\/artifacts\/[^/]+\/thumbnail$/.test(new URL(url).pathname);

/**
 * The Library header asks for the team list, which the
 * server serves to an interactive browser session only (interactiveSession).
 * This suite signs in through the dev login, which is not one, so it answers
 * 404 here by design; a real sign-in gets the list.
 */
const teammatesRefused = (url: string, status: string) =>
  new URL(url).pathname === "/api/v1/me/teammates" && /404/.test(status);

/** Console errors and failed /api requests seen during the test. */
function watch(page: Page) {
  const problems: string[] = [];
  page.on("console", (m) => {
    if (m.type() !== "error") return;
    // Chrome's "Failed to load resource" line for a pending thumbnail.
    const at = m.location().url;
    if (at && /\/thumbnail(\?|$)/.test(at) && /404/.test(m.text())) return;
    if (at && teammatesRefused(at, m.text())) return;
    problems.push(`console: ${m.text()}`);
  });
  page.on("pageerror", (e) => problems.push(`pageerror: ${e.message}`));
  page.on("requestfailed", (r) => {
    // A request the browser cancels on navigation is not a failure; real errors still are.
    const aborted = /ERR_ABORTED|cancelled/i.test(r.failure()?.errorText ?? "");
    if (!aborted && new URL(r.url()).pathname.startsWith("/api/"))
      problems.push(`failed: ${r.method()} ${r.url()}`);
  });
  page.on("response", (r) => {
    if (
      new URL(r.url()).pathname.startsWith("/api/") &&
      r.status() >= 400 &&
      !thumbPending(r.url(), r.status()) &&
      !teammatesRefused(r.url(), String(r.status()))
    )
      problems.push(`${r.status()}: ${r.request().method()} ${r.url()}`);
  });
  return problems;
}

/** The viewer for `id` is fully up: title bar, framed content and side panel. */
async function expectDetail(
  page: Page,
  id: string,
  title: string,
  heading: string,
) {
  await expect(page).toHaveURL(new RegExp(`/a/${id}(/v/1)?(\\?|$)`));
  await expect(
    page
      .locator("[data-topnav-bar2]")
      .getByRole("heading", { level: 1, name: title }),
  ).toBeVisible();
  await expect(
    artifactFrame(page).getByRole("heading", { level: 1, name: heading }),
  ).toBeVisible();
  // The version chip toggles the version history panel (#471, TopNavV2).
  const toggle = page.getByRole("button", {
    name: /^v\d+, the latest version$/,
  });
  await toggle.click();
  const panel = page.getByRole("complementary", { name: "Side panel" });
  await expect(panel.getByText("Version history")).toBeVisible();
  await expect(panel.getByRole("list", { name: "Versions" })).toBeVisible();
  await toggle.click();
  await expect(panel).toHaveCount(0);
}

/**
 * Opens a library page and returns once it has stopped moving. This member has
 * a card still open (an agent connected, steps left), so the settled page is
 * the one where the card has rendered (`data-member`): its answer decides how
 * much room it takes above the results, and a connected member's card is
 * shorter than its placeholder, so the results move up when it commits. A box
 * measured before that is in the wrong place for a click aimed by coordinates.
 */
async function openLibrary(page: Page, path: string) {
  await page.goto(path);
  await expect(page.locator("section[data-member]")).toBeVisible();
  await expect(page.locator("[data-member-slot]")).toHaveCount(0);
}

/** Let the browser receive the real same-origin response, but hold the SPA's
 * JSON read until the test releases it. A different-port proxy violates CSP. */
async function holdOnboarding(page: Page) {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.exposeFunction("waitForOnboardingBody", () => gate);
  await page.addInitScript((path) => {
    const readJson = Response.prototype.json;
    Response.prototype.json = async function () {
      if (this.url && new URL(this.url).pathname === path)
        await (
          window as unknown as { waitForOnboardingBody(): Promise<void> }
        ).waitForOnboardingBody();
      return readJson.call(this);
    };
  }, R.onboarding);
  return release;
}

/**
 * A mouse click aimed at `target`'s centre that waits for the navigation it
 * causes. The aim is retaken until the point really lands inside the card (or
 * row) titled `title`: the library settles after it renders, so a box read a
 * moment earlier can point at whatever moved there, and that click opens the
 * wrong page (#3097). Never a locator click: a thumbnail must be reachable
 * where the user aims, whatever covers it.
 */
async function clickToDetail(
  page: Page,
  id: string,
  title: string,
  target: Locator,
) {
  let point = { x: 0, y: 0 };
  await expect(async () => {
    const box = await inView(target);
    point = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
    const onTitle = await page.evaluate(
      ({ x, y, t }) =>
        (
          document.elementFromPoint(x, y)?.closest("article")?.textContent ?? ""
        ).includes(t),
      { ...point, t: title },
    );
    expect(onTitle).toBe(true);
  }).toPass();
  await Promise.all([
    page.waitForURL(new RegExp(`/a/${id}(/v/1)?(\\?|$)`)),
    page.mouse.click(point.x, point.y),
  ]);
}

/** The element's box once it's on screen and scrolled into view (retried: the list may re-render as it settles). */
async function inView(l: Locator) {
  // A member's Get started slot (#2632) settles first: the card that
  // replaces it can be shorter and move the results up.
  await expect(l.page().locator("[data-member-slot]")).toHaveCount(0);
  let box: { x: number; y: number; width: number; height: number } | null =
    null;
  await expect(async () => {
    await l.scrollIntoViewIfNeeded({ timeout: 2_000 });
    box = await l.boundingBox();
    expect(box).not.toBeNull();
  }).toPass();
  if (!box) throw new Error("no box");
  return box as { x: number; y: number; width: number; height: number };
}

test("a thumbnail click after a late onboarding answer still opens the detail", {
  tag: "@smoke",
}, async ({ page, member }) => {
  const a = {
    title: `Late ${uniq()}`,
    heading: "Hello late",
  };
  const made = await publishViaApi(member.pat, {
    title: a.title,
    format: "html",
    content: `<!doctype html><h1>${a.heading}</h1>`,
  });
  // The state that moves a settled-looking page: this browser remembers "no
  // card" for the member (an earlier load saw it finished), so no placeholder
  // holds the room while the answer is out; the answer then opens the card.
  const me = (await (await page.request.get(`${APP}${R.me}`)).json()) as {
    user: { id: string };
  };
  await page.addInitScript((id) => {
    localStorage.setItem(`oa.onboarding.no-card.${id}`, "1");
  }, me.user.id);
  const release = await holdOnboarding(page);
  try {
    const headersSeen = page.waitForResponse(
      (r) =>
        new URL(r.url()).pathname === R.onboarding &&
        r.request().method() === "GET",
    );
    let resolved = false;
    const opened = openLibrary(page, "/").then(() => {
      resolved = true;
    });
    // What an earlier readiness check settled on: the answer's headers seen,
    // no placeholder, two frames. The test observes that state itself.
    await headersSeen;
    await expect(page.locator("[data-member-slot]")).toHaveCount(0);
    await page.evaluate(
      () =>
        new Promise<void>((done) =>
          requestAnimationFrame(() => requestAnimationFrame(() => done())),
        ),
    );
    // The body is still out, so the card has not rendered and openLibrary is
    // still waiting: the page is not settled there.
    await expect(page.locator("section[data-member]")).toHaveCount(0);
    expect(resolved).toBe(false);
    release();
    await opened;
  } finally {
    // Release a pending read even if an assertion fails.
    release();
  }
  const thumb = page
    .locator("article.lib-card")
    .filter({ hasText: a.title })
    .locator(".lib-thumb");
  await clickToDetail(page, made.id, a.title, thumb);
  await expectDetail(page, made.id, a.title, a.heading);
});

test("library → detail: card, thumbnail and deep links", {
  tag: "@smoke",
}, async ({ page, member }) => {
  const problems = watch(page);
  const tag = uniq();
  const html = {
    title: `Page ${tag}`,
    heading: "Hello page",
    ...(await publishViaApi(member.pat, {
      title: `Page ${tag}`,
      format: "html",
      content:
        '<!doctype html><h1>Hello page</h1><p id="out">waiting</p><script>document.getElementById("out").textContent = "script ran";</script>',
    })),
  };
  const md = {
    title: `Notes ${tag}`,
    heading: "Hello notes",
    ...(await publishViaApi(member.pat, {
      title: `Notes ${tag}`,
      format: "markdown",
      content: "# Hello notes\n\nBody.",
    })),
  };
  const card = (title: string) =>
    page.locator("article.lib-card").filter({ hasText: title });

  for (const a of [html, md]) {
    // The title link.
    await openLibrary(page, "/");
    await card(a.title).getByRole("link", { name: a.title }).click();
    await expectDetail(page, a.id, a.title, a.heading);
    if (a === html)
      await expect(artifactFrame(page).locator("#out")).toHaveText(
        "script ran",
      );

    // The thumbnail, where a user naturally clicks.
    await openLibrary(page, "/");
    // A mouse click where the user aims, not a locator click: whatever covers the
    // thumbnail (the card's link) must take it. In view first: a member's Get
    // started card (#2632) can push it below the fold.
    const thumb = card(a.title).locator(".lib-thumb");
    await clickToDetail(page, a.id, a.title, thumb);
    await expectDetail(page, a.id, a.title, a.heading);

    // Deep links.
    await page.reload();
    await expectDetail(page, a.id, a.title, a.heading);
    await page.goto(`/a/${a.id}/v/1`);
    await expectDetail(page, a.id, a.title, a.heading);

    // List view: the row's timestamp, away from the title.
    await openLibrary(page, "/?view=list");
    const time = page
      .locator("article.lib-row")
      .filter({ hasText: a.title })
      .locator("time");
    await clickToDetail(page, a.id, a.title, time);
    await expectDetail(page, a.id, a.title, a.heading);
  }

  // Phone width: no horizontal page scroll; title bar and frame on screen.
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`/a/${html.id}`);
  await expect(
    artifactFrame(page).getByRole("heading", { name: html.heading }),
  ).toBeVisible();
  await expect(page.locator("[data-topnav-mobile]")).toBeInViewport();
  await expect(page.locator("iframe.oa-vframe")).toBeInViewport();
  const overflow = await page.evaluate(
    () =>
      document.documentElement.scrollWidth -
      document.documentElement.clientWidth,
  );
  expect(overflow).toBeLessThanOrEqual(0);

  expect(problems).toEqual([]);

  const shots = process.env.OA_E2E_SHOTS;
  if (shots && test.info().project.name === "chromium")
    for (const width of [1280, 390])
      for (const scheme of ["light", "dark"] as const) {
        await page.setViewportSize({ width, height: width > 400 ? 800 : 844 });
        await page.emulateMedia({ colorScheme: scheme });
        await page.goto(
          `/a/${html.id}${width > 400 ? "?panel=open&tab=versions" : ""}`,
        );
        await expect(
          artifactFrame(page).getByRole("heading", { name: html.heading }),
        ).toBeVisible();
        await page.screenshot({
          path: join(shots, `detail-${width}-${scheme}.png`),
        });
      }
});
