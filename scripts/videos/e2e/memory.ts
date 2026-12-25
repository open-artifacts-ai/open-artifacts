import { expect } from "@playwright/test";
import {
  APP,
  artifactFrame,
  createToken,
} from "../../../apps/dashboard/e2e/real/fixtures.ts";
import type { Agent } from "../../../apps/dashboard/e2e/real/mcp-client.ts";
import { openSheet, publish, total } from "./board.ts";
import { views } from "./camera.ts";
import { call, connectedAgent, type Scene } from "./workspace.ts";

const project = "opening-day";
export async function seedNotes(agent: Agent) {
  await call(agent, "save_memory", {
    // Explicit scope keeps this note global even in a linked project.
    alwaysOn: false,
    title: "Short summaries",
    summary: "Write two sentences at most.",
    body: "Keep summaries to two sentences.",
  });
  await call(agent, "save_memory", {
    project,
    title: "Flour comes on Thursdays",
    summary: "The mill needs the order two days before.",
    body: "Send the flour order on Tuesday.",
  });
}

async function notes({ page, film }: Scene, agent: Agent) {
  try {
    await seedNotes(agent);
    await page.goto(`${APP}/memory`);
    const connect = page.getByRole("button", { name: "Connect agent" });
    await film.shot("notes", "split", async (s) => {
      await expect(page.getByText("Short summaries")).toBeVisible();
      const mine = page.getByText(/Private to you/).first();
      await s.show(page);
      s.hold(0.9);
      await s.look({ on: mine, zoom: 1.5 });
      s.hold(0.8);
      await s.ring(mine);
    });
    const dialog = page.getByRole("dialog", {
      name: "Connect an agent to Memory",
    });
    await film.shot("url", "split", async (s) => {
      await s.show(page);
      s.hold(0.6);
      await s.click(connect, () => expect(dialog).toBeVisible());
      const copy = dialog.getByRole("button", { name: "Copy URL" });
      // The fixture answers on localhost. Show a workspace's own address.
      await s.change(() =>
        dialog.evaluate((el) => {
          const own = "https://little-fern.open-artifacts.app";
          for (const input of el.querySelectorAll("input"))
            input.value = input.value.replace(location.origin, own);
          for (const code of el.querySelectorAll("pre, code"))
            code.innerHTML = code.innerHTML.replaceAll(location.origin, own);
        }),
      );
      await s.look({ on: dialog, zoom: 1.35 });
      s.hold(0.8);
      await s.point(copy);
    });
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    const summary = page.getByText("Short summaries");
    await film.shot("global", "split", async (s) => {
      await s.show(page, { on: summary, zoom: 1.8 });
      s.hold(1.1);
      await s.ring(summary);
    });
    const folder = page
      .locator("[data-memory-projects] a")
      .filter({ hasText: project });
    await film.shot("project", "split", async (s) => {
      await s.show(page, { on: folder, zoom: 1.6 });
      s.hold(0.7);
      await s.point(folder);
      await folder.click();
      const flour = page.getByText("Flour comes on Thursdays");
      await expect(flour).toBeVisible();
      s.hold(0.2);
      await s.show(page, { on: flour, zoom: 1.6 });
      s.hold(1.4);
      await s.ring(flour);
    });
    await film.shot("precedence", "split", async (s) => {
      const rule = page.getByText(
        "Project rules win on conflict with global rules",
      );
      await s.show(page, { on: rule, zoom: 1.7 });
      s.hold(0.9);
      await s.ring(rule);
    });
    const rule = "Lead with the next deadline";
    const proposal = await call(agent, "save_memory", {
      title: rule,
      summary: "Weekly updates",
      body: "Start every weekly update with the next deadline.",
      alwaysOn: true,
    });
    const { artifactId, threadId } = proposal.alwaysOnProposal as {
      artifactId: string;
      threadId: string;
    };
    await page.setViewportSize(views.phone);
    await page.goto(`${APP}/a/${artifactId}?thread=${threadId}`);
    await expect(
      artifactFrame(page).getByText(
        "Start every weekly update with the next deadline.",
      ),
    ).toBeAttached();
    const card = page.locator("[data-ask]").filter({ hasText: rule });
    await expect(card).toBeVisible();
    await openSheet(page);
    await film.shot("always", "phone", async (s) => {
      await s.show(page);
    });
    const approve = card.getByRole("button", { name: /Add to Always-on/ });
    await film.shot("approve", "phone", async (s) => {
      await s.show(page);
      s.hold(1.6);
      await s.click(approve);
      s.hold(1);
      await s.change(async () => {
        const now = card.getByRole("button", { name: "Send now", exact: true });
        if (await now.isVisible()) await now.click();
        await expect(card.getByText(/You decided/).first()).toBeVisible();
      });
    });
    const loaded = await call(agent, "load_memory", { project });
    expect(loaded.global).toMatchObject({
      alwaysOn: [expect.objectContaining({ title: rule })],
    });
  } finally {
    await agent.close();
  }
}

export async function memory(scene: Scene, openMemory: () => Promise<Agent>) {
  const { page, film, agent } = scene;
  film.card("intro");
  await page.setViewportSize(views.split);
  await notes(scene, await openMemory());
  await page.setViewportSize(views.split);
  const reviewer = await connectedAgent(
    page,
    await createToken(page, "Reviewer"),
    "Reviewer",
    "Studio",
  );
  try {
    await page.goto(`${APP}/agents`);
    const rows = page.locator("[data-agent-row]");
    await expect(rows).toHaveCount(2);
    await expect(rows.getByText("Checking the flour order")).toBeVisible();
    await film.shot("bus", "split", async (s) => {
      await s.show(page);
      s.hold(1.2);
      await s.look({ on: rows.first(), zoom: 1.25 });
      s.hold(0.8);
      await s.ring(rows.filter({ hasText: "Planner" }));
      s.hold(1.4);
      await s.ring(rows.filter({ hasText: "Reviewer" }));
    });
    const id = await publish(scene);
    const question = "Is one flour delivery enough for 42 buns?";
    const { threadId } = await call(agent, "add_comment", {
      id,
      body: `@Reviewer ${question}`,
    });
    await reviewer.delivered(id);
    await page.goto(`${APP}/a/${id}?thread=${threadId}`);
    await expect(total(page)).not.toHaveText("0");
    await film.shot("question", "split", async (s) => {
      const text = page.getByText(question).last();
      await s.show(page);
      s.hold(1.2);
      await s.look({ on: text, zoom: 1.6 });
      s.hold(1);
      await s.ring(text);
    });
    const body = "Yes. One bag covers 60, so there is some to spare.";
    await film.shot("result", "split", async (s) => {
      const reply = page.getByText(body);
      await s.show(page);
      s.hold(0.7);
      await s.change(async () => {
        await call(reviewer.agent, "add_comment", { id, threadId, body });
        await expect(reply).toBeVisible();
      });
      s.hold(0.6);
      await s.ring(reply);
    });
  } finally {
    await reviewer.close();
  }
  film.card("outro");
}
