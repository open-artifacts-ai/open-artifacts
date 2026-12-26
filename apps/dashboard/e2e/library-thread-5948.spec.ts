import { expect, type Page, test } from "@playwright/test";

// #5948: persistent single-thread Library @Assistant panel & Settings Erase row
// against design of record 7np4xorrZUzXG41W v1.
const FLAG_OFF = "flags=agents.hosted_ai,slides.enabled";
const FLAG_ON = "flags=agents.hosted_ai,ai.library_thread,slides.enabled";
const INSTALLS = [
  ["self-hosted", ""],
  ["hosted", "&hosted=solo"],
] as const;

const pill = (page: Page) =>
  page.getByRole("button", { name: /^Open Assistant/ }).first();
const dialog = (page: Page) => page.getByRole("dialog");

async function openPanel(page: Page, url: string) {
  await page.goto(url);
  await pill(page).click();
  await expect(dialog(page)).toBeVisible();
}

for (const [install, q] of INSTALLS) {
  test.describe(`Library thread (${install})`, () => {
    test("flag off keeps the existing one-shot panel and hides Settings Erase", async ({
      page,
    }) => {
      await openPanel(page, `/?${FLAG_OFF}${q}`);
      await expect(dialog(page).getByLabel("Prompt")).toBeVisible();
      await expect(dialog(page).getByLabel("Message @Assistant")).toHaveCount(
        0,
      );

      await page.goto(`/settings/agents?${FLAG_OFF}${q}`);
      await expect(
        page.getByRole("heading", { name: "Your built-in assistant" }),
      ).toBeVisible();
      await expect(page.getByText("Your Library conversation")).toHaveCount(0);
    });

    test("flag on: empty suggestions, send to answer, save answer as page inline", async ({
      page,
    }) => {
      await openPanel(page, `/?${FLAG_ON}${q}`);
      const panel = dialog(page);

      // No "new chat", session switcher, or erase control in the panel.
      await expect(panel.getByText(/new chat/i)).toHaveCount(0);
      await expect(panel.getByText(/erase/i)).toHaveCount(0);

      // Hosted vs self-hosted model control difference only.
      if (install === "hosted") {
        await expect(
          panel.getByRole("button", { name: /model/i }),
        ).toBeVisible();
      } else {
        await expect(panel.getByText(/Self-hosted/)).toBeVisible();
        await expect(panel.getByRole("button", { name: /model/i })).toHaveCount(
          0,
        );
      }

      // Clicking a suggestion fills the composer.
      await panel
        .getByRole("button", { name: "What changed recently?" })
        .click();
      await expect(panel.getByLabel("Message @Assistant")).toHaveValue(
        "What changed recently?",
      );

      // Sending shows the message and resolves to an answer with Save as page.
      await panel.getByRole("button", { name: /^Send/ }).click();
      await expect(
        panel.getByText("This is a sample answer for the mock."),
      ).toBeVisible();
      await panel.getByRole("button", { name: "Save as page" }).click();
      await expect(panel.getByText("Library · Only me")).toBeVisible();
      await panel.getByRole("button", { name: "Create Doc" }).click();

      // Created card appears inline in the thread without closing the panel.
      await expect(panel.locator("a.oa-lib-made")).toBeVisible();
      await expect(panel).toBeVisible();
    });

    test("resumed thread: earlier messages, lost access source, folder chip & shared audience gate", async ({
      page,
    }) => {
      await openPanel(
        page,
        `/f/FldQ4Launch00001?folders=1&${FLAG_ON},folders.enabled&thread=resumed${q}`,
      );
      const panel = dialog(page);
      await expect(
        panel.getByText(
          "Older messages are summarized for @Assistant. You can still read them.",
        ),
      ).toBeVisible();
      await expect(
        panel.getByText("A page you can no longer open"),
      ).toBeVisible();
      await expect(panel.locator(".oa-lib-gone a")).toHaveCount(0);

      // Load earlier messages.
      await panel
        .getByRole("button", { name: "Show earlier messages" })
        .click();
      await expect(panel.getByText("An earlier question")).toBeVisible();

      // Folder context chip can be removed.
      await expect(panel.getByText("Q4 Launch folder")).toBeVisible();
      await panel
        .getByRole("button", { name: "Remove Q4 Launch folder" })
        .click();
      await expect(panel.getByText("Q4 Launch folder")).toHaveCount(0);

      // Save as page in a shared folder gates Create Doc on the access checkbox.
      await panel.getByRole("button", { name: "Save as page" }).click();
      const create = panel.getByRole("button", { name: "Create Doc" });
      await expect(create).toBeDisabled();
      await panel
        .getByRole("checkbox", {
          name: "I understand all folder members can access this page.",
        })
        .check();
      await expect(create).toBeEnabled();
    });

    test("working state: live steps, queued message, and Stop stops the turn", async ({
      page,
    }) => {
      await openPanel(page, `/?${FLAG_ON}&thread=working${q}`);
      const panel = dialog(page);
      await expect(
        panel.getByText("Reading December launch review"),
      ).toBeVisible();
      await expect(panel.getByText("Queued. Goes next.")).toBeVisible();

      await panel.getByRole("button", { name: "Stop" }).click();
      await expect(
        panel.getByText("Stopped. Nothing was saved."),
      ).toBeVisible();
      await expect(
        panel.getByRole("button", { name: "Try again" }),
      ).toBeVisible();
    });

    test("living draft replacement, no-match recovery, agent reply, and error rollbacks", async ({
      page,
    }) => {
      // Revised draft shows replacement note and follow-up suggestion.
      await openPanel(page, `/?${FLAG_ON}&thread=draft2${q}`);
      await expect(
        dialog(page).getByText("Draft replaced by the one below"),
      ).toBeVisible();
      await expect(
        dialog(page).getByText("Draft, not saved · updated just now"),
      ).toBeVisible();
      await expect(
        dialog(page).getByRole("button", { name: "Make it shorter" }),
      ).toBeVisible();

      // No-match offers useful next actions.
      await openPanel(page, `/?${FLAG_ON}&thread=nomatch${q}`);
      await expect(
        dialog(page).getByRole("button", { name: "Ask an agent" }),
      ).toBeVisible();
      await expect(
        dialog(page).getByRole("button", { name: "Draft this page" }),
      ).toBeVisible();

      // Agent reply lets user target the agent with a removable chip.
      await openPanel(page, `/?${FLAG_ON}&thread=agent${q}`);
      await dialog(page)
        .getByRole("button", { name: "Reply to Design" })
        .click();
      await expect(
        dialog(page).getByText("To Design", { exact: true }),
      ).toBeVisible();

      // Send failure rolls back and keeps composer text.
      await openPanel(page, `/?${FLAG_ON}&threadfail=send${q}`);
      const input = dialog(page).getByLabel("Message @Assistant");
      await input.fill("Keep this message");
      await dialog(page).getByRole("button", { name: /^Send/ }).click();
      await expect(dialog(page).getByRole("alert")).toContainText(
        "Couldn’t send",
      );
      await expect(input).toHaveValue("Keep this message");

      // Load failure offers Retry.
      await openPanel(page, `/?${FLAG_ON}&threadfail=load${q}`);
      await expect(dialog(page).getByRole("alert")).toContainText(
        "Couldn’t load your conversation. Nothing is lost.",
      );
      await expect(
        dialog(page).getByRole("button", { name: "Retry" }),
      ).toBeVisible();
    });

    test("closed panel pill shows spinner when busy and unread dot that clears on open", async ({
      page,
    }) => {
      await page.goto(`/?${FLAG_ON}&thread=closedbusy${q}`);
      await expect(
        page.getByRole("button", { name: "Open Assistant, working" }),
      ).toBeVisible();
      await expect(pill(page).locator(".oa-lib-spin")).toBeVisible();

      await page.goto(`/?${FLAG_ON}&thread=closed${q}`);
      const unreadPill = page.getByRole("button", {
        name: "Open Assistant, new reply",
      });
      await expect(unreadPill).toBeVisible();
      await expect(unreadPill.locator(".oa-lib-dot")).toBeVisible();
      await unreadPill.click();
      await expect(dialog(page)).toBeVisible();
      await dialog(page).getByRole("button", { name: "Close" }).click();
      await expect(
        page.getByRole("button", { name: "Open Assistant", exact: true }),
      ).toBeVisible();
    });

    test("Settings Erase row confirms, handles failure, and erases history", async ({
      page,
    }) => {
      // Failure path shows alert inside dialog and switches CTA to Try again.
      await page.goto(
        `/settings/agents?${FLAG_ON}&thread=resumed&threadfail=erase${q}`,
      );
      await page.getByRole("button", { name: "Erase history…" }).click();
      const failDialog = page.getByRole("alertdialog");
      await expect(
        failDialog.getByText("Erase your @Assistant history?"),
      ).toBeVisible();
      await failDialog.getByRole("button", { name: "Erase history" }).click();
      await expect(
        failDialog.getByText("Couldn’t erase. Nothing was removed."),
      ).toBeVisible();
      await expect(
        failDialog.getByRole("button", { name: "Try again" }),
      ).toBeVisible();

      // Success path erases, shows toast, and disables Erase button.
      await page.goto(`/settings/agents?${FLAG_ON}&thread=resumed${q}`);
      const eraseBtn = page.getByRole("button", { name: "Erase history…" });
      await expect(eraseBtn).toBeEnabled();
      await eraseBtn.click();
      await page
        .getByRole("alertdialog")
        .getByRole("button", { name: "Erase history" })
        .click();
      await expect(page.getByText("History erased")).toBeVisible();
      await expect(page.getByText("Nothing to erase.")).toBeVisible();
      await expect(eraseBtn).toBeDisabled();
    });
  });
}

