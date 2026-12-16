import { R } from "@oa/shared";
import type { Locator } from "@playwright/test";
import { freshSignInUrl } from "./bus-confirm";
import {
  APP,
  expect,
  freshEmail,
  loginAs,
  publishViaApi,
  test,
} from "./fixtures";
import { mcpWithToken } from "./mcp-client";

async function fits(row: Locator) {
  await expect(row).toBeVisible();
  expect(await row.evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBe(
    true,
  );
}

for (const long of [false, true]) {
  const scenario = long
    ? "handles differing only at character 30"
    : "missing and equal names";
  test(`#3742 passes to the right editor with ${scenario}`, async ({
    page,
    browser,
    browserName,
    member,
  }, info) => {
    const headers = { "X-OA-Request": "1" };
    const hosted = process.env.OA_E2E_HOSTED === "1";
    const me = await (await page.request.get(R.me)).json();
    expect(me.instance.hosted).toBe(hosted);
    const { id } = await publishViaApi(member.pat, {
      title: "Pricing review",
      format: "html",
      content: "<h1>Pricing</h1>",
      comments: true,
    });
    // The two browser projects use the same local installation.
    const suffix = [
      browserName === "chromium" ? "" : "-wk",
      info.retry ? `-r${info.retry}` : "",
      info.repeatEachIndex ? `-n${info.repeatEachIndex}` : "",
    ].join("");
    const prefix = `w${suffix.replaceAll("-", "")}`.padEnd(29, "w");
    const sender = long ? `${prefix}a` : `samwu${suffix}`;
    const recipient = long ? `${prefix}b` : `samlee${suffix}`;
    const otherSam = long ? `${prefix}c` : `samchen${suffix}`;
    const unnamed = `jules${long ? "-long" : ""}${suffix}`;
    const initial = long ? "W" : "S";
    const profile = await page.request.patch(R.me, {
      headers,
      data: { displayName: "Sam", handle: sender },
    });
    expect(profile.ok(), await profile.text()).toBe(true);
    const peer = await browser.newPage({ baseURL: APP });
    const to = [{ key: "me" }];
    try {
      for (const [displayName, handle] of [
        ["Sam", recipient],
        ["Sam", otherSam],
        [undefined, unnamed],
        [undefined, undefined],
        [undefined, undefined],
        ["Priya", undefined],
      ] as const) {
        const email = freshEmail("pass");
        await loginAs(peer, email, "member", { named: false });
        if (displayName || handle) {
          const update = await peer.request.patch(R.me, {
            headers,
            data: { displayName, handle },
          });
          expect(update.ok(), await update.text()).toBe(true);
        }
        const share = await page.request.put(R.shares(id), {
          headers,
          data: { email, role: "editor" },
        });
        expect(share.ok(), await share.text()).toBe(true);
        to.push({ key: (await (await peer.request.get(R.me)).json()).user.id });
      }
    } finally {
      await peer.close();
    }
    const agent = await mcpWithToken(member.pat);
    let link: string;
    try {
      const ask = await agent.call("add_comment", {
        id,
        body: "Please review the new pricing table.",
        ask: {
          question: "Monthly or yearly shown first on the pricing table?",
          options: [
            { id: "yearly", label: "Yearly first" },
            { id: "monthly", label: "Monthly first" },
          ],
          to,
        },
      });
      expect(ask.ok, ask.text).toBe(true);
      link = `/a/${id}?thread=${ask.data?.threadId}`;
    } finally {
      await agent.close();
    }
    const box = page.getByRole("form", { name: "Who should decide?" });
    const who = page.locator(".pass-who");
    const history = page.locator(".pass-history");
    const shots = process.env.PASS_PICKER_SHOTS_DIR;
    const capture = async (width: number, parts: Record<string, Locator>) => {
      if (!shots) return;
      await page.mouse.move(0, 0);
      for (const theme of ["light", "dark"] as const) {
        await page.emulateMedia({ colorScheme: theme });
        for (const [part, el] of Object.entries(parts)) {
          const name = `${long ? "long-" : ""}${width}-${theme}-${part}`;
          await el.screenshot({ path: `${shots}/${name}.png` });
        }
      }
    };
    for (const width of [1280, 390]) {
      await page.setViewportSize({ width, height: 900 });
      await page.goto(
        width === 1280 ? freshSignInUrl(member.email, link) : link,
      );
      await page.getByRole("button", { name: "Not mine to decide" }).click();
      const row = (name: string) =>
        box.getByRole("button", { name, exact: true });
      await expect(row(`@${unnamed}`)).toBeVisible();
      await expect(row(`@${otherSam}`)).toBeVisible();
      await expect(row("Member 1")).toBeVisible();
      await expect(row("Member 2")).toBeVisible();
      await expect(row("Priya")).toBeVisible();
      const sam = row(`@${recipient}`);
      await expect(sam.locator(".pass-face")).toHaveText(initial);
      await fits(sam.locator(".block"));
      await sam.click();
      await expect(sam).toHaveAttribute("aria-pressed", "true");
      await box.getByLabel("Why (optional)").fill("Sam owns pricing.");
      await box.getByLabel("Why (optional)").blur();
      const confirm = row(`Pass to @${recipient}`);
      await expect(confirm).toBeEnabled();
      await fits(confirm);
      await capture(width, { picker: box });
      if (width === 1280) await row("Cancel").click();
      else await confirm.click();
    }
    for (const width of [390, 1280]) {
      if (width === 1280) {
        await page.setViewportSize({ width, height: 900 });
        await page.goto(link);
      }
      await expect(who).toContainText(`@${recipient} decides`);
      await expect(who).toContainText(`@${sender} can weigh in`);
      await expect(history).toContainText(
        `@${sender} passed this to @${recipient}`,
      );
      await expect(history.locator(".pass-face")).toHaveText(initial);
      await fits(who.getByTitle(`@${recipient}`));
      await fits(who.getByTitle(`@${sender}`));
      await fits(history);
      await fits(page.locator("[data-comment]").filter({ has: history }));
      await capture(width, { who, history });
      // The flat inspector has no Decisions tab. Both shells show the
      // decider line and hand-off history above.
      if (me.flags["viewer.top_nav_v2"]) continue;
      await page
        .getByRole("tab", { name: /Decisions/ })
        .first()
        .click();
      const row = page.locator("[data-decision]");
      await expect(row).toContainText(`Passed to @${recipient} by @${sender}`);
      await expect(row.locator("[data-avatar]").first()).toHaveText(initial);
      await fits(row);
      await capture(width, { decisions: row });
    }
  });
}
