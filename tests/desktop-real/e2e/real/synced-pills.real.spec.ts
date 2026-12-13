import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { applyVariant, launchDesktop, signIn, workspaceView } from "./app.ts";
import { VARIANTS } from "./matrix.ts";
import { openBrowserLeg } from "./session.ts";
import { resolveTarget } from "./target.ts";

interface WorkspaceWindow {
  oaDesktop: {
    readonly isDesktop: true;
    pickAndAddFolder(): Promise<void>;
    getDesktopSidebarState(): Promise<{
      folders: {
        id: string;
        name: string;
        status: string;
        syncedArtifactIds?: readonly string[];
      }[];
    }>;
  };
}

test("P56 · only active Desktop bindings mark Library items and live Docs", async ({
  browser,
}, info) => {
  const target = resolveTarget();
  test.skip(target.kind !== "local", "Uses a disposable local workspace");
  const leg = await openBrowserLeg(target);
  const desktop = await launchDesktop(target);
  const root = mkdtempSync(join(tmpdir(), "oa-pills-"));
  const out = process.env.OA_DESKTOP_REAL_OUT ?? info.outputDir;
  try {
    mkdirSync(out, { recursive: true });
    const folder = join(root, "Q4 Board");
    mkdirSync(folder);
    writeFileSync(
      join(folder, "Q4 Board Memo.md"),
      "## Quarterly review\n\nRevenue grew 18% this quarter.\n\n## Next steps\n\nReview the operating plan with the board.\n",
    );
    await signIn(desktop, target, leg);
    const view = await workspaceView(desktop, target);
    // Stub only the native directory chooser. Use the actual engine, server and preload.
    await desktop.app.evaluate(({ dialog }, dir) => {
      dialog.showOpenDialog = async () => ({
        canceled: false,
        filePaths: [dir],
      });
    }, folder);
    await view.waitForFunction(
      () => (window as unknown as WorkspaceWindow).oaDesktop?.isDesktop,
    );
    await view.evaluate(() =>
      (window as unknown as WorkspaceWindow).oaDesktop.pickAndAddFolder(),
    );
    const read = () =>
      view.evaluate(() =>
        (
          window as unknown as WorkspaceWindow
        ).oaDesktop.getDesktopSidebarState(),
      );
    await expect
      .poll(async () => (await read()).folders)
      .toMatchObject([
        {
          name: "Q4 Board",
          status: "synced",
          syncedArtifactIds: [expect.any(String)],
        },
      ]);
    const [binding] = (await read()).folders;
    expect(JSON.stringify(binding)).not.toContain(root);
    const id = binding.syncedArtifactIds?.[0];
    await view.goto(`${target.origin}/`);
    const link = view
      .getByRole("navigation", { name: "My Artifacts" })
      .getByRole("link", { name: "Q4 Board", exact: true });
    await link.click();
    await expect(view).toHaveURL(/\/f\//);
    const library = view.url();
    const doc = `${target.origin}/a/${id}`;
    const article = `[data-artifact-id="${id}"]`;
    const item = view.locator(article);
    const header = view.getByText("Synced to disk", { exact: true });

    await expect(item).toContainText("Q4 Board Memo");
    for (const mode of ["Grid", "List"]) {
      await view.getByLabel(`${mode} view`, { exact: true }).click();
      const pill = item.getByText("Synced", { exact: true });
      for (const variant of VARIANTS) {
        const width = variant.viewport === "desktop" ? 1280 : 390;
        await applyVariant(desktop, view, { ...variant, width });
        await expect(pill).toBeInViewport();
        await view.screenshot({
          animations: "disabled",
          path: join(out, `${mode}-${width}-${variant.theme}.png`),
        });
      }
    }
    await item.getByText("Synced", { exact: true }).click();
    await expect(
      desktop.chrome.getByLabel("Q4 Board local folder sync"),
    ).toBeVisible();
    await desktop.chrome
      .getByRole("button", { name: "Back to workspace" })
      .click();
    await item.getByRole("link", { name: "Q4 Board Memo" }).click();
    await expect(
      view.getByText("Quarterly review", { exact: true }),
    ).toBeVisible();
    for (const variant of VARIANTS) {
      const width = variant.viewport === "desktop" ? 1280 : 390;
      await applyVariant(desktop, view, { ...variant, width });
      await expect(header).toBeInViewport({ ratio: 1 });
      await expect(view.locator(".oa-synced-link")).toBeInViewport({
        ratio: 1,
      });
      await expect
        .poll(() => view.evaluate(() => document.documentElement.scrollWidth))
        .toBe(width);
      await expect(view.locator(".oa-synced-link")).toContainText("Q4 Board");
      await view.screenshot({
        animations: "disabled",
        path: join(out, `Doc-${width}-${variant.theme}.png`),
      });
    }
    await header.click();
    await expect(
      desktop.chrome.getByLabel("Q4 Board local folder sync"),
    ).toBeVisible();
    await desktop.chrome
      .getByRole("button", { name: "Back to workspace" })
      .click();
    const web = await browser.newPage({
      storageState: await leg.request.storageState(),
    });
    await web.goto(library);
    await expect(web.locator(article)).toContainText("Q4 Board Memo");
    await expect(web.locator(".oa-synced-link")).toHaveCount(0);
    await web.screenshot({
      path: join(out, "browser-library.png"),
      animations: "disabled",
    });
    await web.goto(doc);
    await expect(
      web.getByText("Quarterly review", { exact: true }),
    ).toBeVisible();
    await expect(web.locator(".oa-synced-link")).toHaveCount(0);
    await web.screenshot({
      animations: "disabled",
      path: join(out, "browser.png"),
    });
    await web.close();
    await desktop.chrome.evaluate((folderId) => {
      const chrome = window as unknown as {
        oaDesktop: { folders: { remove(id: string): Promise<unknown> } };
      };
      return chrome.oaDesktop.folders.remove(folderId);
    }, binding.id);
    await expect(header).toHaveCount(0);
    await expect(
      view.getByText("Quarterly review", { exact: true }),
    ).toBeVisible();
    await view.screenshot({
      animations: "disabled",
      path: join(out, "unlinked.png"),
    });
    await view.goto(library);
    await expect(item).toContainText("Q4 Board Memo");
    await expect(item.locator(".oa-synced-link")).toHaveCount(0);
    await view.screenshot({
      path: join(out, "unlinked-library.png"),
      animations: "disabled",
    });
  } finally {
    await desktop.close();
    await leg.dispose();
    rmSync(root, { recursive: true, force: true });
  }
});
