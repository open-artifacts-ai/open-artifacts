// #5710 (DoR KM84VGVaxBGjbJgC v3). Run on the real server with
//   OA_E2E_FLAG_OVERRIDES=viewer.top_nav_v2=true,share.panel_v2=true            (flag off)
//   OA_E2E_FLAG_OVERRIDES=viewer.top_nav_v2=true,share.panel_v2=true,viewer.permission_requests=true  (flag on)
// self-hosted (playwright.real.config.ts) and hosted (playwright.hosted.config.ts).
// No sleeps: locators and expectations only. Shots go to the test's output dir.
import {
  type Me,
  R,
  VIEWER_PERMISSION_REQUESTS_FLAG,
  viewerPath,
} from "@oa/shared";
import type { Page } from "@playwright/test";
import {
  APP,
  artifactFrame,
  expect,
  loginAs,
  publishViaApi,
  test,
  uniq,
} from "./fixtures";

const on =
  process.env.OA_E2E_FLAG_OVERRIDES?.split(",").includes(
    `${VIEWER_PERMISSION_REQUESTS_FLAG}=true`,
  ) ?? false;

// Each button makes the call a real page makes. Nothing is called on load, so
// the toolbar can be shot with no requests.
const PAGE = `<!doctype html>
<style>body{font:14px system-ui;margin:40px}button{margin:4px}</style>
<h2>Launch checklist</h2><p>Keep track of what's ready for Friday.</p>
<button id="vote">Save a vote</button>
<button id="mine">Remember me</button>
<button id="who">Who is here</button>
<button id="ask">Ask the agent</button>
<output id="out"></output>
<script>
const out = document.getElementById("out");
const done = (p) => p.then(() => out.textContent = "ok", (e) => out.textContent = e.code || e.message);
window.openArtifacts.ready.then(() => {
  const oa = window.openArtifacts;
  vote.onclick = () => done(oa.db.collection("votes").set("a", { n: 1 }));
  mine.onclick = () => done(oa.storage.set("k", "v"));
  who.onclick = () => done(oa.viewer.get());
  ask.onclick = () => done(oa.agent.request({ label: "Example" }));
  document.body.dataset.ready = "yes";
});
</script>`;

/** The page's frame, once its buttons do something. */
async function readyFrame(page: Page) {
  const frame = artifactFrame(page);
  await expect(frame.locator("body")).toHaveAttribute("data-ready", "yes");
  return frame;
}

const SIZES = [
  { name: "desktop", width: 1280, height: 800 },
  { name: "phone", width: 390, height: 844 },
] as const;

async function mode(page: Page) {
  const me: Me = await (await page.request.get(R.me)).json();
  expect(!!me.instance.hosted).toBe(process.env.OA_E2E_HOSTED === "1");
  expect(me.flags[VIEWER_PERMISSION_REQUESTS_FLAG]).toBe(on);
  expect(me.flags["viewer.top_nav_v2"]).toBe(true);
  return me.instance.hosted ? "hosted" : "self";
}

const dot = (page: Page) => page.locator(".oa-perm-dot");
const prompt = (page: Page) => page.locator("[data-permission-prompt]");

for (const theme of ["light", "dark"] as const) {
  for (const size of SIZES) {
    test(`no requests: the toolbar is untouched (${size.name}, ${theme})`, async ({
      page,
      member,
    }) => {
      const m = await mode(page);
      await page.emulateMedia({ colorScheme: theme });
      await page.setViewportSize(size);
      const { id } = await publishViaApi(member.pat, {
        title: "Launch checklist",
        format: "html",
        content: PAGE,
      });
      await page.goto(viewerPath(id));
      const share = page.getByRole("button", { name: "Share", exact: true });
      await expect(share).toBeVisible();
      await expect(share).toHaveText("");
      await expect(dot(page)).toHaveCount(0);
      await expect(prompt(page)).toHaveCount(0);
      // The frame is loaded, and asks for nothing.
      await expect(artifactFrame(page).locator("#vote")).toBeVisible();
      await expect(artifactFrame(page).locator("h2")).toBeVisible();
      await page.screenshot({
        clip: { x: 0, y: 0, width: size.width, height: 130 },
        path: test.info().outputPath(`zero-${m}-${size.name}-${theme}.png`),
      });
    });
  }
}

