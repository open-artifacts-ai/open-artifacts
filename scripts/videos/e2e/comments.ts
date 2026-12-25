import { expect } from "@playwright/test";
import {
  APP,
  artifactFrame,
} from "../../../apps/dashboard/e2e/real/fixtures.ts";
import * as bakery from "./bakery.ts";
import {
  arrived,
  ask,
  type Delivered,
  mention,
  post,
  publish,
  read,
  reload,
  row,
  select,
} from "./board.ts";
import { views } from "./camera.ts";
import { call, type Scene } from "./workspace.ts";

async function pin({ agent, film, page }: Scene) {
  const { id } = await call(agent, "publish_artifact", {
    title: "Stall layout",
    format: "image",
    entry: "stall.svg",
    files: { "stall.svg": bakery.stall },
    comments: true,
  });
  await page.goto(`${APP}/a/${id}`);
  const image = artifactFrame(page).locator(".oa-image img");
  await image.evaluate((img: HTMLImageElement) => img.decode());
  const field = page.getByRole("textbox", { name: "Add a comment" });
  await film.shot("pin", "split", async (s) => {
    await s.show(page, { on: image, zoom: 1.1 });
    s.hold(1);
    await s.click(image, () => expect(field).toBeVisible());
    await field.focus();
    await s.look({ on: field, zoom: 1.35 });
    s.hold(0.4);
    await s.type("Could the pickup table go here?");
  });
}

export async function comments(scene: Scene, delivered: Delivered) {
  const { agent, film, page } = scene;
  film.card("intro");
  await page.setViewportSize(views.split);
  const id = await publish(scene);
  await read(page, id);
  await select(scene);
  await mention(scene);
  const thread = await post(scene, id, delivered);
  await film.shot("posted", "split", async (s) => {
    const note = page.locator("[data-comment]").first();
    await expect(note).toBeVisible();
    await s.show(page, { on: note, zoom: 1.4 });
    s.hold(0.6);
    await s.ring(note);
  });
  expect(thread).toBeTruthy();
  await pin(scene);
  await read(page, id);
  await reload(scene, id);

  // Use the page, so the next version has to wait for the reader.
  const view = page.getByRole("button", { name: "New version" });
  await film.shot("busy", "split", async (s) => {
    await s.show(page, { zoom: 1.15 });
    s.hold(0.4);
    const tick = row(page, "Lemon tarts").getByRole("checkbox");
    await s.click(tick, () => expect(tick).toBeChecked());
    s.hold(0.5);
    await s.change(async () => {
      await call(agent, "publish_artifact", {
        id,
        format: "html",
        content: bakery.orders({ trays: true, title: "Saturday’s orders" }),
      });
      await expect(view).toBeVisible();
    });
    await s.look({ on: view, zoom: 1.5 });
    s.hold(0.9);
    await s.click(view, async () => {
      await arrived(page, "Saturday’s orders");
      await expect(tick).toBeChecked();
    });
    await s.look({ zoom: 1.15 });
  });
  await ask(scene, id, delivered, true);
}
