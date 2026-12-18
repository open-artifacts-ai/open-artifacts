import { expect } from "@playwright/test";
import {
  APP,
  artifactFrame,
  createToken,
} from "../../../apps/dashboard/e2e/real/fixtures.ts";
import type { Agent } from "../../../apps/dashboard/e2e/real/mcp-client.ts";
import { publish } from "./checklist.ts";
import { call, connectedAgent, type Scene } from "./workspace.ts";

async function notes({ page, take }: Scene, agent: Agent) {
  try {
    await call(agent, "save_memory", {
      // Explicit scope keeps this note global even in a linked project.
      alwaysOn: false,
      title: "Short summaries",
      summary: "Write two sentences at most.",
      body: "Keep summaries to two sentences.",
    });
    const project = "picnic";
    await call(agent, "save_memory", {
      project,
      title: "Order lunch on Thursdays",
      summary: "The café needs the final head count.",
      body: "Send the lunch order on Thursday.",
    });
    await page.goto(`${APP}/memory`);
    const launch = page.getByRole("button", { name: "Connect agent" });
    await take("memory", launch);
    await launch.click();
    const dialog = page.getByRole("dialog", {
      name: "Connect an agent to Memory",
    });
    await take("url", dialog.getByRole("button", { name: "Copy URL" }));
    await dialog.getByRole("tab", { name: "Generic" }).click();
    await take("tools", dialog.getByText("load_memory"));
    await page.keyboard.press("Escape");
    await take("global", page.getByText("Short summaries"));
    const folder = page
      .locator("[data-memory-projects] a")
      .filter({ hasText: project });
    await take("projects", folder);
    await folder.click();
    await take("project", page.getByText("Order lunch on Thursdays"));
    await take(
      "precedence",
      page.getByText("Project rules win on conflict with global rules"),
    );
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
    await page.goto(`${APP}/a/${artifactId}?thread=${threadId}`);
    await expect(
      artifactFrame(page).getByText(
        "Start every weekly update with the next deadline.",
      ),
    ).toBeVisible();
    const card = page.locator("[data-ask]").filter({ hasText: rule });
    await take("always", card.getByText(/as an always-on memory rule/), "hold");
    const approve = card.getByRole("button", { name: /Add to Always-on/ });
    await take("approve", approve);
    await approve.click();
    await expect(card.getByText(/was told\./)).toBeVisible();
    const loaded = await call(agent, "load_memory", { project });
    expect(loaded.global).toMatchObject({
      alwaysOn: [expect.objectContaining({ title: rule })],
    });
    await take(
      "approved",
      card.getByRole("button", { name: /Add to Always-on.*You decided/ }),
      "hold",
    );
  } finally {
    await agent.close();
  }
}

export async function memory(scene: Scene, openMemory: () => Promise<Agent>) {
  const { page, take, agent } = scene;
  await notes(scene, await openMemory());
  const reviewer = await connectedAgent(
    page,
    await createToken(page, "Reviewer"),
    "Reviewer",
    "Studio",
  );
  try {
    await page.goto(`${APP}/agents`);
    const row = page.locator("[data-agent-row]");
    await expect(row).toHaveCount(2);
    await take("bus", row.first(), "hold");
    for (const [key, name] of [
      ["first", "Planner"],
      ["second", "Reviewer"],
    ]) {
      const selected = row.filter({ hasText: name });
      await selected.click();
      await expect(selected).toHaveAttribute("aria-pressed", "true");
      await take(key, selected);
    }
    const id = await publish(scene);
    const { threadId } = await call(agent, "add_comment", {
      id,
      body: "@Reviewer When do we need the final head count?",
    });
    await reviewer.delivered(id);
    await page.goto(`${APP}/a/${id}?thread=${threadId}`);
    await expect(artifactFrame(page).locator("output")).toContainText("packed");
    await take(
      "review",
      page.getByText(/When do we need the final head count/),
    );
    const body = "By Thursday. That’s when we place the lunch order.";
    await call(reviewer.agent, "add_comment", { id, threadId, body });
    await take("result", page.getByText(body));
  } finally {
    await reviewer.close();
  }
}
