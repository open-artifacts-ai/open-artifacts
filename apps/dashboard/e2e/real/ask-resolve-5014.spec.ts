import { type CommentList, R } from "@oa/shared";
import type { Page } from "@playwright/test";
import { freshSignInUrl } from "./bus-confirm";
import { expect, type Member, publishViaApi, test } from "./fixtures";
import { openFilteredInbox, trayFlag } from "./inbox-tray";
import { mcpWithToken } from "./mcp-client";

test.afterEach(async ({ page }) => {
  // Both writes refresh /me, including after the thread disappears.
  await page.unrouteAll({ behavior: "wait" });
});

const surfaces = ["Comments", "inline", "Inbox"] as const;

async function holdWrite(page: Page, path: string, refusal?: number) {
  let release!: () => void;
  const held = new Promise<void>((done) => {
    release = done;
  });
  await page.route(
    `**${path}`,
    async (route) => {
      await held;
      if (refusal) await route.fulfill({ status: refusal });
      else await route.continue();
    },
    { times: 1 },
  );
  return release;
}

async function openAsk(
  page: Page,
  member: Member,
  surface: (typeof surfaces)[number],
  { undo, phone = false }: { undo: boolean; phone?: boolean },
) {
  const me = await (await page.request.get(R.me)).json();
  expect(me.instance.hosted).toBe(process.env.OA_E2E_HOSTED === "1");
  const { id } = await publishViaApi(member.pat, {
    format: "html",
    title: "Launch brief",
    content: '<h1>Launch brief</h1><div data-oa-ask="launch"></div>',
    comments: true,
  });
  const agent = await mcpWithToken(member.pat, "Planner");
  const ask = await agent
    .call("add_comment", {
      id,
      body: "Please confirm the launch date.",
      ask: {
        question: "When should we publish?",
        options: [
          { id: "thu", label: "Thursday" },
          { id: "fri", label: "Friday" },
        ],
        to: [{ key: "me" }],
        ...(surface === "inline" && { slot: "launch" }),
      },
    })
    .finally(() => agent.close());
  expect(ask.ok, ask.text).toBe(true);
  const { threadId, commentId } = ask.data as {
    threadId: string;
    commentId: string;
  };

  await trayFlag(page, true, undo);
  const start = Date.now();
  if (undo) await page.clock.install({ time: new Date(start) });
  const inlinePhone = phone && surface === "inline";
  if (surface === "Inbox") {
    await openFilteredInbox(page, member.email);
    await page
      .locator(`[data-inbox-search-row="ask:${commentId}"] .oa-ib-row-link`)
      .click();
    if (phone)
      await expect(page).toHaveURL((url) => url.pathname === `/a/${id}`);
    else await expect(page.locator("[data-inbox-tray]")).toBeVisible();
  } else {
    await page.goto(
      freshSignInUrl(
        member.email,
        inlinePhone ? `/a/${id}?panel=closed` : `/a/${id}?thread=${threadId}`,
      ),
    );
  }
  const thread = page.locator(`[data-thread="${threadId}"]`);
  const resolve = thread.getByRole("button", {
    name: "Resolve",
    exact: true,
  });
  const choice =
    surface === "inline"
      ? page.locator('[data-ask-slot-option="fri"]')
      : thread.locator('[data-option="fri"]');
  if (!inlinePhone) await expect(resolve).toBeVisible();
  await expect(choice).toBeVisible();
  if (undo) await page.clock.pauseAt(new Date(start + 60_000));

  const answerPath = R.commentAnswer(id, threadId, commentId);
  const threadPath = R.commentThread(id, threadId);
  const writes: string[] = [];
  page.on("request", (r) => {
    if ([answerPath, threadPath].includes(new URL(r.url()).pathname))
      writes.push(r.method());
  });
  page.on("response", (r) => {
    const path = new URL(r.url()).pathname;
    if (path === answerPath) writes.push(`answer ${r.status()}`);
    if (path === threadPath) writes.push(`resolve ${r.status()}`);
  });

  async function checkSaved(
    status: "open" | "resolved",
    option: "fri" | null = "fri",
  ) {
    const response = await page.request.get(`${R.comments(id)}?status=all`);
    expect(response.ok()).toBe(true);
    const data = (await response.json()) as CommentList;
    const saved = data.threads.find((t) => t.id === threadId);
    expect(saved?.status).toBe(status);
    const ask = saved?.comments.find((c) => c.id === commentId)?.ask;
    expect(ask).toBeDefined();
    if (option === null) expect(ask?.answer).toBeUndefined();
    else expect(ask?.answer).toMatchObject({ optionId: option, typed: true });
  }
  return {
    thread,
    choice,
    resolve,
    answerPath,
    threadPath,
    writes,
    checkSaved,
  };
}

