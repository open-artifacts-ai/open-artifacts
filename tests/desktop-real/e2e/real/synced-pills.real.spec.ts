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

test("P56 · verified bindings show folder status in Library and live Docs", async ({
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
    const name =
      "Q4 Board and Annual Operating Plan for International Markets 2026";
    const folder = join(root, name);
    mkdirSync(folder);
    writeFileSync(
      join(folder, "Q4 Board Memo.md"),
      "## Quarterly review\n\nRevenue grew 18% this quarter.\n\n## Next steps\n\nReview the operating plan with the board.\n",
    );
    // Inject only listing failures into the sync client. The workspace and
    // Doc stay online, and main still computes and publishes each status.
    await desktop.app.evaluate((_, origin) => {
      const fetch = globalThis.fetch;
      globalThis.fetch = async (input, init) => {
        const fault = process.env.OA_E2E_LIST_FAILURE;
        if (
          fault &&
          typeof input === "string" &&
          input.startsWith(`${origin}/api/v1/artifacts?`) &&
          new URL(input).searchParams.has("folderId")
        ) {
          return new Response(null, { status: Number(fault) });
        }
        return fetch(input, init);
      };
    }, target.origin);
    await signIn(desktop, target, leg);
    const view = await workspaceView(desktop, target);
    // Use a real local folder behind the native chooser.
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
          name,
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
      .getByRole("link", { name, exact: true });
    await link.click();
    await expect(view).toHaveURL(/\/f\//);
    const library = view.url();
    const doc = `${target.origin}/a/${id}`;
    const article = `[data-artifact-id="${id}"]`;
    const item = view.locator(article);
    const pill = view.locator(".oa-synced-link");
    const folderAction = (action: "pause" | "resume" | "remove") =>
      desktop.chrome.evaluate(
        ({ action, id }) => {
          const chrome = window as unknown as {
            oaDesktop: {
              folders: Record<typeof action, (id: string) => Promise<unknown>>;
            };
          };
          return chrome.oaDesktop.folders[action](id);
        },
        { action, id: binding.id },
      );
    const checkPanel = async () => {
      await pill.click();
      await expect(
        desktop.chrome.getByLabel(`${name} local folder sync`),
      ).toBeVisible();
      await desktop.chrome
        .getByRole("button", { name: "Back to workspace" })
        .click();
    };
    const variants = VARIANTS.flatMap((v) =>
      v.viewport === "desktop" ? [{ ...v, width: 1280 }, v] : [v],
    );
    const states = ["Synced", "Paused", "Error", "Offline"] as const;
    const setState = async (status: (typeof states)[number]) => {
      if (status === "Paused") {
        await folderAction("pause");
      } else {
        await desktop.app.evaluate(
          (_, code) => {
            if (code) process.env.OA_E2E_LIST_FAILURE = code;
            else delete process.env.OA_E2E_LIST_FAILURE;
          },
          status === "Error" ? "500" : status === "Offline" ? "503" : "",
        );
        await folderAction("resume");
      }
      await expect
        .poll(async () => (await read()).folders)
        .toMatchObject([
          { status: status.toLowerCase(), syncedArtifactIds: [id] },
        ]);
    };
    for (const status of states) {
      if (status !== "Synced") await setState(status);
      const prefix = status === "Synced" ? "" : `${status}-`;
      await expect(item).toContainText("Q4 Board Memo");
      for (const mode of ["Grid", "List"]) {
        await view.getByLabel(`${mode} view`, { exact: true }).click();
        const badge = item.locator(".oa-synced-pill");
        for (const variant of variants) {
          const { width, theme } = variant;
          await applyVariant(desktop, view, variant);
          await expect(badge).toHaveText(status);
          await expect(badge).toBeInViewport({ ratio: 1 });
          await view.screenshot({
            animations: "disabled",
            path: join(out, `${prefix}${mode}-${width}-${theme}.png`),
          });
        }
      }
      await checkPanel();
    }
    await setState("Synced");
    await item.getByRole("link", { name: "Q4 Board Memo" }).click();
    await expect(
      view.getByText("Quarterly review", { exact: true }),
    ).toBeVisible();

    // Keep the live room open through each state transition.
    for (const status of states) {
      if (status !== "Synced") await setState(status);
      const prefix = status === "Synced" ? "" : `${status}-`;
      for (const variant of variants) {
        const { width, theme } = variant;
        await applyVariant(desktop, view, variant);
        await expect(pill.locator(".oa-synced-pill")).toHaveText(
          status === "Synced" ? "Synced to disk" : status,
        );
        await expect(pill).toContainText(name);
        await expect(pill).toBeInViewport({ ratio: 1 });
        await expect
          .poll(() => pill.evaluate((el) => el.getBoundingClientRect().right))
          .toBeLessThanOrEqual(width);
        const title = view
          .locator("h1:visible")
          .filter({ hasText: "Q4 Board Memo" });
        await expect
          .poll(() => title.evaluate((el) => el.getBoundingClientRect().width))
          .toBeGreaterThanOrEqual(80);
        await expect
          .poll(() => view.evaluate(() => document.documentElement.scrollWidth))
          .toBe(width);
        await view.screenshot({
          animations: "disabled",
          path: join(out, `${prefix}Doc-${width}-${theme}.png`),
        });
      }
      await checkPanel();
    }
    await setState("Synced");
    await expect(pill).toContainText("Synced to disk");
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
    await folderAction("remove");
    await expect(pill).toHaveCount(0);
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
