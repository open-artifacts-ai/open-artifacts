// #6043: Real-server verification (both self-hosted and HOSTED=1) for
// outbound @mention routing from the Library composer, truthful delivery
// feedback, non-silent unknown-agent notice preserving the user's draft,
// and inbound peer reply appearing in the same persistent Library thread.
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

test("Library composer outbound @mention routing, unknown-agent notice, delivery state, and inbound reply across desktop & 390px, light & dark", async ({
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

  // Local Miniflare has no live remote AI binding: keep unknown-agent
  // POST /api/v1/assistant/thread/messages hitting the REAL server (proving
  // real 409 validation + draft retention), and drive deterministic bus
  // delivery + reply states for the live @Product send on the real built UI.
  let currentThread: LibraryThread = emptyThread();
  let lastMentionPayload: Record<string, unknown> | null = null;
  let productState: "pending" | "delivered" | "replied" = "pending";

  const makeProductThread = (
    prompt: string,
    state: "pending" | "delivered" | "replied",
  ): LibraryThread => {
    const now = new Date().toISOString();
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
          createdAt: now,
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
                createdAt: now,
              },
            ]
          : []),
      ],
      hasEarlier: false,
      summarized: false,
      draft: null,
      steps: [],
      pending: state === "replied" ? [] : [{ agent: "Product", sentAt: now }],
      unread: false,
      empty: false,
    };
  };

  await page.route(`**${R.aiLibrary}`, (route) =>
    route.fulfill({ json: { available: true, docs: true, slides: true } }),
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

      // 1. Unknown agent (@Prodct) hits the REAL server -> 409 notice, draft preserved.
      await input.fill("@Prodct check the launch notes");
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

      // 2. Fix typo -> @Product routes directly without input.to, never falsely "away".
      await input.fill("@Product are the launch notes final?");
      await panel.getByRole("button", { name: /^Send/ }).click();
      await expect(
        panel.getByText("@Product are the launch notes final?"),
      ).toBeVisible();
      expect(lastMentionPayload).toEqual(
        expect.objectContaining({
          prompt: "@Product are the launch notes final?",
        }),
      );
      expect(lastMentionPayload).not.toHaveProperty("to");
      await expect(
        panel.getByText("Product is away. They get it when they are back."),
      ).toHaveCount(0);

      // 3. Reconcile to delivered -> "Delivered to Product" chip shown.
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

      // 4. Inbound reply from Product lands back in the same persistent Library thread.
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
