// #3533 slice 2: Leo's "List plus a side panel". The page is the title, the
// list and the details panel — no tab strip and no box around the content —
// and clicking an agent fills the panel with its details. A phone stacks the
// panel under the list and waits for the click. The panel is details only:
// Message, Rename and Stop are out of this slice by Leo's pick ("drop",
// 2026-12-04) until the bus has routes to a session's process.
// The detail of every state lives in test/bus.test.tsx and
// test/agent-rows.test.ts.
import { expect, test } from "@playwright/test";

test("1280: the list on the left, the agent's details on the right, no tabs and no inner box", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto("/agents?mock=bus");
  await page.waitForLoadState("networkidle");

  // The title sits on the page itself: no tab strip, and nothing boxed.
  await expect(
    page.getByRole("heading", { level: 1, name: "Agents" }),
  ).toBeVisible();
  await expect(page.locator("[role=tablist]")).toHaveCount(0);
  await expect(
    page.getByRole("navigation", { name: "Agents sections" }),
  ).toHaveCount(0);
  await expect(page.locator("[data-slot=card]")).toHaveCount(0);
  const boxed = await page.evaluate(() => {
    let el: Element | null = document.querySelector("h1");
    while (el && el.tagName !== "MAIN" && el !== document.body) {
      const s = getComputedStyle(el);
      if (s.borderTopWidth !== "0px" || s.borderLeftWidth !== "0px")
        return el.className;
      el = el.parentElement;
    }
    return null;
  });
  expect(boxed).toBeNull();

  // The list, full width and grouped by project.
  const list = page.getByRole("list", { name: "Agents in open-artifacts" });
  await expect(list).toBeVisible();
  await expect(list.getByRole("button", { name: /oa-manager/ })).toBeVisible();

  // The panel opens on the first agent by itself, never as an empty column.
  const panel = page.getByRole("complementary", { name: "Agent details" });
  await expect(panel).toBeVisible();
  // Details only: no Message, Rename or Stop (asserted by name, so putting one
  // back is a deliberate change).
  for (const name of ["Message", "Rename", "Stop"]) {
    await expect(panel.getByRole("button", { name })).toHaveCount(0);
    await expect(page.getByRole("button", { name })).toHaveCount(0);
  }

  // Clicking another agent moves the panel to it, details and all.
  await list.getByRole("button", { name: /oa-design/ }).click();
  await expect(panel).toContainText("oa-design");
  await expect(panel).toContainText("Machine");
  await expect(panel).toContainText("Folder");
  await expect(panel).toContainText("Project");
  await expect(panel).toContainText("Started");
  await expect(panel).toContainText("Role");
  await expect(panel.getByRole("button", { name: /oa-design/ })).toHaveCount(0);

  // The list and the panel sit side by side, the panel to the right.
  const listBox = await list.boundingBox();
  const panelBox = await panel.boundingBox();
  if (!listBox || !panelBox) throw new Error("no boxes");
  expect(panelBox.x).toBeGreaterThan(listBox.x + listBox.width - 1);

  // Nothing scrolls sideways.
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth > window.innerWidth,
    ),
  ).toBe(false);
});

test("390: the panel stays closed until an agent is clicked, then stacks under the list", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/agents?mock=bus");
  await page.waitForLoadState("networkidle");

  const panel = page.getByRole("complementary", { name: "Agent details" });
  await expect(panel).toHaveCount(0);

  const list = page.getByRole("list", { name: "Agents in open-artifacts" });
  await expect(list).toBeVisible();
  await list.getByRole("button", { name: /oa-manager/ }).click();

  await expect(panel).toBeVisible();
  for (const name of ["Message", "Rename", "Stop"])
    await expect(panel.getByRole("button", { name })).toHaveCount(0);
  await expect(panel).toContainText("oa-manager");
  // The details a phone shows: app, machine, folder, project, started, role.
  for (const word of ["App", "Machine", "Folder", "Project", "Started", "Role"])
    await expect(panel).toContainText(word);

  // Stacked: the panel starts below the list, not beside it. Opening it on a
  // phone smooth-scrolls it into view, so two boundingBox() calls can straddle
  // a scroll step and disagree (#3696). Read both rects in one tick instead:
  // their difference does not depend on the scroll position.
  const listEl = await list.elementHandle();
  const gap = await panel.evaluate(
    (p, l) =>
      p.getBoundingClientRect().top -
      (l as Element).getBoundingClientRect().bottom,
    listEl,
  );
  expect(gap).toBeGreaterThan(-1);

  // Its × closes it again.
  await panel.getByRole("button", { name: "Close the agent details" }).click();
  await expect(panel).toHaveCount(0);

  // Nothing scrolls sideways.
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth > window.innerWidth,
    ),
  ).toBe(false);
});

test("the panel is details only: no Message, Rename or Stop anywhere", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto("/agents?mock=bus");
  const panel = page.getByRole("complementary", { name: "Agent details" });
  await expect(panel).toBeVisible();
  await page
    .getByRole("list", { name: "Agents in open-artifacts" })
    .getByRole("button", { name: /oa-manager/ })
    .click();
  await expect(panel).toContainText("oa-manager");

  // By role and name, so a later reintroduction is caught deliberately.
  for (const name of ["Message", "Rename", "Stop"]) {
    await expect(panel.getByRole("button", { name })).toHaveCount(0);
    await expect(panel.getByRole("link", { name })).toHaveCount(0);
    await expect(page.getByRole("button", { name })).toHaveCount(0);
    await expect(page.getByRole("menuitem", { name })).toHaveCount(0);
  }
  await expect(panel.getByRole("group", { name: "Agent actions" })).toHaveCount(
    0,
  );

  // What it does show: the details, and the one link out (the app it runs).
  for (const word of [
    "oa-manager",
    "App",
    "Machine",
    "Folder",
    "Project",
    "Started",
    "Role",
  ])
    await expect(panel).toContainText(word);
  await expect(
    panel.getByRole("link", { name: "See the app" }),
  ).toHaveAttribute("href", "/settings/agents#apps");
});