for (const surface of surfaces) {
  for (const undo of [true, false]) {
    test(`#5014 #5015 ${surface} saves the pick before resolving its thread (Undo ${undo ? "on" : "off"})`, async ({
      page,
      member,
    }) => {
      const { thread, choice, resolve, answerPath, writes, checkSaved } =
        await openAsk(page, member, surface, { undo });
      // Resolve must flush a frozen countdown or wait for a POST already
      // in flight. Either way, keep the real POST on hold until we check.
      const release = await holdWrite(page, answerPath);
      try {
        await choice.click();
        const cancel = page.getByRole("button", { name: "Undo send" });
        if (undo) {
          await expect(cancel).toBeVisible();
          expect(writes).toEqual([]);
        } else {
          await expect.poll(() => writes).toEqual(["POST"]);
          await expect(cancel).toHaveCount(0);
        }
        await resolve.click();
        await expect.poll(() => writes.length).toBeGreaterThan(0);
        expect(writes).toEqual(["POST"]);
        if (undo) await page.clock.resume();
        await expect(resolve).toBeDisabled();
        expect(writes).toEqual(["POST"]);
      } finally {
        release();
      }
      await expect
        .poll(() => writes)
        .toEqual(["POST", "answer 200", "PATCH", "resolve 200"]);
      await expect(thread).toBeHidden();
      await checkSaved("resolved");
      if (surface === "Inbox")
        await expect(page.locator("[data-inbox-tray]")).toBeVisible();
    });
  }

  test(`#5014 ${surface} shows the Resolve error and retry in the phone sheet`, async ({
    page,
    member,
  }) => {
    const viewport = { width: 390, height: 844 };
    await page.setViewportSize(viewport);
    await page.emulateMedia({ reducedMotion: "reduce" });
    const { thread, choice, resolve, threadPath, writes, checkSaved } =
      await openAsk(page, member, surface, { undo: true, phone: true });
    // Let the optimistic edit unmount the card before refusing its PATCH.
    const refuse = await holdWrite(page, threadPath, 500);
    try {
      await choice.click();
      await expect(
        page.getByRole("button", { name: "Undo send" }),
      ).toBeVisible();
      if (surface === "inline")
        await page.locator("[data-ask-slot-open]").click();
      await expect(page.locator('[data-sheet-height="half"]')).toBeVisible();
      await resolve.click();
      await page.clock.resume();
      await expect.poll(() => writes).toEqual(["POST", "answer 200", "PATCH"]);
      await expect(thread).toBeHidden();
    } finally {
      refuse();
    }
    const alert = thread.getByRole("alert");
    await expect(alert).toContainText(
      "Couldn't update this thread. Try again.",
    );
    // Measure the rollback before a retry click can scroll the sheet.
    await expect(alert).toBeInViewport({ ratio: 1 });
    const box = await alert.boundingBox();
    if (!box) throw new Error("Missing Resolve error bounds");
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(viewport.width);
    expect(box.y).toBeGreaterThanOrEqual(0);
    expect(box.y + box.height).toBeLessThanOrEqual(viewport.height);
    await expect(resolve).toBeInViewport({ ratio: 1 });
    await checkSaved("open");
    await resolve.click();
    await expect
      .poll(() => writes)
      .toEqual([
        "POST",
        "answer 200",
        "PATCH",
        "resolve 500",
        "PATCH",
        "resolve 200",
      ]);
    await checkSaved("resolved");
  });
}

test("#5015 a refused immediate pick stops Resolve and shows the full error on the phone", async ({
  page,
  member,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const { thread, choice, resolve, answerPath, writes, checkSaved } =
    await openAsk(page, member, "Comments", { undo: false, phone: true });
  const refuse = await holdWrite(page, answerPath, 409);
  try {
    await choice.click();
    await expect.poll(() => writes).toEqual(["POST"]);
    await resolve.click();
    await expect(resolve).toBeDisabled();
  } finally {
    refuse();
  }
  const alert = thread.getByRole("alert");
  await expect(alert).toContainText("The agent already closed this ask");
  await expect(resolve).toBeEnabled();
  await expect(alert).toBeInViewport({ ratio: 1 });
  await expect(choice).toBeEnabled();
  await checkSaved("open", null);
  expect(writes).toEqual(["POST", "answer 409"]);
  await choice.click();
  await resolve.click();
  await expect
    .poll(() => writes)
    .toEqual([
      "POST",
      "answer 409",
      "POST",
      "answer 200",
      "PATCH",
      "resolve 200",
    ]);
  await checkSaved("resolved");
});
