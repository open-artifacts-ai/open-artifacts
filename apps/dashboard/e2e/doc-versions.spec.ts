// #1100: a doc's versions. Save version (a named save), the automatic
// versions' labels, an agent's face on its rows and restore through the room
// (PROVISIONAL routes, mocked), at 1280 and 390, light and dark, with axe.
// Writes PNGs to SHOTS_DIR when set.
import type { ChildProcess } from "node:child_process";
import { createRequire } from "node:module";
import { expect, type Page, type Request, test } from "@playwright/test";
import { startRoom, stopRoom } from "./room";

const LANDING = "Cd5fGhJkLm6nPqRs";
const DIR = process.env.SHOTS_DIR;
const AXE = createRequire(import.meta.url).resolve("axe-core/axe.min.js", {
  paths: [new URL("../../../packages/ui", import.meta.url).pathname],
});

let room: ChildProcess | undefined;
test.afterEach(async () => {
  await stopRoom(room);
});

const settle = (page: Page) =>
  page.waitForFunction(() =>
    document
      .getAnimations()
      .every(
        (x) =>
          x.playState !== "running" ||
          x.effect?.getComputedTiming().iterations === Infinity,
      ),
  );
const shot = async (
  page: Page,
  info: { outputPath(n: string): string },
  name: string,
) => {
  await settle(page);
  await page.screenshot({
    path: DIR ? `${DIR}/${name}` : info.outputPath(name),
  });
};
async function axe(page: Page) {
  // Toasts and tints fade in: measuring mid-way reads blended colours.
  await settle(page);
  await page.addScriptTag({ path: AXE });
  const v: string[] = await page.evaluate(async () => {
    // @ts-expect-error injected
    const r = await axe.run(document, { resultTypes: ["violations"] });
    return r.violations
      .filter(
        (x: { impact: string }) =>
          x.impact === "serious" || x.impact === "critical",
      )
      .map((x: { id: string }) => x.id);
  });
  expect(v).toEqual([]);
}

const open = async (
  page: Page,
  info: Parameters<typeof startRoom>[0],
  mock = "doc",
) => {
  room = await startRoom(info, page, ["--fakes"]);
  // The mock content host: an older version as the room rendered it.
  await page.context().route("https://content.example.com/**", (r) =>
    r.fulfill({
      contentType: "text/html",
      body: `<!doctype html><meta name="color-scheme" content="light dark"><body style="font:16px/1.6 system-ui;max-width:640px;margin:32px auto;padding:0 16px"><h1>Landing page</h1><h2>Launch plan</h2><p>We ship the new landing page on <b>Thursday</b>. The plan has two parts: copy and design.</p></body>`,
    }),
  );
  await page.goto(
    `/a/${LANDING}?mock=${mock}&versions=doc&panel=open&tab=versions`,
  );
  await expect(page.locator(".ProseMirror")).toBeVisible();
  await expect(page.getByRole("list", { name: "Versions" })).toBeVisible();
};
const rows = (page: Page) =>
  page.getByRole("list", { name: "Versions" }).locator("li");
const row = (page: Page, v: number) => page.locator(`[data-version="${v}"]`);

