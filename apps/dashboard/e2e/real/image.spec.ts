import { R } from "@oa/shared";
import { artifactFrame, expect, publishViaApi, test, uniq } from "./fixtures";

// The image format against the real server: the entry decodes as one <img>
// in the content frame, and an SVG is never inlined (so its script never runs).

// A 2x2 red PNG, valid to the byte (CRCs and zlib checksum): WebKit on Linux
// refuses a corrupt one where Chromium is lenient.
const PNG =
  "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAEUlEQVR42mP4z8DwH4QZYAwAR8oH+Rq28akAAAAASUVORK5CYII=";
const SVG = `<svg xmlns="http://www.w3.org/2000/svg" width="40" height="20"><script>parent.postMessage("svg-ran","*")</script><rect width="40" height="20" fill="#2350d0"/></svg>`;

const decoded = (page: import("@playwright/test").Page) =>
  artifactFrame(page)
    .locator(".oa-image img")
    .evaluate(async (img: HTMLImageElement) => {
      await img.decode();
      return [img.naturalWidth, img.naturalHeight];
    });

test("a PNG opens as an image", { tag: "@smoke" }, async ({ page, member }) => {
  const { id } = await publishViaApi(member.pat, {
    title: `Image ${uniq()}`,
    format: "image",
    files: { "dot.png": { base64: PNG } },
    entry: "dot.png",
  });
  await page.goto(`/a/${id}`);
  expect(await decoded(page)).toEqual([2, 2]);
  await expect(artifactFrame(page).locator(".oa-code")).toHaveCount(0);
});

test("an SVG opens through <img> only: never inlined, its script never runs", async ({
  page,
  member,
}) => {
  const ran: unknown[] = [];
  await page.exposeFunction("seen", (d: unknown) => ran.push(d));
  await page.addInitScript(() =>
    addEventListener("message", (e) =>
      (window as unknown as { seen: (d: unknown) => void }).seen(e.data),
    ),
  );
  const { id } = await publishViaApi(member.pat, {
    title: `Svg ${uniq()}`,
    format: "image",
    files: { "logo.svg": SVG },
    entry: "logo.svg",
  });
  await page.goto(`/a/${id}`);
  expect(await decoded(page)).toEqual([40, 20]);
  await expect(artifactFrame(page).locator("svg, object, embed")).toHaveCount(
    0,
  );
  expect(ran).not.toContain("svg-ran");
});

test.describe("touch image comments (#4987)", () => {
  test.use({
    viewport: { width: 390, height: 844 },
    isMobile: true,
    hasTouch: true,
  });

  test("a tap opens the sheet and posts the pin at the tapped point", async ({
    page,
    member,
  }) => {
    const { id } = await publishViaApi(member.pat, {
      title: `Image ${uniq()}`,
      format: "image",
      files: { "chart.svg": SVG },
      entry: "chart.svg",
      comments: "signed-in",
    });
    await page.goto(`/a/${id}`);
    await expect(page.getByText(/where you want to comment/)).toBeVisible();
    // A real tap exercises WebKit's click synthesis in the image frame.
    await artifactFrame(page)
      .locator("html[data-oa-rendered] .oa-image img")
      .tap();
    const sheet = page.locator("[data-sheet-height]");
    const field = sheet.getByRole("textbox", { name: "Add a comment" });
    await expect(field).toBeFocused();
    await expect(page.locator("[data-pin-beside]")).toHaveCount(0);
    await field.fill("Check the center");
    const saved = page.waitForResponse(
      (r) =>
        new URL(r.url()).pathname === R.comments(id) &&
        r.request().method() === "POST",
    );
    await sheet.getByRole("button", { name: "Comment", exact: true }).tap();
    const response = await saved;
    expect(response.status()).toBe(201);
    const { anchor } = await response.json();
    expect(anchor.kind).toBe("pin");
    expect(anchor.x).toBeCloseTo(0.5, 1);
    expect(anchor.y).toBeCloseTo(0.5, 1);
  });
});