test("a page asks for shared data and viewer identity: prompt, dot, Review, explicit switch", async ({
  page,
  member,
}) => {
  test.skip(!on, "needs viewer.permission_requests");
  const m = await mode(page);
  const { id } = await publishViaApi(member.pat, {
    title: "Launch checklist",
    format: "html",
    content: PAGE,
  });
  for (const theme of ["light", "dark"] as const) {
    for (const size of SIZES) {
      const tag = `${m}-${size.name}-${theme}`;
      await page.emulateMedia({ colorScheme: theme });
      await page.setViewportSize(size);
      await page.goto(viewerPath(id));
      const frame = await readyFrame(page);
      await expect(frame.locator("#vote")).toBeVisible();
      await expect(dot(page)).toHaveCount(0);

      // One request.
      await frame.getByRole("button", { name: "Save a vote" }).click();
      await expect(frame.locator("#out")).toHaveText("capability_denied");
      await expect(prompt(page)).toContainText(
        "Page requests shared data access",
      );
      await expect(
        page.getByRole("button", { name: "Share, 1 permission requested" }),
      ).toBeVisible();
      await page.screenshot({ path: test.info().outputPath(`one-${tag}.png`) });

      // Two: the viewer identity is a second request.
      await frame.getByRole("button", { name: "Who is here" }).click();
      await expect(prompt(page)).toContainText("2 permissions requested");
      await page.screenshot({ path: test.info().outputPath(`two-${tag}.png`) });

      // Dismiss: the dot stays, focus goes to Share.
      await page
        .getByRole("button", { name: "Dismiss permission notice" })
        .click();
      await expect(prompt(page)).toHaveCount(0);
      await expect(dot(page)).toBeVisible();
      await expect(
        page.getByRole("button", { name: "Share, 2 permissions requested" }),
      ).toBeFocused();
      await page.screenshot({
        path: test.info().outputPath(`dismissed-${tag}.png`),
      });

      // The paper plane opens the compact menu, with the count that jumps.
      await page.getByRole("button", { name: /^Share, / }).click();
      const popover = page.getByRole("dialog", { name: "Share artifact" });
      await expect(popover.getByText("Add people")).toHaveCount(0);
      await page.screenshot({
        path: test.info().outputPath(`compact-${tag}.png`),
      });
      await popover
        .getByRole("button", { name: /2 permissions requested/ })
        .click();
      const dataSwitch = popover.getByRole("switch", {
        name: "Shared page data",
      });
      await expect(dataSwitch).toBeFocused();
      await expect(dataSwitch).toHaveAttribute("aria-checked", "false");
      await expect(popover.getByText("Add people")).toBeVisible();
      await expect(
        popover.getByText("This page asked for viewer identity."),
      ).toBeVisible();
      await page.screenshot({
        path: test.info().outputPath(`review-${tag}.png`),
      });
      await page.keyboard.press("Escape");
      await expect(popover).toHaveCount(0);

      // Turn it on only by choosing it; the revoke at the end resets the page.
      await page.getByRole("button", { name: /^Share, / }).click();
      await popover
        .getByRole("button", { name: /2 permissions requested/ })
        .click();
      await popover.getByRole("switch", { name: "Shared page data" }).click();
      await expect(
        popover.getByText("Shared page data enabled."),
      ).toBeVisible();
      // The summary wraps under the heading inside the fixed-width menu.
      const summary = popover.getByText("1 active · 1 requested");
      await expect(summary).toBeVisible();
      const menu = await popover.boundingBox();
      // Its parent holds the chevron too.
      const line = await summary.locator("..").boundingBox();
      expect((line?.x ?? 0) + (line?.width ?? 0) + 8).toBeLessThanOrEqual(
        (menu?.x ?? 0) + (menu?.width ?? 0),
      );
      await expect(
        page.getByRole("button", { name: "Share, 1 permission requested" }),
      ).toBeVisible();
      await page.screenshot({
        path: test.info().outputPath(`enabled-${tag}.png`),
      });
      await popover.getByRole("button", { name: "Close share" }).click();
      await expect(popover).toHaveCount(0);
      await expect(page.getByText("Shared page data enabled.")).toBeVisible();
      await page.screenshot({
        path: test.info().outputPath(`confirmed-${tag}.png`),
      });
      // The shell stays on the server's answer after a reload.
      await page.reload();
      await expect(artifactFrame(page).locator("#vote")).toBeVisible();
      await expect(dot(page)).toHaveCount(0);
      // Back to the start for the next shot.
      const res = await page.request.patch(R.artifact(id), {
        headers: { "X-OA-Request": "1" },
        data: { capabilities: { db: false } },
      });
      expect(res.ok(), await res.text()).toBe(true);
    }
  }
});