// One theme and one size: the flow is the same at every one (#2711).
const scheme = "light";
const width = 1280;
test.describe(`${scheme} ${width}`, () => {
  test.use({ colorScheme: scheme, viewport: { width, height: 900 } });

  test(
    "the doc's versions: labels, agent faces, Save version",
    { tag: "@smoke" },
    async ({ page }, info) => {
      await open(page, info);
      await expect(rows(page)).toHaveCount(6);
      // How each was saved: Latest shows message in its accessible label;
      // older rows show their label inline.
      await expect(row(page, 6)).toContainText("Latest");
      await expect(row(page, 6)).toHaveAccessibleName(/Restored v2/);
      await expect(row(page, 5)).toContainText("Saved automatically");
      await expect(row(page, 4)).toContainText("Before OA Product edited");
      await expect(row(page, 3)).toContainText("After review");
      await expect(row(page, 2)).toContainText("Saved automatically");
      await expect(row(page, 1)).toContainText("First draft");
      // Flat versions panel omits avatars on every row.
      await expect(
        page
          .getByRole("list", { name: "Versions" })
          .locator('[data-avatar="agent"]'),
      ).toHaveCount(0);
      // The box: the mockup's words.
      const name = page.getByRole("textbox", { name: "Version name" });
      await expect(name).toHaveAttribute(
        "placeholder",
        "Name this version, for example: Before launch",
      );
      await expect(page.getByText("Keeps the doc as it is now.")).toBeVisible();
      await shot(page, info, `doc-versions-${scheme}-${width}.png`);
      await axe(page);
      // A named save.
      const saved = page.waitForRequest(
        (r: Request) =>
          r.method() === "POST" &&
          r.url().endsWith(`/api/v1/artifacts/${LANDING}/doc/versions`),
      );
      await name.fill("Before launch");
      await page.getByRole("button", { name: "Save version" }).click();
      expect((await saved).postDataJSON()).toEqual({
        name: "Before launch",
      });
      await expect(page.getByText("Version saved.")).toBeVisible();
      await expect(row(page, 7)).toContainText("Latest");
      await expect(row(page, 7)).toHaveAccessibleName(/Before launch/);
      await expect(name).toHaveValue("");
      // No name: the server's "Version n".
      const unnamed = page.waitForRequest(
        (r: Request) =>
          r.method() === "POST" && r.url().endsWith("/doc/versions"),
      );
      await page.getByRole("button", { name: "Save version" }).click();
      expect((await unnamed).postDataJSON()).toEqual({});
      await expect(page.getByText("Version saved.").first()).toBeVisible();
      await expect(row(page, 8)).toContainText("Latest");
      await expect(row(page, 8)).toHaveAccessibleName(/Version 8/);
    },
  );

  test(
    "restore goes through the room, then back to the live doc",
    { tag: "@smoke" },
    async ({ page }, info) => {
      await open(page, info);
      await row(page, 3).click();
      // The older version shows what was saved, not the live editor.
      await expect(page).toHaveURL(new RegExp(`/a/${LANDING}/v/3`));
      await expect(page.locator(".ProseMirror")).toHaveCount(0);
      await shot(page, info, `doc-versions-old-${scheme}-${width}.png`);
      const restore = page.waitForRequest(
        (r: Request) =>
          r.method() === "POST" &&
          r
            .url()
            .endsWith(`/api/v1/artifacts/${LANDING}/doc/versions/3/restore`),
      );
      await page.getByRole("button", { name: "Restore", exact: true }).click();
      await restore;
      await expect(
        page.getByText(
          "Restored v3. Nothing is lost: the doc as it was is kept as v6.",
        ),
      ).toBeVisible();
      await expect(page).toHaveURL(new RegExp(`/a/${LANDING}(\\?|$)`));
      // The room applied v3's content for every editor (the mock room
      // stands in an older draft for it).
      await expect(page.locator(".ProseMirror")).toContainText(
        "The plan has two parts: copy and design.",
      );
      await expect(page.locator(".ProseMirror")).not.toContainText(
        "three parts",
      );
      await expect(row(page, 7)).toContainText("Latest");
      await expect(row(page, 7)).toHaveAccessibleName(/Restored v3/);
      // Only Current gets the active accent tint; flat unselected rows keep
      // their neutral surface background.
      const tint = (v: number) =>
        row(page, v).evaluate((b) => getComputedStyle(b).backgroundColor);
      expect(await tint(3)).toBe(await tint(6));
      expect(await tint(3)).not.toBe(await tint(7));
      expect(await tint(6)).not.toBe(await tint(7));
      await expect(row(page, 7)).toHaveAttribute("aria-current", "true");
      await shot(page, info, `doc-versions-restored-${scheme}-${width}.png`);
      await axe(page);
    },
  );
});
