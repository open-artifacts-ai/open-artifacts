// #5257 against a real server and the real content origin: the object overlay,
// the versioned save, and pictures drawn from the published deck. Runs on a
// self-hosted and a hosted install (e2e/hosted/slides-spatial-edit.spec.ts).
import { AUTH, R } from "@oa/shared";
import type { Page } from "@playwright/test";
import {
  BOX_STYLE,
  FIELD_NOTES_HTML,
  FIELD_NOTES_MANIFEST,
} from "../fieldNotesDeck";
import { APP, expect, freshEmail, loginAs, test } from "./fixtures";
import { publishSlides } from "./publishSlides";

const auth = (pat: string) => ({
  authorization: `Bearer ${pat}`,
  "content-type": "application/json",
});

async function publishDeck(
  pat: string,
  title: string,
  html: string,
  manifest: unknown,
  presenterNotes?: Record<string, string>,
) {
  const res = await fetch(APP + R.artifacts, {
    method: "POST",
    headers: auth(pat),
    body: JSON.stringify({
      title,
      format: "slides",
      entry: "index.html",
      files: { "index.html": html, "slides.json": JSON.stringify(manifest) },
      ...(presenterNotes && { presenterNotes }),
    }),
  });
  expect(res.ok, res.ok ? "" : await res.text()).toBe(true);
  return (await res.json()) as { id: string; version: number };
}

/** The deck as the server has it now. */
async function stored(pat: string, id: string) {
  const get = async (path: string) => {
    const res = await fetch(`${APP}/api/v1/artifacts/${id}${path}`, {
      headers: auth(pat),
    });
    expect(res.ok, `${path} ${res.status}`).toBe(true);
    return res;
  };
  const { currentVersion } = (await (await get("")).json()) as {
    currentVersion: number;
  };
  const at = `/versions/${currentVersion}`;
  const [html, manifest, notes] = await Promise.all([
    get(`${at}/files/index.html`).then((r) => r.text()),
    get(`${at}/files/slides.json`).then((r) => r.json()),
    get(`${at}/presenter-notes`).then((r) => r.json()),
  ]);
  return {
    version: currentVersion,
    html,
    manifest: manifest as typeof FIELD_NOTES_MANIFEST,
    notes: (notes as { notes: Record<string, string> }).notes,
  };
}

/** Slides save only from a person's own browser session (dev only, auth.ts ?fresh=1). */
async function signInAsPerson(page: Page, email: string) {
  const q = new URLSearchParams({ email, fresh: "1", next: "/" });
  const res = await page.request.get(`${APP}${AUTH.devLogin}?${q}`, {
    maxRedirects: 0,
  });
  expect(res.status(), await res.text()).toBe(302);
}

const tools = (page: Page) =>
  page.getByRole("toolbar", { name: "Slide objects" });
const frame = (page: Page) => page.frameLocator("iframe.oa-vframe");
const style = (html: string) => /<style>[\s\S]*?<\/style>/.exec(html)?.[0];

for (const width of [1280, 390])
  for (const colorScheme of ["light", "dark"] as const)
    test(`a styled deck is edited on its real slide (${width}, ${colorScheme})`, async ({
      page,
      member,
    }, info) => {
      const me = await (await page.request.get(APP + R.me)).json();
      expect(!!me.instance.hosted).toBe(process.env.OA_E2E_HOSTED === "1");
      const deck = await publishDeck(
        member.pat,
        "Field notes",
        FIELD_NOTES_HTML,
        FIELD_NOTES_MANIFEST,
        { tidal: "Start with the tide table." },
      );
      const shot = (name: string) =>
        page.screenshot({
          path: info.outputPath(`${width}-${colorScheme}-${name}.png`),
          animations: "disabled",
        });
      await signInAsPerson(page, member.email);
      await page.setViewportSize({ width, height: 844 });
      await page.emulateMedia({ colorScheme });
      await page.goto(`/a/${deck.id}`);
      await expect(tools(page)).toBeVisible();
      await expect(
        page.locator("[data-thumb='ready'] img").nth(2),
      ).toBeVisible();

      // Move the title.
      const title = frame(page).locator("h1");
      const box = await title.boundingBox();
      if (!box) throw new Error("no title");
      const at = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
      await page.mouse.move(at.x, at.y);
      await page.mouse.down();
      await page.mouse.move(at.x + 24, at.y + 16, { steps: 6 });
      await page.mouse.up();
      await expect(page.getByLabel("Selected text")).toBeVisible();
      await expect
        .poll(async () => (await stored(member.pat, deck.id)).html)
        .toMatch(/<h1[^>]*translate: /);
      await shot("selected");

      // Color it, then type into it.
      await tools(page).getByRole("button", { name: "Color" }).click();
      await shot("color");
      await page.getByRole("button", { name: "Blue #1743b3" }).click();
      await expect(title).toHaveCSS("color", "rgb(23, 67, 179)");
      const now = await title.boundingBox();
      if (!now) throw new Error("no title");
      await page.mouse.dblclick(now.x + 30, now.y + now.height / 4);
      await expect(tools(page)).toContainText("Editing text");
      await page.keyboard.press("ControlOrMeta+a");
      await page.keyboard.type("Tidal notes");
      await tools(page).getByRole("button", { name: "Done" }).click();
      await expect(
        page.getByRole("button", { name: "Select slide 1 · Tidal notes" }),
      ).toBeVisible();

      // Insert a shape after typing: the two kinds of save follow each other cleanly.
      await tools(page).getByRole("button", { name: "Insert shape" }).click();
      await page.getByRole("button", { name: "Rectangle" }).click();
      await expect(page.getByLabel("Selected shape")).toBeVisible();
      await expect
        .poll(async () => (await stored(member.pat, deck.id)).html)
        .toContain('data-oa-el-id="rectangle');
      await expect(page.locator("[data-slide-notice]")).toHaveCount(0);
      await expect(page.locator("[data-slides-error-banner]")).toHaveCount(0);

      const after = await stored(member.pat, deck.id);
      expect(style(after.html)).toBe(style(FIELD_NOTES_HTML));
      expect(after.html.match(/<path /g)).toHaveLength(
        FIELD_NOTES_HTML.match(/<path /g)?.length ?? 0,
      );
      expect(after.html).not.toMatch(
        /contenteditable|data-oa-inline-leaf|data-oa-thumb/,
      );
      expect(after.manifest.slides.map((s) => s.title)).toEqual([
        "Tidal notes",
        "Drift",
        "Beyond the shore",
        "Current",
      ]);
      expect(after.notes).toEqual({ tidal: "Start with the tide table." });

      // The saved deck opens the same way for the next reader.
      await page.reload();
      await expect(title).toHaveText("Tidal notes");
      await expect(title).toHaveCSS("color", "rgb(23, 67, 179)");
      await expect(tools(page)).toBeVisible();
      expect(
        await page.evaluate(() => document.documentElement.scrollWidth),
      ).toBeLessThanOrEqual(width);
      await shot("reloaded");
    });

