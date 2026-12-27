// #6043: Real-server verification (both self-hosted and HOSTED=1) for
// outbound @mention routing from the Library composer, Comments-interface
// WhoIsNotified + MentionMirror reuse, truthful delivery feedback, non-silent
// unknown-agent notice preserving the user's draft, and inbound peer reply
// appearing in the same persistent Library thread.
// Run with OA_E2E_FLAG_OVERRIDES=agents.hosted_ai=true,ai.library_thread=true
// and OA_E2E_FEATURES=bus (for hosted).
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import {
  HOSTED_AI_FLAG,
  LIBRARY_THREAD_FLAG,
  type LibraryThread,
  R,
} from "@oa/shared";
import { expect, signInAsPerson, test } from "./fixtures";

const VIEWPORTS = [
  { label: "desktop-1280", width: 1280, height: 800 },
  { label: "mobile-390", width: 390, height: 844 },
] as const;

const emptyThread = (): LibraryThread => ({
  status: "idle",
  entries: [],
  hasEarlier: false,
  summarized: false,
  draft: null,
  steps: [],
  pending: [],
  unread: false,
  empty: true,
});

test("Library composer outbound @mention routing, WhoIsNotified, MentionMirror, unknown-agent notice, delivery state, and inbound reply across desktop & 390px, light & dark", async ({
  page,
  member,
}) => {
  const overrides = (process.env.OA_E2E_FLAG_OVERRIDES ?? "").split(",");
  test.skip(
    !overrides.includes(`${HOSTED_AI_FLAG}=true`) ||
      !overrides.includes(`${LIBRARY_THREAD_FLAG}=true`),
    "Requires agents.hosted_ai=true,ai.library_thread=true on the local fixture",
  );

  await signInAsPerson(page, member.email);
  const me = await (await page.request.get(R.me)).json();
  const isHosted = process.env.OA_E2E_HOSTED === "1";
  expect(!!me.instance.hosted).toBe(isHosted);
  expect(me.flags[HOSTED_AI_FLAG]).toBe(true);
  expect(me.flags[LIBRARY_THREAD_FLAG]).toBe(true);

  const install = isHosted ? "hosted" : "self-hosted";
  const shotsDir = process.env.OA_SHOTS_6043_DIR;
  if (shotsDir) mkdirSync(shotsDir, { recursive: true });

  const now = new Date().toISOString();
  const mockRoles = [
    {
      id: "roleProd60430001",
      namespace: "project",
      name: "Product",
      agentId: "agentProd6043001",
      holderName: "Product",
      holderLinked: true,
      vacant: false,
      lastHolderName: null,
      freedAt: null,
      setAt: now,
    },
    {
      id: "roleMgr604300002",
      namespace: "project",
      name: "Manager",
      agentId: "agentMgr60430002",
      holderName: "Manager",
      holderLinked: true,
      vacant: false,
      lastHolderName: null,
      freedAt: null,
      setAt: now,
    },
  ];
  const mockAgents = [
    {
      id: "agentProd6043001",
      namespace: "project",
      name: "Product",
      kind: "opencode",
      machineId: "mach604300000001",
      machineLabel: "MacBook",
      global: false,
      state: "live",
      running: true,
      linked: true,
      animal: { id: "fox", color: 2 },
      role: "Product",
      roleId: "roleProd60430001",
      since: null,
      startedAt: now,
      updatedAt: now,
    },
    {
      id: "agentMgr60430002",
      namespace: "project",
      name: "Manager",
      kind: "opencode",
      machineId: "mach604300000002",
      machineLabel: "Workstation",
      global: false,
      state: "queued",
      running: true,
      linked: true,
      animal: { id: "owl", color: 5 },
      role: "Manager",
      roleId: "roleMgr604300002",
      since: now,
      startedAt: now,
      updatedAt: now,
    },
  ];

  let currentThread: LibraryThread = emptyThread();
  let lastMentionPayload: Record<string, unknown> | null = null;
  let productState: "pending" | "delivered" | "replied" = "pending";

  const makeProductThread = (
    prompt: string,
    state: "pending" | "delivered" | "replied",
  ): LibraryThread => {
    const ts = new Date().toISOString();
    return {
      status: "idle",
      entries: [
        {
          id: "realEntry6043001",
          seq: 1,
          role: "user",
          body: prompt,
          status: "sent",
          sentTo: [
            {
              name: "Product",
              state: state === "pending" ? "pending" : "delivered",
            },
          ],
          createdAt: ts,
        },
        ...(state === "replied"
          ? [
              {
                id: "realReply6043002",
                seq: 2,
                role: "agent" as const,
                agent: "Product",
                replyTo: 1,
                body: "Launch notes are final.",
                saveable: true,
                createdAt: ts,
              },
            ]
          : []),
      ],
      hasEarlier: false,
      summarized: false,
      draft: null,
      steps: [],
      pending: state === "replied" ? [] : [{ agent: "Product", sentAt: ts }],
      unread: false,
      empty: false,
    };
  };

  await page.route(`**${R.aiLibrary}`, (route) =>
    route.fulfill({ json: { available: true, docs: true, slides: true } }),
  );
  await page.route(`**${R.busRoles}`, (route) =>
    route.fulfill({
      json: { roles: mockRoles, proposals: [], live: true },
    }),
  );
  await page.route(`**${R.busAgents}`, (route) =>
    route.fulfill({
      json: { agents: mockAgents, live: true, droppedNotices: 0 },
    }),
  );
  await page.route(`**${R.assistantThread}`, (route) => {
    if (route.request().method() === "GET") {
      return route.fulfill({ json: currentThread });
    }
    return route.continue();
  });
  await page.route(`**${R.assistantThreadMessages}`, async (route) => {
    const body = route.request().postDataJSON() as Record<string, unknown>;
    const prompt = String(body.prompt ?? "");
    if (prompt.startsWith("@Prodct")) {
      // Forward to the REAL Worker to prove real server-side 409 validation.
      return route.continue();
    }
    lastMentionPayload = body;
    productState = "pending";
    currentThread = makeProductThread(prompt, productState);
    return route.fulfill({
      status: 202,
      json: { id: "realEntry6043001", status: "sent" },
    });
  });

  for (const vp of VIEWPORTS) {
    for (const scheme of ["light", "dark"] as const) {
      currentThread = emptyThread();
      lastMentionPayload = null;
      await page.setViewportSize({ width: vp.width, height: vp.height });
      await page.emulateMedia({ colorScheme: scheme });
      await page.goto("/");

      const openPill = page
        .getByRole("button", { name: /^Open Assistant/ })
        .first();
      await expect(openPill).toBeVisible();
      await openPill.click();

      const panel = page.getByRole("dialog");
      await expect(panel).toBeVisible();
      const input = panel.getByLabel("Message @Assistant");
      const notifyTrigger = panel.locator("[data-notify-trigger]");
      await expect(notifyTrigger).toBeVisible();

      // Verify resting WhoIsNotified + mobile >= 44x44px hit box via ::after.
      if (vp.width === 390) {
        const hit = await notifyTrigger.evaluate((el) => {
          const rect = el.getBoundingClientRect();
          const after = getComputedStyle(el, "::after");
          const top = Number.parseFloat(after.top) || 0;
          const bottom = Number.parseFloat(after.bottom) || 0;
          const left = Number.parseFloat(after.left) || 0;
          const right = Number.parseFloat(after.right) || 0;
          return {
            visibleHeight: Math.round(rect.height),
            // ::after anchors to the padding box (clientHeight x clientWidth).
            hitHeight: Math.round(el.clientHeight - top - bottom),
            hitWidth: Math.round(el.clientWidth - left - right),
          };
        });
        expect(hit.visibleHeight).toBeLessThan(36);
        expect(hit.hitHeight).toBeGreaterThanOrEqual(44);
        expect(hit.hitWidth).toBeGreaterThanOrEqual(44);
      }

      if (shotsDir) {
        await page.screenshot({
          path: join(shotsDir, `${install}-${vp.label}-${scheme}-resting.png`),
          animations: "disabled",
        });
      }

      // 1. Unknown agent (@Prodct) shows dashed pill + REAL server 409 notice preserving draft.
      await input.fill("@Prodct check the launch notes");
      await expect(
        panel.locator("[data-oa-mirror] [data-oa-pill='unmatched']"),
      ).toHaveText("@Prodct");
      const [badRes] = await Promise.all([
        page.waitForResponse(
          (r) =>
            r.url().includes(R.assistantThreadMessages) &&
            r.request().method() === "POST",
        ),
        panel.getByRole("button", { name: /^Send/ }).click(),
      ]);
      expect(badRes.status()).toBe(409);
      const alert = panel.getByRole("alert");
      await expect(alert).toBeVisible();
      await expect(alert).toContainText(
        /No agent or role named @Prodct was found|Agent messaging isn't available/,
      );
      await expect(input).toHaveValue("@Prodct check the launch notes");
      if (shotsDir) {
        await page.screenshot({
          path: join(shotsDir, `${install}-${vp.label}-${scheme}-unknown.png`),
          animations: "disabled",
        });
      }

      // 2. Away role (@Manager) shows solid pill + muted dot + "away…" in WhoIsNotified menu.
      await input.fill("@Manager check staging");
      await expect(
        panel.locator("[data-oa-mirror] [data-oa-pill='']"),
      ).toHaveText("@Manager");
      await notifyTrigger.click();
      const awayMenu = page.locator("[data-notify-menu]");
      await expect(awayMenu).toBeVisible();
      await expect(awayMenu.getByText("Manager")).toBeVisible();
      await expect(awayMenu.getByText("away…")).toBeVisible();
      await expect(awayMenu.locator("[data-presence='off']")).toBeVisible();
      if (shotsDir) {
        await page.screenshot({
          path: join(shotsDir, `${install}-${vp.label}-${scheme}-away.png`),
          animations: "disabled",
        });
      }
      await page.keyboard.press("Escape");
      await expect(awayMenu).toBeHidden();
      await expect(panel).toBeVisible();

      // 3. Matched live role (@Product) shows solid pill + live dot + "role" in WhoIsNotified.
      await input.fill("@Product are the launch notes final?");
      await expect(
        panel.locator("[data-oa-mirror] [data-oa-pill='']"),
      ).toHaveText("@Product");
      await notifyTrigger.click();
      const liveMenu = page.locator("[data-notify-menu]");
      await expect(liveMenu).toBeVisible();
      await expect(liveMenu.getByText("Product")).toBeVisible();
      await expect(liveMenu.getByText("role")).toBeVisible();
      await expect(liveMenu.locator("[data-presence='on']")).toBeVisible();
      if (shotsDir) {
        await page.screenshot({
          path: join(shotsDir, `${install}-${vp.label}-${scheme}-matched.png`),
          animations: "disabled",
        });
      }
      await page.keyboard.press("Escape");
      await expect(liveMenu).toBeHidden();

      // Send @Product directly with exact checked target list; never falsely "away".
      await panel.getByRole("button", { name: /^Send/ }).click();
      await expect(
        panel.getByText("@Product are the launch notes final?"),
      ).toBeVisible();
      expect(lastMentionPayload).toEqual(
        expect.objectContaining({
          prompt: "@Product are the launch notes final?",
          targets: [{ name: "Product", namespace: "project" }],
        }),
      );
      expect(lastMentionPayload).not.toHaveProperty("to");
      await expect(
        panel.getByText("Product is away. They get it when they are back."),
      ).toHaveCount(0);

      // 4. Reconcile to delivered -> "Delivered to Product" receipt shown.
      productState = "delivered";
      currentThread = makeProductThread(
        "@Product are the launch notes final?",
        productState,
      );
      await page.reload();
      await page
        .getByRole("button", { name: /^Open Assistant/ })
        .first()
        .click();
      await expect(panel.getByText("Delivered to Product")).toBeVisible();

      // 5. Inbound reply from Product lands back in the same persistent Library thread.
      productState = "replied";
      currentThread = makeProductThread(
        "@Product are the launch notes final?",
        productState,
      );
      await page.reload();
      await page
        .getByRole("button", { name: /^Open Assistant/ })
        .first()
        .click();
      await expect(panel.getByText("Product replied")).toBeVisible();
      await expect(panel.getByText("Launch notes are final.")).toBeVisible();
      await expect(
        panel.getByRole("button", { name: "Reply to Product" }),
      ).toBeVisible();
      if (shotsDir) {
        await page.screenshot({
          path: join(shotsDir, `${install}-${vp.label}-${scheme}-replied.png`),
          animations: "disabled",
        });
      }
    }
  }
});
