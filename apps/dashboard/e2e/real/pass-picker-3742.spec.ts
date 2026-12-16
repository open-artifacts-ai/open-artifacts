import { R } from "@oa/shared";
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

test("#3742 passes to the right editor when names are missing or equal", async ({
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
  const sender = `samwu${suffix}`;
  const recipient = `samlee${suffix}`;
  const otherSam = `samchen${suffix}`;
  const unnamed = `jules${suffix}`;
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
  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 900 });
    await page.goto(width === 1280 ? freshSignInUrl(member.email, link) : link);
    await page.getByRole("button", { name: "Not mine to decide" }).click();
    const row = (name: string) =>
      box.getByRole("button", { name, exact: true });
    await expect(row(`@${unnamed}`)).toBeVisible();
    await expect(row(`@${otherSam}`)).toBeVisible();
    await expect(row("Member 1")).toBeVisible();
    await expect(row("Member 2")).toBeVisible();
    await expect(row("Priya")).toBeVisible();
    const sam = row(`@${recipient}`);
    await expect(sam.locator(".pass-face")).toHaveText("S");
    await sam.click();
    await expect(sam).toHaveAttribute("aria-pressed", "true");
    await box.getByLabel("Why (optional)").fill("Sam owns pricing.");
    await box.getByLabel("Why (optional)").blur();
    const confirm = row(`Pass to @${recipient}`);
    await expect(confirm).toBeEnabled();
    if (shots) {
      await page.mouse.move(0, 0);
      for (const theme of ["light", "dark"] as const) {
        await page.emulateMedia({ colorScheme: theme });
        await box.screenshot({ path: `${shots}/${width}-${theme}-picker.png` });
      }
    }
    if (width === 1280) await row("Cancel").click();
    else await confirm.click();
  }
  await expect(who).toContainText(`@${recipient} decides`);
  await expect(who).toContainText(`@${sender} can weigh in`);
  await expect(history).toContainText(
    `@${sender} passed this to @${recipient}`,
  );
  await expect(history.locator(".pass-face")).toHaveText("S");
  for (const width of [390, 1280]) {
    await page.mouse.move(0, 0);
    if (width === 1280) {
      await page.setViewportSize({ width, height: 900 });
      await page.goto(link);
    }
    await expect(who).toContainText(`@${recipient} decides`);
    if (shots) {
      for (const theme of ["light", "dark"] as const) {
        await page.emulateMedia({ colorScheme: theme });
        await who.screenshot({ path: `${shots}/${width}-${theme}-who.png` });
        await history.screenshot({
          path: `${shots}/${width}-${theme}-history.png`,
        });
      }
    }
    // The flat inspector has no Decisions tab. Both shells show the
    // decider line and hand-off history above.
    if (me.flags["viewer.top_nav_v2"]) continue;
    await page
      .getByRole("tab", { name: /Decisions/ })
      .first()
      .click();
    const row = page.locator("[data-decision]");
    await expect(row).toContainText(`Passed to @${recipient} by @${sender}`);
    await expect(row.locator("[data-avatar]").first()).toHaveText("S");
    if (shots) {
      await page.mouse.move(0, 0);
      for (const theme of ["light", "dark"] as const) {
        await page.emulateMedia({ colorScheme: theme });
        await row.screenshot({
          path: `${shots}/${width}-${theme}-decisions.png`,
        });
      }
    }
  }
});