test("a published export with scripts, fonts and a scaled frame is edited and pictured", async ({
  page,
  member,
}, info) => {
  const deck = await publishSlides(member);
  await signInAsPerson(page, member.email);
  await page.goto(`/a/${deck.id}`);
  await expect(page.locator("[data-slides-filmstrip]")).toBeVisible();
  await expect(page.locator("[data-thumb='ready'] img").nth(1)).toBeVisible();

  // Its layout lives in a large stylesheet: it stays on the real frame, which
  // the player scales from 1920px.
  await expect(tools(page)).toBeVisible();
  await expect(page.locator("[data-slides-visual-canvas]")).toHaveCount(0);
  const text = frame(page).locator(".os-page:not([hidden]) h1");
  const box = await text.boundingBox();
  if (!box) throw new Error("no heading");
  const at = { x: box.x + 20, y: box.y + box.height / 4 };
  await page.mouse.move(at.x, at.y);
  await page.mouse.down();
  await page.mouse.move(at.x + 30, at.y + 10, { steps: 6 });
  await page.mouse.up();
  await expect
    .poll(async () => (await text.boundingBox())?.x ?? 0)
    .toBeGreaterThan(box.x + 25);
  await page.screenshot({ path: info.outputPath("export.png") });
});

test("someone with view access gets the pictures but cannot edit", async ({
  page,
  member,
}) => {
  const deck = await publishDeck(
    member.pat,
    "Field notes",
    FIELD_NOTES_HTML,
    FIELD_NOTES_MANIFEST,
  );
  const guest = freshEmail("slides-viewer");
  const share = await fetch(APP + R.shares(deck.id), {
    method: "PUT",
    headers: auth(member.pat),
    body: JSON.stringify({ email: guest, role: "viewer" }),
  });
  expect(share.ok, share.ok ? "" : await share.text()).toBe(true);
  const before = await stored(member.pat, deck.id);

  await loginAs(page, guest, "guest");
  await signInAsPerson(page, guest);
  await page.goto(`/a/${deck.id}`);
  const title = frame(page).locator("h1");
  await expect(title).toHaveText("Tidal forms");
  await expect(
    page.getByRole("button", { name: "Next", exact: true }),
  ).toBeVisible();
  await expect(tools(page)).toHaveCount(0);
  await title.click();
  await expect(page.locator(".oa-slide-outline")).toHaveCount(0);

  const refused = await page.request.post(APP + R.slidesEdit(deck.id), {
    headers: { "X-OA-Request": "1" },
    data: {
      editSessionId: "refused-session-1",
      expectedVersion: before.version,
      files: [{ path: "index.html", content: "<h1>Replaced</h1>" }],
    },
  });
  expect(refused.status(), await refused.text()).toBe(403);
  expect(await stored(member.pat, deck.id)).toEqual(before);
});

test("a deck of plain boxes keeps the visual canvas and gets real pictures", async ({
  page,
  member,
}, info) => {
  const box = (id: string, text: string, bg: string, i: number) =>
    `<div class="os-page" data-idx="${i}"${i ? " hidden" : ""}><section data-slide-id="${id}" style="position:relative;width:960px;height:540px;background:${bg}"><div data-oa-el-id="${id}-t" style="position:absolute;left:80px;top:120px;width:600px;height:90px;font-size:64px;color:#ffffff">${text}</div></section></div>`;
  const html = FIELD_NOTES_HTML.replace(
    /<style>[\s\S]*?<\/style>/,
    BOX_STYLE,
  ).replace(
    /(id="os-frame"[^>]*>)[\s\S]*?(<\/div><\/div>\n<script>)/,
    `$1${box("one", "First box", "#1743b3", 0)}${box("two", "Second box", "#142d28", 1)}$2`,
  );
  const deck = await publishDeck(member.pat, "Boxes", html, {
    schemaVersion: 1,
    assets: [],
    slides: [
      { id: "one", title: "First box", text: "", alt: [] },
      { id: "two", title: "Second box", text: "", alt: [] },
    ],
  });
  await signInAsPerson(page, member.email);
  await page.goto(`/a/${deck.id}`);
  await expect(page.locator("[data-slides-visual-canvas]")).toBeVisible();
  await expect(tools(page)).toHaveCount(0);
  await expect(page.locator("[data-thumb='ready'] img")).toHaveCount(2);
  await page.screenshot({ path: info.outputPath("native.png") });
});
