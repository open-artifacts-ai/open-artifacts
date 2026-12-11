// #3833: page chat shipped extras not in the approved mocks (Q4sDbMHTGRbFn2LC,
// Z14syeBvxdvafFXc):
// 1. Agent replies to person messages never render a grey quote; only answered
//    page-code messages show a .re quote ("Page, for <owner>: ...") above the
//    agent's reply.
// 2. No floating "Comment" button sits over the page while Chat is open at
//    desktop width.
// 3. No extra empty line / vertical margin between sender name ("You") and text
//    inside the person's own message bubble.
import { mkdirSync } from "node:fs";
import { expect, test } from "@playwright/test";

const OUT = process.env.CHAT_SHOTS_DIR;
const ID = "Cd5fGhJkLm6nPqRs";

for (const scheme of ["light", "dark"] as const)
  for (const width of [1280, 390]) {
    test(`chat extras match mocks at ${width}px, ${scheme} (#3833)`, async ({
      page,
    }) => {
      await page.emulateMedia({ colorScheme: scheme });
      await page.setViewportSize({ width, height: 844 });
      await page.clock.install({ time: new Date("2026-12-03T12:00:00Z") });
      await page.addInitScript((id) => {
        const real = window.fetch.bind(window);
        window.fetch = async (input, init) => {
          const url =
            typeof input === "string"
              ? input
              : input instanceof URL
                ? input.href
                : input.url;
          const method = (
            init?.method ?? (input instanceof Request ? input.method : "GET")
          ).toUpperCase();
          const res = await real(input, init);
          if (method !== "GET" || !url.endsWith(`/artifacts/${id}/chat`))
            return res;
          const data = await res.json();
          const base = {
            inReplyTo: null,
            done: true,
            suggestedByPage: false,
          };
          const userMsgs = (
            data.messages as { id: string; author: { kind: string } }[]
          ).filter((m) => m.author.kind === "user");
          const lastUser = userMsgs.at(-1);
          data.agent = "Cycling Coach";
          data.answering = true;
          data.messages = [
            {
              ...base,
              id: "pg-ride",
              author: { kind: "page", id: null, name: "page" },
              text: "Ride logged: Tue · Threshold 2×20, TSS 92",
              data: {
                type: "ride_logged",
                day: "Tue",
                workout: "Threshold 2x20",
                tss: 92,
              },
              createdAt: "2026-12-03T12:00:00Z",
            },
            {
              ...base,
              id: "ag-ride",
              author: { kind: "agent", id: "a1", name: "Cycling Coach" },
              inReplyTo: "pg-ride",
              text: "Logged. You held 96% of threshold on the second interval, your best this block.",
              createdAt: "2026-12-03T12:00:01Z",
            },
            ...userMsgs,
            ...(lastUser
              ? [
                  {
                    ...base,
                    id: "ag-swap",
                    author: { kind: "agent", id: "a1", name: "Cycling Coach" },
                    inReplyTo: lastUser.id,
                    text: "Moved VO2 5×4 to Saturday. Thursday is now Endurance 1h. Pushed both to TrainingPeaks.",
                    createdAt: "2026-12-03T12:00:03Z",
                  },
                  {
                    ...base,
                    id: "pg-plan",
                    author: { kind: "page", id: null, name: "page" },
                    text: "Plan next week",
                    createdAt: "2026-12-03T12:00:04Z",
                  },
                  {
                    ...base,
                    id: "ag-plan",
                    author: { kind: "agent", id: "a1", name: "Cycling Coach" },
                    inReplyTo: "pg-plan",
                    text: "Next week is on the page: two hard days, a long Sunday ride, TSS 520 in all.",
                    createdAt: "2026-12-03T12:00:05Z",
                  },
                ]
              : []),
          ];
          return new Response(JSON.stringify(data), {
            status: res.status,
            headers: res.headers,
          });
        };
      }, ID);

      await page.goto(`/a/${ID}?mock=bus`);
      await page
        .getByRole("button", { name: /^Comments/ })
        .first()
        .click();
      await page.getByRole("tab", { name: "Chat", exact: true }).click();

      const input = page.getByRole("textbox", { name: "Message" });
      await input.fill("Thursday feels like too much. Can I swap it?");
      const send = page.getByRole("button", { name: "Send", exact: true });
      await expect(send).toBeEnabled();
      await send.click();

      const log = page.getByRole("log", { name: "Messages" });
      await expect(log).toBeVisible();

      // 1. Person message is not re-quoted above the agent's reply.
      const ownMsg = log.locator(".b.me", {
        hasText: "Thursday feels like too much.",
      });
      await expect(ownMsg).toBeVisible();
      const swapReply = log.locator(".b.ag", {
        hasText: "Moved VO2 5×4 to Saturday.",
      });
      await expect(swapReply).toBeVisible();
      await expect(
        log.getByText("Thursday feels like too much. Can I swap it?"),
      ).toHaveCount(1);
      await expect(swapReply.locator(".re, blockquote")).toHaveCount(0);

      // Page-code messages show once as .re quotes on their agent replies.
      await expect(log.locator("article")).toHaveCount(0);
      const rideReply = log.locator(".b.ag", {
        hasText: "Logged. You held 96% of threshold",
      });
      const rideQuote = rideReply.locator("details.re");
      await expect(rideQuote).toBeVisible();
      await expect(rideQuote.locator("summary")).toHaveText(
        /^Page, for .+: Ride logged: Tue · Threshold 2×20, TSS 92$/,
      );
      await expect(rideQuote).toHaveCSS("font-size", "11px");
      await expect(rideQuote).toHaveCSS("border-left-width", "2px");
      await expect(rideQuote).toHaveCSS("padding-left", "6px");

      const planReply = log.locator(".b.ag", {
        hasText: "Next week is on the page:",
      });
      const planQuote = planReply.locator("blockquote.re");
      await expect(planQuote).toBeVisible();
      await expect(planQuote).toHaveText(/^Page, for .+: Plan next week$/);

      // 2. No floating "Comment" button sits over the page while Chat is open.
      if (width === 1280) {
        await expect(
          page.locator(".oa-vmain").getByRole("button", { name: /^Comment$/ }),
        ).toHaveCount(0);
      }

      // 3. Zero extra blank line / vertical gap between "You" label and own message text.
      const gap = await ownMsg.evaluate((el) => {
        const label = el.querySelector("small");
        const body = el.querySelector(".whitespace-pre-wrap");
        if (!label || !body) return -1;
        const lr = label.getBoundingClientRect();
        const br = body.getBoundingClientRect();
        return Math.round((br.top - lr.bottom) * 100) / 100;
      });
      expect(gap).toBe(0);

      expect(
        await page.evaluate(() => document.documentElement.scrollWidth),
      ).toBeLessThanOrEqual(width);

      if (OUT) {
        mkdirSync(OUT, { recursive: true });
        await page.screenshot({
          path: `${OUT}/product-${width}-${scheme}.png`,
        });
      }
    });

    test(`unanswered page messages follow 5m / stopped rules at ${width}px, ${scheme} (#3833)`, async ({
      page,
    }) => {
      await page.emulateMedia({ colorScheme: scheme });
      await page.setViewportSize({ width, height: 844 });
      await page.clock.install({ time: new Date("2026-12-03T12:00:00Z") });
      await page.addInitScript((id) => {
        const real = window.fetch.bind(window);
        window.fetch = async (input, init) => {
          const url =
            typeof input === "string"
              ? input
              : input instanceof URL
                ? input.href
                : input.url;
          const method = (
            init?.method ?? (input instanceof Request ? input.method : "GET")
          ).toUpperCase();
          const res = await real(input, init);
          if (method !== "GET" || !url.endsWith(`/artifacts/${id}/chat`))
            return res;
          const data = await res.json();
          const stopped = new URLSearchParams(window.location.search).has(
            "e2eStopped",
          );
          const base = {
            inReplyTo: null,
            done: false,
            suggestedByPage: false,
          };
          data.agent = "Cycling Coach";
          data.answering = !stopped;
          data.messages = stopped
            ? [
                {
                  ...base,
                  id: "pg-stopped-fresh",
                  author: { kind: "page", id: null, name: "page" },
                  text: "Plan next week",
                  createdAt: "2026-12-03T11:59:30Z",
                },
              ]
            : [
                {
                  ...base,
                  id: "pg-stale",
                  author: { kind: "page", id: null, name: "page" },
                  text: "Synced Garmin",
                  createdAt: "2026-12-03T11:54:00Z", // 6m old (>= 5m)
                },
                {
                  ...base,
                  id: "pg-fresh",
                  author: { kind: "page", id: null, name: "page" },
                  text: "Ride logged: Wed · Endurance 2h",
                  createdAt: "2026-12-03T11:58:00Z", // 2m old (< 5m)
                },
              ];
          return new Response(JSON.stringify(data), {
            status: res.status,
            headers: res.headers,
          });
        };
      }, ID);

      // (a) Fresh (< 5m, answering) hidden; (b) stale (>= 5m, answering) shown with "(no answer yet)".
      await page.goto(`/a/${ID}?mock=bus`);
      await page
        .getByRole("button", { name: /^Comments/ })
        .first()
        .click();
      await page.getByRole("tab", { name: "Chat", exact: true }).click();
      const log = page.getByRole("log", { name: "Messages" });
      await expect(log).toBeVisible();

      const staleRow = log.locator("article.sys", { hasText: "Synced Garmin" });
      await expect(staleRow).toBeVisible();
      await expect(staleRow).toHaveText(
        /^Page, for .+: Synced Garmin \(no answer yet\)$/,
      );
      await expect(
        log.getByText("Ride logged: Wed · Endurance 2h"),
      ).toHaveCount(0);

      // Advancing clock by 3m brings pg-fresh to 5m old -> reveals with "(no answer yet)".
      await page.clock.fastForward("03:00");
      const freshRevealed = log.locator("article.sys", {
        hasText: "Ride logged: Wed · Endurance 2h",
      });
      await expect(freshRevealed).toBeVisible();
      await expect(freshRevealed).toHaveText(
        /^Page, for .+: Ride logged: Wed · Endurance 2h \(no answer yet\)$/,
      );
      expect(
        await page.evaluate(() => document.documentElement.scrollWidth),
      ).toBeLessThanOrEqual(width);

      // (c) Stopped agent (answering: false) shows fresh (< 5m) unanswered page message immediately.
      await page.clock.setFixedTime(new Date("2026-12-03T12:00:00Z"));
      await page.goto(`/a/${ID}?mock=bus&e2eStopped=1`);
      await page
        .getByRole("button", { name: /^Comments/ })
        .first()
        .click();
      await page.getByRole("tab", { name: "Chat", exact: true }).click();
      const stoppedLog = page.getByRole("log", { name: "Messages" });
      const stoppedRow = stoppedLog.locator("article.sys", {
        hasText: "Plan next week",
      });
      await expect(stoppedRow).toBeVisible();
      await expect(stoppedRow).toHaveText(
        /^Page, for .+: Plan next week \(no answer yet\)$/,
      );
      await expect(page.locator(".oa-chat .stop")).toBeVisible();
      expect(
        await page.evaluate(() => document.documentElement.scrollWidth),
      ).toBeLessThanOrEqual(width);
    });
  }
