import { R } from "@oa/shared";
import { expect } from "@playwright/test";
import {
  APP,
  artifactFrame,
} from "../../../apps/dashboard/e2e/real/fixtures.ts";
import { publish } from "./checklist.ts";
import { palette } from "./picnic.ts";
import { call, type Scene } from "./workspace.ts";

export async function sharing(scene: Scene) {
  const { page, agent, take } = scene;
  const folder = await page.request.post(APP + R.folders, {
    headers: { "X-OA-Request": "1" },
    data: { name: "Picnic plans" },
  });
  await expect(folder).toBeOK();
  const { id: folderId } = await folder.json();
  const id = await publish(scene, { folderId });
  await call(agent, "publish_artifact", {
    folderId,
    title: "Lunch menu",
    format: "markdown",
    content: "# Lunch for six\n\nSandwiches, fruit and lemonade.",
  });
  const button = page.getByRole("button", { name: "Share", exact: true });
  const access = page.getByRole("combobox", { name: "General access" });
  // OS select popups aren't visible in headless captures. Show three seeded
  // local examples instead. Do not change access on the original checklist.
  const open = async (example: string, first = false) => {
    await page.goto(`${APP}/a/${example}`);
    await expect(artifactFrame(page).locator("output")).toContainText("packed");
    if (first) await take("share", button);
    await button.click();
    await page.getByRole("button", { name: /^Manage access/ }).click();
  };
  await open(id, true);
  await expect(access).toHaveValue("private");
  await take("restricted", access);
  for (const visibility of ["team", "public"] as const) {
    await open(await publish(scene, { visibility }));
    await expect(access).toHaveValue(visibility);
    await take(visibility, access);
  }
  await open(id);
  const reviewer = "ellis@example.test";
  await page.getByRole("textbox", { name: /^Email/ }).fill(reviewer);
  await page.getByRole("combobox", { name: "Invite role" }).click();
  await take("reviewer", page.getByRole("option", { name: "Commenter" }));

  await page.goto(`${APP}/f/${folderId}`);
  const menu = page.getByRole("button", { name: "Folder menu" });
  await expect(page.getByRole("link", { name: "Lunch menu" })).toBeVisible();
  await take("folder", menu);
  await menu.click();
  await page.getByRole("menuitem", { name: /Share/ }).click();
  const dialog = page.getByRole("dialog");
  const email = dialog.getByLabel("Email address");
  await email.fill(reviewer);
  await dialog.getByRole("combobox", { name: "Role" }).click();
  await page.getByRole("option", { name: "Commenter" }).click();
  const share = dialog.getByRole("button", { name: "Share", exact: true });
  await take("folder-share", share);
  await share.click();
  await take(
    "preview",
    dialog.getByRole("button", { name: "Confirm share" }),
    "hold",
  );

  const agreement = await call(agent, "publish_artifact", {
    title: "Picnic space agreement",
    format: "html",
    comments: true,
    content: `<!doctype html><style>${palette}main{max-width:680px;margin:9vh auto} h1{font-size:48px}</style>
      <main><small>River Park / West lawn</small><h1>Picnic space agreement</h1>
      <p>Saturday from noon to two. Six guests will leave the lawn clear and return the borrowed tables.</p>
      <hr><p>Organizer signature</p></main>`,
  });
  const url = `${APP}/a/${agreement.id}`;
  await page.goto(url);
  await take(
    "version",
    artifactFrame(page).getByText("Picnic space agreement"),
  );
  const request = await call(agent, "request_signatures", {
    id: agreement.id,
    version: 1,
    parties: [
      { name: "Alex Lane", email: "alex@example.test", role: "signer" },
    ],
  });
  await page.goto(`${url}?thread=${request.threadId}`);
  await expect(
    artifactFrame(page).getByText("Organizer signature"),
  ).toBeVisible();
  const card = page
    .locator("[data-ask]")
    .filter({ hasText: "Send signing invitations" });
  await take(
    "request",
    card.getByText(/Send signing invitations for version 1/),
    "hold",
  );
  await card.getByRole("button", { name: "More", exact: true }).click();
  await take("signer", card.getByText(/alex@example.test/));
  await take("hold", card.getByRole("button", { name: /Keep unsent/ }));
}
