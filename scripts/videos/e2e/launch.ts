import { randomUUID } from "node:crypto";
import { expect } from "@playwright/test";
import {
  APP,
  artifactFrame,
} from "../../../apps/dashboard/e2e/real/fixtures.ts";
import type { Agent } from "../../../apps/dashboard/e2e/real/mcp-client.ts";
import * as bakery from "./bakery.ts";
import {
  ask,
  type Delivered,
  mention,
  post,
  publish,
  read,
  reload,
  select,
  sell,
  total,
} from "./board.ts";
import { views } from "./camera.ts";
import { desktop, download } from "./desktop.ts";
import { seedNotes } from "./memory.ts";
import { call, type Scene } from "./workspace.ts";

/** Notes an agent found on day one, waiting in the owner's private queue. */
async function remember({ film, page }: Scene, memory: Agent) {
  const names = [
    ["Keep summaries to two sentences", "Short notes, no preamble."],
    ["Write prices without cents", "The menu says $4, not $4.00."],
    ["Lead with the pickup time", "Customers look for it first."],
  ];
  await call(memory, "stage_memory_proposals", {
    proposals: names.map(([title, summary]) => ({
      title,
      summary,
      body: `${title}. ${summary}`,
      scope: "global",
      cadence: "onDemand",
      provenance: { harnesses: ["Planner"], occurrences: 3 },
    })),
  });
  await page.goto(`${APP}/memory/review`);
  const heading = page.getByRole("heading", { level: 1 });
  await expect(heading).toBeVisible();
  const all = page.getByRole("button", { name: "Select all 3" });
  const add = page.getByRole("button", { name: /^Import selected/ });
  const confirm = page.getByRole("button", { name: "Import 3", exact: true });
  await film.shot("remember", "split", async (s) => {
    await s.show(page);
    s.hold(0.5);
    await s.look({ on: heading, zoom: 1.35 });
    await s.click(all, () => expect(add).toBeEnabled());
    await s.click(add, () => expect(confirm).toBeVisible());
    s.hold(0.3);
    await s.point(confirm, 0.6);
  });
}

async function formats({ agent, film, page }: Scene) {
  const doc = await call(agent, "publish_artifact", {
    title: "Opening day plan",
    format: "doc",
    content: bakery.plan,
  });
  const deck = await call(agent, "publish_artifact", {
    title: "Spring menu",
    format: "slides",
    entry: "index.html",
    files: bakery.deck.files,
  });
  const design = await call(agent, "design_create", {
    requestId: randomUUID(),
    title: "Window flyers",
    html: bakery.artboards,
  });
  const tab = await page.context().newPage();
  await tab.setViewportSize({ width: 860, height: 890 });
  await film.shot("formats", "split", async (s) => {
    await tab.goto(`${APP}/a/${doc.id}`);
    await expect(tab.locator(".ProseMirror")).toContainText("Doors open");
    await s.still("doc", tab);
    await tab.goto(`${APP}/a/${deck.id}`);
    await expect(
      artifactFrame(tab).getByText("Our first spring menu"),
    ).toBeVisible();
    await s.still("deck", tab);
    await tab.goto(`${APP}/a/${design.id}`);
    const boards = tab.locator("[data-artboard-content]");
    await expect(boards).toHaveCount(2);
    for (const board of await boards.all())
      await expect(
        board.locator("iframe").contentFrame().getByText("We open"),
      ).toBeVisible();
    await s.still("design", tab);
  });
  await tab.close();
}

export async function launch(
  scene: Scene,
  memory: Agent,
  delivered: Delivered,
) {
  const { film, page } = scene;
  film.card("hook");
  film.card("name");
  await download(scene);
  await desktop(scene, "launch");
  await page.setViewportSize(views.split);
  await remember(scene, memory);

  const id = await publish(scene);
  await read(page, id);
  await film.shot("publish", "split", async (s) => {
    await s.show(page, { on: total(page), zoom: 1.5 });
    s.hold(0.4);
    await s.look({ zoom: 1 }, 150);
  });
  await sell(scene, id);
  await formats(scene);
  await select(scene);
  await mention(scene);
  await reload(scene, id, await post(scene, id, delivered));
  await ask(scene, id, delivered);

  await page.setViewportSize(views.split);
  await read(page, id);
  const invite = page.getByRole("textbox", { name: /email/i });
  await film.shot("share", "split", async (s) => {
    await s.show(page);
    s.hold(0.3);
    await s.click(
      page.getByRole("button", { name: "Share", exact: true }),
      () => expect(invite).toBeVisible(),
    );
    await s.look({ on: invite, zoom: 1.45 });
    s.hold(0.2);
    await invite.focus();
    await s.type("ellis@example.test");
    await s.point(page.getByRole("button", { name: "Invite", exact: true }));
  });
  await seedNotes(memory);
  await page.goto(`${APP}/memory`);
  await film.shot("memory", "split", async (s) => {
    const note = page.getByText("Short summaries");
    await expect(note).toBeVisible();
    await s.show(page);
    s.hold(1);
    await s.look({ on: note, zoom: 1.6 }, 110);
    await s.ring(note);
  });
  film.card("close");
}

export async function setupFilm(scene: Scene, delivered: Delivered) {
  const { film, page } = scene;
  film.card("intro");
  await download(scene);
  await desktop(scene, "setup");
  film.card("prompt");
  await page.setViewportSize(views.split);
  const id = await publish(scene);
  await read(page, id);
  await film.shot("published", "split", async (s) => {
    await s.show(page);
    s.hold(1.6);
    await s.ring(page.getByText("Restricted", { exact: true }).first());
  });
  await select(scene);
  await mention(scene);
  await reload(scene, id, await post(scene, id, delivered));
}
