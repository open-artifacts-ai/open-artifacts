import { R } from "@oa/shared";
import { expect, type Page } from "@playwright/test";
import {
  APP,
  artifactFrame,
} from "../../../apps/dashboard/e2e/real/fixtures.ts";
import { desktop } from "./desktop.ts";
import { map, picnic } from "./picnic.ts";
import { call, type connectedAgent, type Scene } from "./workspace.ts";

type Delivered = Awaited<ReturnType<typeof connectedAgent>>["delivered"];

export async function publish(
  { agent }: Scene,
  input: Record<string, unknown> = {},
) {
  const result = await call(agent, "publish_artifact", {
    title: "Picnic",
    format: "html",
    content: picnic(),
    comments: true,
    capabilities: { db: true },
    ...input,
  });
  return String(result.id);
}

export async function read(page: Page, id: string) {
  // Subscribe before publishing a revision, including on slow machines.
  const hello = page
    .waitForEvent("websocket", (ws) => ws.url().includes(R.events(id)))
    .then((ws) =>
      ws.waitForEvent(
        "framereceived",
        ({ payload }) => JSON.parse(String(payload)).type === "hello",
      ),
    );
  await page.goto(`${APP}/a/${id}`);
  await hello;
  await expect(artifactFrame(page).locator("output")).toContainText("packed");
}

export async function pack({ page, take }: Scene) {
  const frame = artifactFrame(page);
  const box = frame.getByRole("checkbox", { name: "Pack Blanket" });
  await take("packed", box, {
    update: async () => {
      await box.check();
      await expect(frame.locator("output")).toHaveText("1 of 2 packed");
    },
  });
}

async function post(page: Page, id: string, anchor: "text" | "pin") {
  const [submitted] = await Promise.all([
    page.waitForResponse(
      (response) =>
        response.url().endsWith(R.comments(id)) &&
        response.request().method() === "POST",
    ),
    page.getByRole("button", { name: "Comment", exact: true }).click(),
  ]);
  expect(submitted.status()).toBe(201);
  const thread = await submitted.json();
  expect(thread.anchor.kind).toBe(anchor);
  return thread.id as string;
}

async function pin({ page, take, agent }: Scene) {
  const { id } = await call(agent, "publish_artifact", {
    title: "Picnic map",
    format: "image",
    entry: "map.svg",
    files: { "map.svg": map },
    comments: true,
  });
  await page.goto(`${APP}/a/${id}`);
  const image = artifactFrame(page).locator(".oa-image img");
  await image.evaluate((img: HTMLImageElement) => img.decode());
  await take("pin", image);
  await image.click();
  const field = page.getByRole("textbox", { name: "Add a comment" });
  await field.focus();
  await take("pin-note", field, { type: "Meet here?" });
  await post(page, String(id), "pin");
}

async function ask(
  { page, take, agent }: Scene,
  id: string,
  drag: boolean,
  delivered: Delivered,
) {
  const { threadId } = await call(agent, "add_comment", {
    id,
    body: "One last detail for Saturday.",
    anchor: { kind: "text", exact: "Sandwiches", prefix: "", suffix: "" },
    ask: {
      question: "Where should we get the sandwiches?",
      options: [
        { id: "home", label: "Make them at home" },
        { id: "cafe", label: "Order from the café" },
      ],
      to: [{ key: "me" }],
    },
  });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`${APP}/a/${id}?thread=${threadId}`);
  await expect(artifactFrame(page).locator("output")).toHaveText(
    "1 of 3 packed",
  );
  const card = page
    .locator("[data-ask]")
    .filter({ hasText: "Where should we get" });
  await take(
    "phone",
    card.getByText("Where should we get the sandwiches?"),
    "hold",
  );
  if (drag) {
    const handle = page.locator("[data-sheet-handle]");
    await take("sheet", handle, "drag");
  }
  const choice = card.locator('[data-option="cafe"]');
  await take("choice", choice);
  await choice.click();
  await delivered(id, "ask_answered");
  await expect(choice).toContainText("You decided");
  await take("receipt", card.locator("[data-ask-decided-foot]"), "hold");
}

export async function checklist(
  scene: Scene,
  film: "launch" | "setup" | "comments",
  delivered: Delivered,
) {
  const { page, take, agent } = scene;
  const id = await publish(scene);
  const quantities = film === "comments";
  const frame = artifactFrame(page);
  const item = frame.getByText("Sandwiches", { exact: true });
  await read(page, id);
  if (film === "launch") await take("cold-open", item, "hold");
  if (!quantities) {
    await desktop(scene);
    await take("published", item);
  }
  if (film === "launch") await pack(scene);
  await item.dblclick();
  const comment = page.getByRole("button", { name: "Comment on selection" });
  await expect(comment).toBeVisible();
  await take("select", item);
  await comment.click();
  const field = page.getByRole("textbox", { name: "Add a comment" });
  await field.pressSequentially("@Plan");
  const option = page.getByRole("option", { name: /Planner/ });
  const request = quantities
    ? "Add a quantity beside each item and reply here."
    : "Please add napkins to the list and reply here.";
  await take("mention", option, { select: true, type: request });
  const threadId = await post(page, id, "text");
  await delivered(id);
  await take(
    "posted",
    page.locator("[data-comment]").filter({ hasText: request }),
    "hold",
  );
  if (quantities) await pin(scene);

  await read(page, id);
  await take("reload", item, {
    update: async () => {
      await call(agent, "publish_artifact", {
        id,
        format: "html",
        content: picnic({ quantities, napkins: !quantities }),
      });
      await expect(
        page.getByRole("status").filter({ hasText: "Updated to version 2" }),
      ).toBeVisible();
      await expect(page.locator("iframe.oa-vframe")).toHaveCount(1);
      await expect(
        frame.getByText(quantities ? "× 6" : "Napkins"),
      ).toBeVisible();
      await expect(frame.locator("output")).toContainText("packed");
    },
  });
  if (quantities) {
    await frame.getByRole("checkbox", { name: "Pack Blanket" }).check();
    await expect(frame.locator("output")).toHaveText("1 of 2 packed");
    await call(agent, "publish_artifact", {
      id,
      format: "html",
      content: picnic({ quantities, napkins: true }),
    });
    const view = page.getByRole("button", { name: "New version" });
    await take("busy", view);
    await view.click();
    await expect(page.locator('iframe.oa-vframe[src*="/v3/"]')).toBeVisible();
    await expect(page.locator("iframe.oa-vframe")).toHaveCount(1);
    await expect(frame.locator("output")).toHaveText("1 of 3 packed");
    await take("view", frame.getByText("Napkins"));
  } else {
    const body = "Added napkins to the checklist.";
    await call(agent, "add_comment", { id, threadId, body });
    await page.goto(`${APP}/a/${id}?thread=${threadId}`);
    await expect(frame.locator("output")).toContainText("packed");
    await take("reply", page.getByText(body));
  }
  if (film !== "setup") await ask(scene, id, quantities, delivered);
}
