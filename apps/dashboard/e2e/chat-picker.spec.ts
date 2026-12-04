// #3829: the page chat's agent picker lists each live agent once and leaves out
// sessions that are gone (an exited session, a queued one, an auto-name role).
// The picker has no mock; shots only when CHAT_PICKER_SHOTS_DIR is set (the
// list is opened with a `size` so a screenshot can show the options).
import { mkdirSync } from "node:fs";
import { expect, test } from "@playwright/test";

const OUT = process.env.CHAT_PICKER_SHOTS_DIR;

for (const theme of ["light", "dark"] as const)
  for (const width of [1280, 390])
    test(`picker at ${width}px ${theme}: live agents once, gone ones absent`, async ({
      page,
    }) => {
      await page.emulateMedia({ colorScheme: theme });
      await page.setViewportSize({ width, height: 844 });
      await page.clock.install({ time: new Date("2026-12-03T12:00:00Z") });
      await page.goto("/a/Cd5fGhJkLm6nPqRs?mock=bus&chatPicker");
      await page
        .getByRole("button", { name: /^Comments/ })
        .first()
        .click();
      await page.getByRole("tab", { name: "Chat", exact: true }).click();
      await page.getByRole("button", { name: "Pick an agent" }).click();
      const select = page.getByLabel("Who answers this page?");
      await expect(
        select.getByRole("option", { name: /^manager/ }),
      ).toHaveCount(1);
      const labels = await select
        .locator("option")
        .evaluateAll((os) => os.map((o) => o.textContent ?? ""));
      const names = labels.map((l) => l.replace(/ \(.*\)$/, ""));
      // Live and linked agents, once each; the role that is held.
      expect(names.filter((n) => n === "M2PW Chat 3810")).toHaveLength(1);
      expect(names.filter((n) => n === "manager")).toHaveLength(1);
      // Gone: exited session and its role, queued agent, vacant role.
      for (const gone of ["M2PW Old 3810", "oa-product", "reviewer"])
        expect(names).not.toContain(gone);
      // Roles are listed once, not once per live session.
      await expect(
        select.locator('optgroup[label="Roles"] option'),
      ).toHaveCount(1);
      if (OUT) {
        mkdirSync(OUT, { recursive: true });
        await select.evaluate((el: HTMLSelectElement) => {
          el.size = el.options.length + el.querySelectorAll("optgroup").length;
        });
        await page
          .locator("#oa-panel-chat")
          .screenshot({ path: `${OUT}/picker-${theme}-${width}.png` });
      }
    });