for (const [label, viewport] of [
  ["desktop-1280", { width: 1280, height: 800 }],
  ["mobile-390", { width: 390, height: 844 }],
] as const) {
  for (const scheme of ["light", "dark"] as const) {
    test(`layout fits ${label} in ${scheme} mode without overflow`, async ({
      page,
    }) => {
      await page.setViewportSize(viewport);
      await page.emulateMedia({ colorScheme: scheme });
      await openPanel(page, `/?${FLAG_ON}&hosted=solo&thread=draft`);
      const box = await dialog(page).boundingBox();
      expect(box?.x ?? -1).toBeGreaterThanOrEqual(0);
      expect((box?.x ?? 0) + (box?.width ?? 9999)).toBeLessThanOrEqual(
        viewport.width,
      );
      if (viewport.width === 390) {
        await expect(dialog(page).getByLabel("Message @Assistant")).toHaveCSS(
          "font-size",
          "16px",
        );
      }

      // Settings Erase row also fits cleanly without horizontal overflow.
      await page.goto(`/settings/agents?${FLAG_ON}&hosted=solo&thread=resumed`);
      const eraseBtn = page.getByRole("button", { name: "Erase history…" });
      await expect(eraseBtn).toBeVisible();
      const btnBox = await eraseBtn.boundingBox();
      expect((btnBox?.x ?? 0) + (btnBox?.width ?? 9999)).toBeLessThanOrEqual(
        viewport.width,
      );
    });
  }
}
