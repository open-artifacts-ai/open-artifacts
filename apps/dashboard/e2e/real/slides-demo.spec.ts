/// <reference types="node" />
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { R } from "@oa/shared";
import { APP, artifactFrame, expect, test } from "./fixtures";

const root = fileURLToPath(new URL("./fixtures/slides-demo/", import.meta.url));

function files(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((item) => {
    const path = join(dir, item.name);
    if (item.isDirectory()) return files(path);
    return item.name === "README.md" ||
      item.name === "FONT-LICENSE" ||
      item.name === "cover.webp"
      ? []
      : [path];
  });
}

test("agent publishes a designed Open Slide deck and presents it", async ({
  page,
  member,
}) => {
  const uploaded: Record<string, { uploadId: string }> = {};
  let artifactId: string | undefined;
  for (const path of files(root)) {
    const name = relative(root, path).replaceAll("\\", "/");
    const bytes = readFileSync(path);
    const reserved = await fetch(APP + R.uploads, {
      method: "POST",
      headers: {
        authorization: `Bearer ${member.pat}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        path: name,
        size: bytes.length,
        ...(artifactId ? { artifactId } : {}),
      }),
    });
    expect(reserved.ok, reserved.ok ? "" : await reserved.text()).toBe(true);
    const upload = (await reserved.json()) as {
      artifactId: string;
      uploadId: string;
      url: string;
    };
    artifactId = upload.artifactId;
    const sent = await fetch(upload.url, { method: "PUT", body: bytes });
    expect(sent.status).toBe(204);
    uploaded[name] = { uploadId: upload.uploadId };
  }

  const published = await fetch(APP + R.artifacts, {
    method: "POST",
    headers: {
      authorization: `Bearer ${member.pat}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      id: artifactId,
      title: "Ideas Into Action",
      format: "slides",
      entry: "public-fixture.html",
      files: uploaded,
    }),
  });
  expect(published.ok, published.ok ? "" : await published.text()).toBe(true);
  if (!artifactId) throw new Error("The deck reservation is missing.");
  // An agent may supply a cover while Browser Run is unavailable locally.
  const cover = readFileSync(join(root, "cover.webp"));
  const thumbnail = await fetch(`${APP}${R.thumbnail(artifactId)}?v=1`, {
    method: "PUT",
    headers: {
      authorization: `Bearer ${member.pat}`,
      "content-type": "image/webp",
    },
    body: cover,
  });
  expect(thumbnail.status, thumbnail.ok ? "" : await thumbnail.text()).toBe(
    204,
  );
  await page.goto("/?format=slides");
  await expect(
    page.locator(`img[src*="${R.thumbnail(artifactId)}"]`),
  ).toBeVisible();
  await expect(page.getByText("Ideas Into Action").first()).toBeVisible();
  if (process.env.OA_SLIDES_DEMO_LIBRARY_SHOT)
    await page.screenshot({
      path: process.env.OA_SLIDES_DEMO_LIBRARY_SHOT,
      animations: "disabled",
    });
  await page.locator(`a[href="/a/${artifactId}"]`).first().click();
  await expect(
    artifactFrame(page).locator('[data-slide-id="cover"]'),
  ).toBeVisible();
  if (process.env.OA_SLIDES_DEMO_VIEWER_SHOT)
    await page.screenshot({
      path: process.env.OA_SLIDES_DEMO_VIEWER_SHOT,
      animations: "disabled",
    });
  await page.getByRole("button", { name: "Present", exact: true }).click();
  await expect(
    page.getByRole("button", { name: "Exit presentation" }),
  ).toBeVisible();
  await expect(page.getByText("Slide 1 of 4")).toBeVisible();
  if (process.env.OA_SLIDES_DEMO_SHOT)
    await page.screenshot({
      path: process.env.OA_SLIDES_DEMO_SHOT,
      animations: "disabled",
    });
  await page.keyboard.press("End");
  await expect(page.getByText("Slide 4 of 4")).toBeVisible();
  // Escape must work while the sandboxed slide iframe owns keyboard focus.
  await artifactFrame(page).locator('[data-slide-id="closing"]').click();
  await page.keyboard.press("Escape");
  // Native browser fullscreen may consume the first Escape.
  if (await page.getByRole("button", { name: "Exit presentation" }).isVisible())
    await page.keyboard.press("Escape");
  await expect(
    page.getByRole("button", { name: "Present", exact: true }),
  ).toBeFocused();
});
