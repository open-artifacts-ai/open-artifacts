import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { R } from "@oa/shared";
import { expect, test } from "./fixtures";

function signal() {
  let resolve = () => {};
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

for (const scenario of [
  "older finishes last",
  "older finishes first",
  "same-layer stale failure",
] as const) {
  test(`latest image selection wins: ${scenario}`, async ({
    page,
    member: _member,
  }) => {
    const dir = process.env.OA_DESIGN_REVIEW_IMAGES;
    test.skip(!dir, "Requires the Design image fixtures");
    if (!dir) return;
    const jpg = readFileSync(join(dir, "review-banner.jpg"));
    const webp = readFileSync(join(dir, "review-lossless.webp"));
    const imagePath = `design/assets/${createHash("sha256").update(webp).digest("hex")}.webp`;
    await page.goto("/");
    await page.getByRole("button", { name: "New Design" }).click();
    await page.getByLabel("Name", { exact: true }).fill("Image selection race");
    await page.getByRole("button", { name: "Create Design" }).click();
    await expect(page).toHaveURL(/\/a\/[A-Za-z0-9_-]+/);
    const id = new URL(page.url()).pathname.split("/")[2];
    await page
      .getByRole("button", { name: "Artboard and container", exact: true })
      .click();
    await page
      .getByRole("menuitem", { name: "Desktop Artboard", exact: true })
      .click();
    const canvas = page.getByRole("region", { name: "Canvas", exact: true });
    const insert = page.getByRole("button", {
      name: "Shapes and controls",
      exact: true,
    });
    const save = page.getByRole("button", {
      name: "Save properties",
      exact: true,
    });
    await insert.click();
    await page.getByRole("menuitem", { name: "Image", exact: true }).click();
    await expect(insert).toBeEnabled();
    await page.getByLabel("Image description").fill("Race image");
    await save.click();
    const image = canvas.getByRole("button", {
      name: "Race image",
      exact: true,
    });
    await expect(image).toBeVisible();
    await page
      .getByRole("group", { name: "Canvas tools" })
      .getByRole("button", { name: "Text", exact: true })
      .click();
    await page.getByRole("menuitem", { name: "Text", exact: true }).click();
    await expect(insert).toBeEnabled();
    const text = canvas.getByRole("button", { name: "Text", exact: true });
    await expect(text).toHaveAttribute("aria-pressed", "true");

    const firstStarted = signal();
    const secondStarted = signal();
    const releaseFirst = signal();
    const releaseSecond = signal();
    let firstUrl = "";
    let puts = 0;
    await page.route("**/api/v1/uploads/*?**", async (route) => {
      if (route.request().method() !== "PUT") return route.continue();
      if (++puts === 1) {
        firstUrl = route.request().url();
        firstStarted.resolve();
        await releaseFirst.promise;
        if (scenario === "same-layer stale failure")
          await route.fulfill({ status: 500, body: "Old upload failed" });
        else await route.fulfill({ response: await route.fetch() });
      } else {
        secondStarted.resolve();
        await releaseSecond.promise;
        await route.continue();
      }
    });

    const upload = page.getByLabel("Upload image", { exact: true });
    const finishFirst = async () => {
      const received = page.waitForResponse(
        (response) =>
          response.url() === firstUrl && response.request().method() === "PUT",
      );
      releaseFirst.resolve();
      await received;
      await page.evaluate(
        () => new Promise<void>((done) => requestAnimationFrame(() => done())),
      );
    };
    try {
      await image.click();
      await expect(image).toHaveAttribute("aria-pressed", "true");
      await upload.setInputFiles({
        name: "first.jpg",
        mimeType: "image/jpeg",
        buffer: jpg,
      });
      await firstStarted.promise;
      if (scenario !== "same-layer stale failure") {
        await text.click();
        await expect(upload).toHaveCount(0);
        await image.click();
      }
      await upload.setInputFiles({
        name: "last.webp",
        mimeType: "image/webp",
        buffer: webp,
      });
      await secondStarted.promise;
      const description = page.getByLabel("Image description", { exact: true });
      await description.focus();
      if (scenario === "older finishes first") {
        await finishFirst();
        await expect(
          page.getByRole("status").filter({ hasText: "Uploading image" }),
        ).toBeVisible();
        await expect(save).toBeDisabled();
      }
      releaseSecond.resolve();
      await expect(
        page.getByText("last.webp selected", { exact: true }),
      ).toBeVisible();
      if (scenario !== "older finishes first") await finishFirst();
      await expect(description).toBeFocused();
      await expect(
        page.getByText("last.webp selected", { exact: true }),
      ).toBeVisible();
      await expect(
        page.getByRole("button", { name: "Retry upload" }),
      ).toHaveCount(0);
      await expect(save).toBeEnabled();

      const response = page.waitForResponse(
        (response) =>
          response.request().method() === "POST" &&
          response.request().postData()?.includes(imagePath) === true,
      );
      await save.click();
      const saved = await response;
      expect(saved.ok()).toBe(true);
      const { version } = await saved.json();
      await expect(image.locator("..").locator("img")).toHaveAttribute(
        "src",
        new RegExp(imagePath),
      );
      const bytes = await page.request.get(
        R.versionFile(id, version, imagePath),
      );
      expect(bytes.ok()).toBe(true);
      expect(await bytes.body()).toEqual(webp);
    } finally {
      releaseFirst.resolve();
      releaseSecond.resolve();
    }
  });
}