test("someone who can't change permissions sees no prompt and no dot", async ({
  browser,
  page,
  member,
}) => {
  test.skip(!on, "needs viewer.permission_requests");
  await mode(page);
  const { id } = await publishViaApi(member.pat, {
    title: "Launch checklist",
    format: "html",
    content: PAGE,
  });
  const reader = `reader-${uniq()}@e2e.test`;
  const shared = await fetch(`${APP}${R.shares(id)}`, {
    method: "PUT",
    headers: {
      authorization: `Bearer ${member.pat}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({ email: reader, role: "viewer" }),
  });
  expect(shared.ok, await shared.text()).toBe(true);
  const ctx = await browser.newContext({ baseURL: APP });
  const other = await ctx.newPage();
  await loginAs(other, reader, "member");
  await other.goto(viewerPath(id));
  const frame = await readyFrame(other);
  await frame.getByRole("button", { name: "Save a vote" }).click();
  await expect(frame.locator("#out")).toHaveText("capability_denied");
  await frame.getByRole("button", { name: "Who is here" }).click();
  await expect(dot(other)).toHaveCount(0);
  await expect(prompt(other)).toHaveCount(0);
  await expect(other.locator("[data-permission-cue]")).toHaveCount(0);
  await other.screenshot({ path: test.info().outputPath("reader.png") });
  await ctx.close();
});

const agentOn =
  process.env.OA_E2E_FLAG_OVERRIDES?.split(",").includes(
    "artifacts.agent_actions=true",
  ) ?? false;

for (const size of SIZES) {
  test(`Review brings the identity switch and its warning into the menu (${size.name})`, async ({
    page,
    member,
  }) => {
    test.skip(!on, "needs viewer.permission_requests");
    await mode(page);
    await page.setViewportSize(size);
    const { id } = await publishViaApi(member.pat, {
      title: "Launch checklist",
      format: "html",
      content: PAGE,
    });
    await page.goto(viewerPath(id));
    const frame = await readyFrame(page);
    await frame.getByRole("button", { name: "Who is here" }).click();
    await expect(prompt(page)).toContainText(
      "Page requests viewer names and emails",
    );
    await page.getByRole("button", { name: "Review" }).click();
    const popover = page.getByRole("dialog", { name: "Share artifact" });
    const identity = popover.getByRole("switch", {
      name: "See who is viewing",
    });
    await expect(identity).toBeFocused();
    const warning = popover.getByText("This page asked for viewer identity.");
    await expect(warning).toBeVisible();
    // Inside the scroll container once the menu has settled, before any click.
    await expect(async () => {
      const menu = await popover.boundingBox();
      const sw = await identity.boundingBox();
      const note = await warning.boundingBox();
      expect(menu && sw && note).toBeTruthy();
      const top = (menu?.y ?? 0) - 1;
      const bottom = (menu?.y ?? 0) + (menu?.height ?? 0) + 1;
      for (const box of [sw, note]) {
        expect(box?.y ?? -1).toBeGreaterThanOrEqual(top);
        expect((box?.y ?? 0) + (box?.height ?? 0)).toBeLessThanOrEqual(bottom);
      }
    }).toPass();
    await page.screenshot({
      path: test.info().outputPath(`identity-${size.name}.png`),
    });
  });
}

// The same document keeps talking to the shell after a save, failed or not.
for (const status of [500, 200]) {
  test(`after a save answered ${status} the same frame's next call reaches the prompt`, async ({
    page,
    member,
  }) => {
    test.skip(!on, "needs viewer.permission_requests");
    await mode(page);
    await page.setViewportSize({ width: 390, height: 844 });
    const { id } = await publishViaApi(member.pat, {
      title: "Launch checklist",
      format: "html",
      content: PAGE,
    });
    if (status === 500)
      await page.route(`**${R.artifact(id)}`, (route) =>
        route.request().method() === "PATCH"
          ? route.fulfill({
              status,
              json: { error: { code: "internal", message: "Boom" } },
            })
          : route.fallback(),
      );
    await page.goto(viewerPath(id));
    const frame = await readyFrame(page);
    const iframe = page.locator("iframe.oa-vframe");
    await frame.getByRole("button", { name: "Save a vote" }).click();
    await expect(prompt(page)).toContainText(
      "Page requests shared data access",
    );
    const src = await iframe.getAttribute("src");
    await page.getByRole("button", { name: "Review" }).click();
    const popover = page.getByRole("dialog", { name: "Share artifact" });
    await popover.getByRole("switch", { name: "Shared page data" }).click();
    await expect(
      popover.getByText(
        status === 200 ? "Shared page data enabled." : /Couldn.t save/,
      ),
    ).toBeVisible();
    await popover.getByRole("button", { name: "Close share" }).click();
    await frame.getByRole("button", { name: "Who is here" }).click();
    await expect(frame.locator("#out")).toHaveText("capability_denied");
    await expect(prompt(page)).toContainText(
      status === 200
        ? "Page requests viewer names and emails"
        : "2 permissions requested",
    );
    await expect(iframe).toHaveAttribute("src", src ?? "");
  });
}

test("the page API's agent.request is the third request and still rejects", async ({
  page,
  member,
}) => {
  test.skip(
    !on || !agentOn,
    "needs viewer.permission_requests and artifacts.agent_actions",
  );
  await mode(page);
  const { id } = await publishViaApi(member.pat, {
    title: "Launch checklist",
    format: "html",
    content: PAGE,
  });
  await page.goto(viewerPath(id));
  const frame = await readyFrame(page);
  await frame.getByRole("button", { name: "Save a vote" }).click();
  await frame.getByRole("button", { name: "Who is here" }).click();
  await expect(prompt(page)).toContainText("2 permissions requested");
  await frame.getByRole("button", { name: "Ask the agent" }).click();
  await expect(frame.locator("#out")).toHaveText("capability_denied");
  await expect(prompt(page)).toContainText("3 permissions requested");
});
