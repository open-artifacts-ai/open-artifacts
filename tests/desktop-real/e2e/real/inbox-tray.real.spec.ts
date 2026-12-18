import { expect, test } from "@playwright/test";
import {
  fallbacks,
  filtered,
  resizeComments,
  review,
  reviewQueue,
  screenshots,
  standaloneReview,
  trayAsks,
  trayFlag,
} from "../../../../apps/dashboard/e2e/real/inbox-tray.ts";
import {
  applyVariant,
  assertRealDashboard,
  launchDesktop,
  signIn,
  workspaceView,
} from "./app.ts";
import { openBrowserLeg } from "./session.ts";
import { resolveTarget } from "./target.ts";

test("#4788 native Back closes the tray, Open full page opens another tab", async () => {
  const target = resolveTarget();
  test.skip(
    target.kind !== "local",
    "Uses disposable Inbox data and dev flags",
  );
  const leg = await openBrowserLeg(target);
  const desktop = await launchDesktop(target);
  const { chrome, app } = desktop;
  try {
    const asks = await trayAsks(leg.pat);
    await signIn(desktop, target, leg);
    const view = await workspaceView(desktop, target);
    await assertRealDashboard(view, target);
    const resize = async (width: 390 | 960 | 1280, theme: "light" | "dark") => {
      await applyVariant(desktop, view, {
        key: "inbox-tray",
        viewport: width === 390 ? "390" : "desktop",
        theme,
        width,
        height: width === 390 ? 844 : 800,
      });
    };
    const shot = screenshots(view, "desktop", resize);
    const inbox = target.origin + filtered;
    const back = chrome.getByRole("button", { name: "Back", exact: true });
    await resize(1280, "light");
    await trayFlag(view, true);
    await view.goto(inbox);
    await reviewQueue(view, asks, shot, () => back.click());
    await standaloneReview(view, leg.pat, shot, asks);
    await fallbacks(view, asks.board, resize, shot);
    await resize(1280, "light");
    await view.goto(inbox);
    await test.step("#4933 resize Comments in the workspace view", async () => {
      await resizeComments(view, asks, resize, shot);
    });
    await resize(1280, "light");
    await view.goto(inbox);
    const { opened, link, full, choice, button } = review(view);
    await link(asks.board).click();
    await opened(asks.board, 2);
    await choice.click();
    await button("Send now").click();
    await expect(button("Unsend")).toBeVisible();
    await opened(asks.board, 2);
    await shot("answer");
    await expect(full).toHaveAttribute("target", "_blank");
    await full.click();
    const fullTab = () =>
      app
        .context()
        .pages()
        .find(
          (p) =>
            p !== view &&
            p.url().startsWith(`${target.origin}/a/${asks.board.id}`),
        );
    await expect.poll(() => !!fullTab()).toBe(true);
    await opened(asks.board, 2);
    const viewer = fullTab();
    if (!viewer) throw new Error("Missing full viewer tab");
    const divider = viewer.getByRole("separator", { name: "Resize comments" });
    await expect(divider).toHaveAttribute("aria-valuenow", "800");
    await divider.press("Home");
    await expect(view.locator(".oa-resizer")).toHaveAttribute(
      "aria-valuenow",
      "300",
    );
    await view.unrouteAll({ behavior: "ignoreErrors" });
  } finally {
    await desktop.close();
    await leg.dispose();
  }
});
