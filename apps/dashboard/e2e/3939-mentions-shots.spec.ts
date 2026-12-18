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

for (const theme of ["light", "dark"] as const)
  for (const vp of VIEWPORTS) {
    test(`mentions, card, picker and who-is-notified (${theme}, ${vp.name})`, async ({
      page,
    }) => {
      // Intercept the comments list by wrapping fetch, but compute the path
      // with `new URL` (never `new Request`, which rejects a relative URL and
      // shadows the mention-candidates and agents routes).
      await page.addInitScript(
        ([id]) => {
          const real = window.fetch.bind(window);
          window.fetch = async (input, init) => {
            const res = await real(input, init);
            const url = input instanceof Request ? input.url : String(input);
            const path = new URL(url, location.href).pathname;
            if (path !== `/api/v1/artifacts/${id}/comments`) return res;
            const method =
              input instanceof Request ? input.method : init?.method;
            if (method !== "GET") return res;
            return new Response(
              JSON.stringify({
                threads: [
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
                ],
                open: 1,
                truncated: false,
              }),
              { status: 200, headers: { "content-type": "application/json" } },
            );
          };
        },
        [ID] as const,
      );
      await page.emulateMedia({ colorScheme: theme });
      await page.setViewportSize({ width: vp.width, height: vp.height });
      await page.goto(`/a/${ID}?mock=agents`);
      await page.getByRole("button", { name: /^Comments/ }).click();
      const mobile = vp.width < 640;
      const surface = mobile
        ? page.locator("[data-sheet-height]")
        : page.getByRole("complementary", { name: "Comments" });
      await expect(surface).toBeVisible();
      await expect(
        page.locator("[data-mention-chip]").filter({ hasText: "@leo" }),
      ).toBeVisible();

      const composer = page.getByRole("textbox", {
        name: "Comment on the whole page",
      });

      // 0. #3942: the new-comment card bar stays on one line — the picture
      // button, who-is-notified trigger and Comment submit share one row.
      const actions = page.locator("[data-oa-actions]");
      const [pb, nb, cb] = await Promise.all([
        actions.locator("[data-attach-picture]").boundingBox(),
        actions.locator("[data-notify-trigger]").boundingBox(),
        actions.getByRole("button", { name: "Comment" }).boundingBox(),
      ]);
      if (!pb || !nb || !cb) throw Error("Missing composer action");
      expect(Math.abs(pb.y - cb.y)).toBeLessThan(12);
      expect(Math.abs(nb.y - cb.y)).toBeLessThan(12);

      // 1. The picker: People (initials) then Agents (animal tiles, one
      // unlinked dashed robot).
      await composer.click();
      await composer.fill("@");
      const menu = page.locator('[role="listbox"]');
      await expect(menu).toBeVisible();
      await expect(
        menu.getByRole("option").filter({ hasText: "Sam Rivera" }),
      ).toBeVisible();
      await expect(
        menu.locator('[data-avatar="agent"][data-linked="true"]').first(),
      ).toBeVisible();
      await expect(
        menu.locator('[data-avatar="agent"][data-linked="false"]'),
      ).toHaveCount(1);
      await expect(menu.locator("[data-animal] svg").first()).toHaveCSS(
        "width",
        "19px",
      );
      await expect(menu.locator('[data-linked="false"] svg')).toHaveCSS(
        "width",
        "15px",
      );
      if (OUT) {
        mkdirSync(OUT, { recursive: true });
        await menu.screenshot({
          path: `${OUT}/picker-${theme}-${vp.name}.png`,
        });
      }

      // 2. The composer tokens: linked agents resolve from the text, then one
      // person is picked for initials.
      await composer.fill("@Claude Code @OA Manager (Sam) @Codex");
      await composer.fill("@Claude Code @OA Manager (Sam) @Codex @sam");
      await expect(menu).toBeVisible();
      await menu
        .getByRole("option")
        .filter({ hasText: "Sam Rivera" })
        .first()
        .click();
      await expect(composer).toHaveValue(
        "@Claude Code @OA Manager (Sam) @Codex @Sam Rivera ",
      );
      await expect(page.locator("[data-oa-mirror] [data-oa-pill]")).toHaveCount(
        4,
      );
      if (OUT) {
        await surface.screenshot({
          path: `${OUT}/composer-${theme}-${vp.name}.png`,
        });
      }

      // 3. The who-is-notified menu: several recipients, one unticked.
      await page.locator("[data-notify-trigger]").click();
      const dd = page.locator("[data-notify-menu]");
      await expect(dd).toBeVisible();
      await expect(dd.getByText("Notify when you post")).toBeVisible();
      const claude = dd.getByRole("menuitemcheckbox", { name: /Claude Code/ });
      await expect(claude).toBeVisible();
      // The dropdown and its trigger both set default sizes for nested icons.
      await expect(dd.locator("[data-animal] svg").first()).toHaveCSS(
        "width",
        "19px",
      );
      await expect(
        actions.locator("[data-notify-trigger] [data-animal] svg").first(),
      ).toHaveCSS("width", "15px");
      await expect(claude).toHaveAttribute("aria-checked", "true");
      await claude.click();
      await expect(claude).toHaveAttribute("aria-checked", "false");
      if (OUT) {
        await dd.screenshot({
          path: `${OUT}/notify-${theme}-${vp.name}.png`,
        });
      }
      await page.keyboard.press("Escape");

      // 4. The reply bar: [picture][trigger] … [Resolve][Reply].
      await composer.fill("");
      // The who-is-notified click can leave the pointer over a mention chip;
      // its hover card would then cover Reply. Move off it first (#3942).
      await page.mouse.move(0, 0);
      await page.getByRole("button", { name: "Reply" }).first().click();
      const replyBox = page.getByRole("textbox", { name: "Reply" });
      await replyBox.waitFor({ state: "visible" });
      if (OUT) {
        await surface.screenshot({
          path: `${OUT}/reply-${theme}-${vp.name}.png`,
        });
      }

      // 5. The mention chips and the profile card (delivery footer fully
      // visible). Screenshot the whole surface, never the thread (#3942).
      await page
        .locator("[data-mention-chip]")
        .filter({ hasText: "@pi-2" })
        .hover();
      const card = page.locator("[data-person-card]");
      await expect(card).toBeVisible();
      await expect(card).toContainText("pi-2");
      await expect(card.locator("[data-animal] svg")).toHaveCSS(
        "width",
        "40px",
      );
      await expect(card.locator("[data-person-card-delivery]")).toBeVisible();
      if (OUT) {
        await surface.screenshot({
          path: `${OUT}/mentions-${theme}-${vp.name}.png`,
        });
      }
      await page.keyboard.press("Escape");
      await expect(card).toBeHidden();
    });
  }
