import { R } from "@oa/shared";
import { expect, type Locator, type Page } from "@playwright/test";
import {
  APP,
  artifactFrame,
} from "../../../apps/dashboard/e2e/real/fixtures.ts";
import * as bakery from "./bakery.ts";
import { views } from "./camera.ts";
import { call, type connectedAgent, type Scene } from "./workspace.ts";

export type Delivered = Awaited<ReturnType<typeof connectedAgent>>["delivered"];
type Counts = Partial<bakery.Orders>;
const request = "Show how many trays we need to bake.";
const answer = "Done. Each row now shows its trays.";

export async function setOrders({ agent }: Scene, id: string, counts: Counts) {
  await call(agent, "artifact_data_set", {
    id,
    collection: "orders",
    docId: "counts",
    data: { ...bakery.opening, ...counts },
  });
}

export async function publish(
  scene: Scene,
  input: Record<string, unknown> = {},
) {
  const { id } = await call(scene.agent, "publish_artifact", {
    title: "Opening day orders",
    format: "html",
    content: bakery.orders(),
    comments: true,
    capabilities: { db: true },
    ...input,
  });
  await setOrders(scene, String(id), {});
  return String(id);
}

/** Opens the board and waits for its live socket and its numbers. */
export async function read(page: Page, id: string, query = "") {
  // The viewer can reconnect while it loads, so take the first socket to answer.
  const hello = new Promise<void>((resolve) => {
    page.on("websocket", (ws) => {
      if (!ws.url().includes(R.events(id))) return;
      ws.on("framereceived", ({ payload }) => {
        if (String(payload).includes('"hello"')) resolve();
      });
    });
  });
  await page.goto(`${APP}/a/${id}${query}`);
  await hello;
  await expect(total(page)).not.toHaveText("0");
}
export const total = (page: Page) => artifactFrame(page).locator("#total");
export const row = (page: Page, name: string) =>
  artifactFrame(page).locator(".row").filter({ hasText: name });

/** Waits for a new version. Both are on the page for a moment as it swaps. */
export async function arrived(page: Page, text: string) {
  const frames = page.locator("iframe.oa-vframe");
  await expect(
    frames.last().contentFrame().getByText(text).first(),
  ).toBeVisible();
  await expect(frames).toHaveCount(1);
}

/** Real live data writes. Each lands in the open page over its socket. */
export async function sell(scene: Scene, id: string, key = "live") {
  const { film, page } = scene;
  await film.shot(key, "split", async (s) => {
    await s.show(page, { on: total(page), zoom: 1.3 });
    s.hold(0.7);
    const wave: [Counts, string][] = [
      [{ buns: 45 }, "130"],
      [{ buns: 45, tarts: 31 }, "134"],
      [{ buns: 48, tarts: 31, sourdough: 39 }, "140"],
    ];
    for (const [counts, sum] of wave) {
      await s.change(async () => {
        await setOrders(scene, id, counts);
        await expect(total(page)).toHaveText(sum);
      });
      s.hold(key === "live" ? 0.95 : 1.2);
    }
  });
}

export async function select({ film, page }: Scene) {
  const word = artifactFrame(page).getByText("Sourdough", { exact: true });
  const comment = page.getByRole("button", { name: "Comment on selection" });
  await film.shot("select", "split", async (s) => {
    await s.show(page, { on: word, zoom: 1.35 });
    s.hold(0.3);
    await s.click(
      word,
      () => expect(comment).toBeVisible(),
      () => word.dblclick(),
    );
    s.hold(0.35);
    await s.click(comment);
  });
}

export async function mention({ film, page }: Scene) {
  const field = page.getByRole("textbox", { name: "Add a comment" });
  await film.shot("mention", "split", async (s) => {
    await s.show(page, { on: field, zoom: 1.3 });
    s.hide();
    await field.focus();
    s.hold(0.2);
    await s.type("@Plan", 5);
    const option = page.getByRole("option", { name: /Planner/ });
    await expect(option).toBeVisible();
    await s.change(async () => undefined);
    await s.click(option);
    await s.type(request);
    s.hold(0.3);
    await s.point(page.getByRole("button", { name: "Comment", exact: true }));
  });
}

export async function post({ page }: Scene, id: string, delivered: Delivered) {
  const [sent] = await Promise.all([
    page.waitForResponse(
      (response) =>
        response.url().endsWith(R.comments(id)) &&
        response.request().method() === "POST",
    ),
    page.getByRole("button", { name: "Comment", exact: true }).click(),
  ]);
  expect(sent.status()).toBe(201);
  const thread = await sent.json();
  await delivered(id);
  return String(thread.id);
}

