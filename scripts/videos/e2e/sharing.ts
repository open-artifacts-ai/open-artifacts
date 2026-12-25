import { R } from "@oa/shared";
import { expect } from "@playwright/test";
import {
  APP,
  artifactFrame,
} from "../../../apps/dashboard/e2e/real/fixtures.ts";
import * as bakery from "./bakery.ts";
import { publish, total } from "./board.ts";
import { views } from "./camera.ts";
import { call, type Scene } from "./workspace.ts";

export async function sharing(scene: Scene) {
  const { page, agent, film } = scene;
  film.card("intro");
  await page.setViewportSize(views.split);
  const folder = await page.request.post(APP + R.folders, {
    headers: { "X-OA-Request": "1" },
    data: { name: "Opening day" },
  });
  await expect(folder).toBeOK();
  const { id: folderId } = await folder.json();
  const id = await publish(scene, { folderId });
  await call(agent, "publish_artifact", {
    folderId,
    title: "Opening day plan",
    format: "doc",
    content: bakery.plan,
  });
  await call(agent, "publish_artifact", {
    folderId,
    title: "Spring menu",
    format: "slides",
    entry: "index.html",
    files: bakery.deck.files,
  });
  const button = page.getByRole("button", { name: "Share", exact: true });
  const access = page.getByRole("combobox", { name: "General access" });
  const manage = page.getByRole("button", { name: /^Manage access/ });
  const show = async (example: string) => {
    await page.goto(`${APP}/a/${example}`);
    await expect(total(page)).not.toHaveText("0");
  };
  await show(id);
  await film.shot("private", "split", async (s) => {
    await s.show(page);
    s.hold(0.6);
    await s.click(button, () => expect(manage).toBeVisible());
    await s.look({ on: manage, zoom: 1.35 });
    s.hold(0.7);
    await s.ring(page.getByText("Restricted", { exact: true }).last());
  });
  // Browser select menus do not appear in a headless capture. Show two seeded
  // examples instead of changing who can open the first page.
  for (const visibility of ["team", "public"] as const) {
    await show(await publish(scene, { visibility }));
    await button.click();
    await manage.click();
    await expect(access).toHaveValue(visibility);
    await film.shot(visibility, "split", async (s) => {
      await s.show(page, { on: access, zoom: 1.4 });
      s.hold(1);
      await s.ring(access);
    });
  }
  await show(id);
  await button.click();
  await manage.click();
  const person = "ellis@example.test";
  const invite = page.getByRole("textbox", { name: /^Email/ });
  await film.shot("person", "split", async (s) => {
    await s.show(page, { on: invite, zoom: 1.4 });
    s.hold(0.4);
    await s.click(invite);
    await s.type(person, 4);
    s.hold(0.2);
    const role = page.getByRole("option", { name: "Commenter" });
    await s.click(page.getByRole("combobox", { name: "Invite role" }), () =>
      expect(role).toBeVisible(),
    );
    await s.point(role);
  });

  await page.goto(`${APP}/f/${folderId}`);
  const menu = page.getByRole("button", { name: "Folder menu" });
  await expect(page.getByRole("link", { name: "Spring menu" })).toBeVisible();
  await page.getByRole("button", { name: "List view" }).click();
  const shareItem = page.getByRole("menuitem", { name: /Share/ });
  await film.shot("folder", "split", async (s) => {
    await s.show(page);
    s.hold(0.8);
    await s.look({ on: menu, zoom: 1.4 });
    s.hold(0.6);
    await s.click(menu, () => expect(shareItem).toBeVisible());
    s.hold(0.2);
    await s.point(shareItem, 0.5);
  });
  await shareItem.click();
  const dialog = page.getByRole("dialog");
  const email = dialog.getByLabel("Email address");
  const share = dialog.getByRole("button", { name: "Share", exact: true });
  await film.shot("inherit", "split", async (s) => {
    await expect(email).toBeVisible();
    await email.focus();
    await s.show(page, { on: email, zoom: 1.45 });
    s.hold(0.8);
    await s.type(person, 4);
    s.hold(0.4);
    await s.point(share);
  });
  await dialog.getByRole("combobox", { name: "Role" }).click();
  await page.getByRole("option", { name: "Commenter" }).click();
  await share.click();
  const confirm = dialog.getByRole("button", { name: "Confirm share" });
  await film.shot("preview", "split", async (s) => {
    await expect(confirm).toBeVisible();
    await s.show(page, { on: dialog, zoom: 1.4 });
    s.hold(2.4);
    await s.point(confirm);
  });

  const agreement = await call(agent, "publish_artifact", {
    title: "Market stall agreement",
    format: "html",
    comments: true,
    content: bakery.agreement,
  });
  const url = `${APP}/a/${agreement.id}`;
  await page.goto(url);
  await film.shot("agreement", "split", async (s) => {
    const line = artifactFrame(page).getByText("Stall holder signature");
    await expect(line).toBeVisible();
    await s.show(page);
    s.hold(1.4);
    await s.look({ on: line, zoom: 1.3 }, 100);
  });
  const signing = await call(agent, "request_signatures", {
    id: agreement.id,
    version: 1,
    parties: [
      { name: "Alex Lane", email: "alex@example.test", role: "signer" },
    ],
  });
  await page.goto(`${url}?thread=${signing.threadId}`);
  const card = page
    .locator("[data-ask]")
    .filter({ hasText: "Send signing invitations" });
  const more = card.getByRole("button", { name: "More", exact: true });
  const signer = card.getByText(/alex@example.test/);
  await film.shot("request", "split", async (s) => {
    await expect(card).toBeVisible();
    await s.show(page, { on: card, zoom: 1.45 });
    s.hold(0.9);
    if (await more.isVisible())
      await s.click(more, () => expect(signer.first()).toBeVisible());
    s.hold(0.7);
    await s.ring(signer.first());
  });
  await film.shot("unsent", "split", async (s) => {
    await s.show(page, { on: card, zoom: 1.6 });
    s.hold(1);
    await s.point(
      card.locator("[data-option]").filter({ hasText: "Send invitations" }),
    );
  });
}
