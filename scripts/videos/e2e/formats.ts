import { R } from "@oa/shared";
import { expect, type Page } from "@playwright/test";
import {
  APP,
  artifactFrame,
} from "../../../apps/dashboard/e2e/real/fixtures.ts";
import * as bakery from "./bakery.ts";
import { arrived, publish, read, sell, total } from "./board.ts";
import { views } from "./camera.ts";
import { call, type Scene, setup } from "./workspace.ts";

async function documentEdit({ agent, page, film }: Scene, editor: Page) {
  const { id } = await call(agent, "publish_artifact", {
    title: "Opening day plan",
    format: "doc",
    content: bakery.plan,
  });
  const url = `${APP}/a/${id}`;
  const email = await setup(editor, "editor");
  await expect(
    await page.request.put(APP + R.shares(String(id)), {
      headers: { "X-OA-Request": "1" },
      data: { email, role: "editor" },
    }),
  ).toBeOK();
  await Promise.all([page.goto(url), editor.goto(url)]);
  const doc = page.locator(".ProseMirror");
  const remote = editor.locator(".ProseMirror");
  await expect(remote).toContainText("Doors open");
  const line = doc.locator("p").last();
  await film.shot("doc", "split", async (s) => {
    await s.show(page, { zoom: 1.05 });
    s.hold(0.6);
    await s.look({ on: doc.getByText("Before we open"), zoom: 1.2 }, 140);
  });
  await film.shot("coedit", "split", async (s) => {
    await doc.click();
    await page.keyboard.press("Control+End");
    await s.show(page, { on: line, zoom: 1.35 });
    s.hold(0.5);
    await s.type(" Erin takes the orders", 4);
    s.hold(0.4);
    await expect(remote).toContainText("Erin takes the orders");
    await remote.click();
    await editor.keyboard.press("Control+End");
    // Every letter typed by the other person arrives over the live Doc.
    let text = "Sam runs the oven. Erin takes the orders";
    for (const word of " and hands out the first warm buns.".split(/(?= )/)) {
      await editor.keyboard.insertText(word);
      text += word;
      await s.change(() => expect(line).toContainText(text));
      s.hold(0.3);
    }
  });
  await film.shot("saved", "split", async (s) => {
    await page.reload();
    await expect(line).toContainText("first warm buns.");
    await s.show(page, { on: line, zoom: 1.2 });
    s.hold(0.7);
    await s.ring(line);
  });
}

async function slides({ agent, page, film }: Scene) {
  const { id } = await call(agent, "publish_artifact", {
    title: "Spring menu",
    format: "slides",
    entry: "index.html",
    files: bakery.deck.files,
    presenterNotes: { cover: bakery.deck.notes },
  });
  await page.goto(`${APP}/a/${id}`);
  const present = page.getByRole("button", { name: "Present", exact: true });
  await expect(
    artifactFrame(page).getByText("Our first spring menu"),
  ).toBeVisible();
  await expect(page.getByText("Loading…")).toHaveCount(0);
  await film.shot("deck", "split", async (s) => {
    await s.show(page);
    s.hold(1.5);
    await s.point(present);
  });
  await present.click();
  const [presenter] = await Promise.all([
    page.context().waitForEvent("page"),
    page.getByRole("button", { name: "Presenter view" }).click(),
  ]);
  await presenter.setViewportSize(views.split);
  for (const [title, text] of [
    ["Next slide preview", "Start with the buns"],
    ["Current slide preview", "Our first spring menu"],
  ])
    await expect(
      presenter.frameLocator(`iframe[title="${title}"]`).getByText(text),
    ).toBeVisible();
  const advance = presenter.getByRole("button", { name: "Next", exact: true });
  await film.shot("presenter", "split", async (s) => {
    const notes = presenter.getByText(bakery.deck.notes);
    await s.show(presenter);
    s.hold(1.4);
    await s.ring(notes);
    s.hold(2.2);
    await s.ring(null);
    await s.point(advance);
  });
  await advance.click();
  const second = artifactFrame(page).getByText("Start with the buns");
  await film.shot("next", "wide", async (s) => {
    await page.setViewportSize(views.wide);
    await expect(second).toBeVisible();
    await page.mouse.move(0, 0);
    await s.show(page);
  });
  await presenter.close();
  await page.setViewportSize(views.split);
}

export async function formats(scene: Scene, editor: Page) {
  const { page, film, agent } = scene;
  film.card("intro");
  await page.setViewportSize(views.split);
  await documentEdit(scene, editor);
  await slides(scene);
  const id = await publish(scene);
  await read(page, id);
  await film.shot("page", "split", async (s) => {
    await s.show(page, { on: total(page), zoom: 1.45 });
    s.hold(0.8);
    await s.look({ zoom: 1 }, 170);
  });
  await sell(scene, id);
  await film.shot("keep", "split", async (s) => {
    await s.show(page, { zoom: 1 });
    s.hold(1.8);
    await s.change(async () => {
      await call(agent, "publish_artifact", {
        id,
        format: "html",
        content: bakery.orders({ trays: true }),
      });
      await arrived(page, "trays");
      await expect(total(page)).toHaveText("140");
    });
    s.hold(1.4);
    await s.ring(artifactFrame(page).locator(".stat.main"));
  });
}
