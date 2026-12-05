// #3939: mentions redesign, profile card, picker, and who-is-notified dropdown.
// Shots are written only when MENTIONS_3939_SHOTS_DIR is set; assertions always run.
// 1280 and 390, light and dark.
import { mkdirSync } from "node:fs";
import { expect, test } from "@playwright/test";

const OUT = process.env.MENTIONS_3939_SHOTS_DIR;
const ID = "Cd5fGhJkLm6nPqRs";

test.use({ deviceScaleFactor: 2 });

const VIEWPORTS = [
  { name: "desktop", width: 1280, height: 900 },
  { name: "phone", width: 390, height: 844 },
] as const;

/** One thread whose first comment mentions you and several agents/people. */
const threads = () => [
  {
    id: "t3939",
    anchor: { kind: "note" },
    version: 1,
    status: "open",
    resolvedBy: null,
    resolvedAt: null,
    createdAt: "2026-12-05T14:12:00Z",
    comments: [
      {
        id: "c3939",
        body: "@leo @OA Design @pi-2 please look",
        author: { kind: "user", id: "u", name: "Leo Urbina", me: true },
        createdAt: "2026-12-05T14:12:00Z",
        editedAt: null,
        typed: false,
        can: { edit: false, delete: false },
        mentions: [
          {
            key: "agent:design",
            name: "OA Design",
            linked: true,
            product: "Claude Code",
            animal: { id: "fox", color: 1 },
            for: "Leo Urbina",
            delivery: "delivered",
          },
          {
            key: "agent:pi2",
            name: "pi-2",
            linked: true,
            product: "pi",
            animal: { id: "cat", color: 2 },
            delivery: "queued",
          },
        ],
        people: [
          {
            kind: "user",
            id: "usr_leo",
            name: "Leo Urbina",
            handle: "leo",
            mentionedAs: "leo",
            me: true,
          },
        ],
      },
    ],
  },
];

for (const theme of ["light", "dark"] as const)
  for (const vp of VIEWPORTS) {
    test(`mentions, card and picker (${theme}, ${vp.name})`, async ({
      page,
    }) => {
      await page.addInitScript(
        ([id]) => {
          const real = window.fetch.bind(window);
          window.fetch = async (input, init) => {
            const res = await real(input, init);
            const req = new Request(input, init);
            const path = new URL(req.url).pathname;
            if (
              req.method !== "GET" ||
              path !== `/api/v1/artifacts/${id}/comments`
            )
              return res;
            const body = await res.json();
            const base = body.threads[0]?.comments?.[0] ?? {};
            body.threads = [
              {
                id: "t3939",
                anchor: { kind: "note" },
                version: 1,
                status: "open",
                resolvedBy: null,
                resolvedAt: null,
                createdAt: "2026-12-05T14:12:00Z",
                comments: [
                  {
                    ...base,
                    id: "c3939",
                    body: "@leo @OA Design @pi-2 please look",
                    author: {
                      kind: "user",
                      id: "u",
                      name: "Leo Urbina",
                      me: true,
                    },
                    createdAt: "2026-12-05T14:12:00Z",
                    editedAt: null,
                    typed: false,
                    can: { edit: false, delete: false },
                    ask: undefined,
                    mentions: [
                      {
                        key: "agent:design",
                        name: "OA Design",
                        linked: true,
                        product: "Claude Code",
                        animal: { id: "fox", color: 1 },
                        for: "Leo Urbina",
                        delivery: "delivered",
                      },
                      {
                        key: "agent:pi2",
                        name: "pi-2",
                        linked: true,
                        product: "pi",
                        animal: { id: "cat", color: 2 },
                        delivery: "queued",
                      },
                    ],
                    people: [
                      {
                        kind: "user",
                        id: "usr_leo",
                        name: "Leo Urbina",
                        handle: "leo",
                        mentionedAs: "leo",
                        me: true,
                      },
                    ],
                  },
                ],
              },
            ];
            body.open = 1;
            return new Response(JSON.stringify(body), {
              status: 200,
              headers: { "content-type": "application/json" },
            });
          };
        },
        [ID] as const,
      );
      await page.emulateMedia({ colorScheme: theme });
      await page.setViewportSize({ width: vp.width, height: vp.height });
      await page.goto(`/a/${ID}?mock=agents`);
      await page.getByRole("button", { name: /^Comments/ }).click();
      const chip = page
        .locator("[data-mention-chip]")
        .filter({ hasText: "@leo" });
      await expect(chip).toBeVisible();
      await expect(chip).toHaveAttribute("data-me", "");
      // Profile card opens on hover.
      await page
        .locator("[data-mention-chip]")
        .filter({ hasText: "@pi-2" })
        .hover();
      await expect(page.locator("[data-person-card]")).toBeVisible();
      await expect(page.locator("[data-person-card]")).toContainText("pi-2");
      if (OUT) {
        mkdirSync(OUT, { recursive: true });
        await page
          .locator("[data-thread]")
          .first()
          .screenshot({
            path: `${OUT}/mentions-${theme}-${vp.name}.png`,
          });
      }
      // The picker: People then Agents, one line a row, key hint footer.
      const composer = page.getByRole("textbox", {
        name: "Comment on the whole page",
      });
      await composer.click();
      await composer.fill("@");
      const menu = page.locator('[role="listbox"]');
      await expect(menu).toBeVisible();
      await expect(menu.locator("[data-oa-picker-keys]")).toBeVisible();
      if (OUT) {
        await menu.screenshot({
          path: `${OUT}/picker-${theme}-${vp.name}.png`,
        });
      }
      // The who-is-notified dropdown.
      await composer.fill("hello");
      await page.locator("[data-notify-trigger]").click();
      const dd = page.getByRole("menu");
      await expect(dd).toBeVisible();
      await expect(dd.getByText("Notify when you post")).toBeVisible();
      await expect(
        dd.getByText("Type @ in your comment to add someone."),
      ).toBeVisible();
      if (OUT) {
        await dd.screenshot({
          path: `${OUT}/notify-${theme}-${vp.name}.png`,
        });
      }
    });
  }