/** Version 2 over the live socket, then the agent's reply in the thread. */
export async function reload(scene: Scene, id: string, threadId?: string) {
  const { agent, film, page } = scene;
  const tray = row(page, "Sourdough").locator(".tray");
  await film.shot("reload", "split", async (s) => {
    await s.show(page, { zoom: threadId ? 1 : 1.15 });
    s.hide();
    s.hold(1.1);
    await s.change(async () => {
      await call(agent, "publish_artifact", {
        id,
        format: "html",
        content: bakery.orders({ trays: true }),
      });
      await arrived(page, "trays");
      await expect(total(page)).not.toHaveText("0");
    });
    await s.ring(tray);
    if (!threadId) return;
    s.hold(1.5);
    const reply = page.getByText(answer);
    await s.change(async () => {
      await call(agent, "add_comment", { id, threadId, body: answer });
      await expect(reply).toBeVisible();
    });
    await s.look({ on: reply, zoom: 1.35 }, 50);
    s.hold(0.5);
    await s.ring(reply);
  });
}

async function picture(scene: Scene, id: string, kind: "sunrise" | "garden") {
  const canvas = await scene.page.context().newPage();
  await canvas.setViewportSize({ width: 600, height: 800 });
  await canvas.setContent(`<style>body{margin:0}</style>${bakery.flyer(kind)}`);
  const bytes = await canvas.locator("svg").screenshot({ scale: "css" });
  await canvas.close();
  const { pictureId, url } = await call(scene.agent, "create_comment_picture", {
    id,
    type: "image/png",
    bytes: bytes.length,
  });
  const put = await fetch(new URL(String(url), APP), {
    method: "PUT",
    headers: { "content-type": "image/png" },
    body: new Uint8Array(bytes),
  });
  expect(put.status, await put.text()).toBe(200);
  return { pictureId };
}

/** Pulls the phone sheet all the way up, out of shot. */
export async function openSheet(page: Page) {
  const handle = page.locator("[data-sheet-handle]");
  await handle.hover();
  await page.mouse.down();
  await page.mouse.move(195, 60, { steps: 8 });
  await page.mouse.up();
}

/** The phone half: a question with two pictures, a pick and its undo. */
export async function ask(
  scene: Scene,
  id: string,
  delivered: Delivered,
  full = false,
) {
  const { agent, film, page } = scene;
  const { threadId } = await call(agent, "add_comment", {
    id,
    body: "The printer needs the file today.",
    ask: {
      question: "Which flyer goes in the window?",
      options: [
        {
          id: "sunrise",
          label: "Sunrise",
          detail: "Bright, easy to spot from the street.",
          picture: await picture(scene, id, "sunrise"),
        },
        {
          id: "garden",
          label: "Garden",
          detail: "Dark green, like the shop front.",
          picture: await picture(scene, id, "garden"),
        },
      ],
      to: [{ key: "me" }],
    },
  });
  await page.setViewportSize(views.phone);
  await page.goto(`${APP}/a/${id}?thread=${threadId}`);
  const card = page
    .locator("[data-ask]")
    .filter({ hasText: "Which flyer goes" });
  const garden: Locator = card.locator('[data-option="garden"]');
  await expect(garden).toBeVisible();
  if (!full) await openSheet(page);
  await film.shot("phone", "phone", async (s) => {
    await s.show(page);
  });
  if (full)
    await film.shot("sheet", "phone", async (s) => {
      await s.show(page);
      s.hold(0.5);
      await s.drag(page.locator("[data-sheet-handle]"), -260);
    });
  const pending = card.locator(".snack");
  const receipt = card.getByText("Answer sent");
  const tick = async () => {
    await page.clock.pauseAt(
      new Date((await page.evaluate(() => Date.now())) + 200),
    );
  };
  await film.shot(full ? "choice" : "undo", "phone", async (s) => {
    await s.show(page);
    s.hold(0.4);
    await tick();
    await s.click(garden, () => expect(pending).toContainText("5s"));
    await s.ring(card.getByRole("button", { name: "Undo send" }));
    for (let n = 0; n < (full ? 4 : 2); n++) {
      s.hold(0.95);
      await s.change(() => page.clock.runFor(1000));
    }
    if (full) return;
    s.hold(0.6);
    await s.ring(null);
    await s.change(async () => {
      await page.clock.resume();
      await card.getByRole("button", { name: "Send now", exact: true }).click();
      await delivered(id, "ask_answered");
      await expect(receipt).toBeVisible();
    });
  });
  if (!full) return;
  await film.shot("receipt", "phone", async (s) => {
    await page.clock.runFor(1500);
    await page.clock.resume();
    await delivered(id, "ask_answered");
    await expect(receipt).toBeVisible();
    await s.show(page);
    s.hide();
    s.hold(0.4);
    await s.ring(receipt);
  });
}
