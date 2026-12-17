// #3143: @ mention list rows (app mark, machine icon, folder, since HH:MM,
// "N agents not named yet · Name them") and Settings > Connections ("Connected
// apps" with live agents per app), verified in light and dark, desktop and phone.
// Shots are written only when MENTION_LIST_SHOTS_DIR is set; assertions always run.
import { mkdirSync } from "node:fs";
import { expect, test } from "@playwright/test";

const OUT = process.env.MENTION_LIST_SHOTS_DIR;

const VIEWPORTS = [
  { name: "desktop", width: 1280, height: 820 },
  { name: "phone", width: 390, height: 844 },
] as const;

for (const theme of ["light", "dark"] as const)
  for (const vp of VIEWPORTS) {
    test(`@ menu (${theme}, ${vp.name}): app mark, machine icon, folder, since HH:MM, unnamed footer`, async ({
      page,
    }) => {
      await page.addInitScript(() => {
        const real = window.fetch.bind(window);
        window.fetch = async (input, init) => {
          const res = await real(input, init);
          const url = new Request(input, init).url;
          if (url.includes("/api/v1/artifacts/Cd5fGhJkLm6nPqRs/agents")) {
            const started = (h: number, m: number) => {
              const d = new Date();
              d.setHours(h, m, 0, 0);
              return d.toISOString();
            };
            const hoursAgo = (h: number) =>
              new Date(Date.now() - h * 3600_000).toISOString();
            return new Response(
              JSON.stringify([
                {
                  key: "agent:manager-l",
                  name: "OA Manager L",
                  online: true,
                  state: "online",
                  lastActiveAt: null,
                  machine: "MacBook",
                  product: "Claude Code",
                  folder: "open-artifacts",
                  startedAt: started(8, 10),
                  owner: null,
                  askState: "listening",
                },
                {
                  key: "agent:reviewer",
                  name: "OA Reviewer",
                  online: true,
                  state: "online",
                  lastActiveAt: null,
                  machine: "workstation",
                  product: "Codex",
                  folder: "open-artifacts",
                  startedAt: started(11, 5),
                  owner: null,
                  askState: "listening",
                },
                {
                  key: "agent:subtitles",
                  name: "OA Subtitles",
                  online: true,
                  state: "online",
                  lastActiveAt: null,
                  machine: "MacBook",
                  product: "pi",
                  folder: "subtitles",
                  startedAt: started(11, 42),
                  owner: null,
                  askState: "listening",
                },
                {
                  key: "role:platform",
                  name: "OA Platform",
                  session: "platform-1",
                  online: false,
                  state: "away",
                  lastActiveAt: hoursAgo(19),
                  machine: "workstation",
                  product: "Codex",
                  folder: "open-artifacts",
                  owner: null,
                  askState: "listening",
                },
                {
                  key: "agent:sam-mgr",
                  name: "OA Manager (Sam)",
                  online: true,
                  state: "online",
                  lastActiveAt: null,
                  machine: null,
                  product: "Codex",
                  folder: null,
                  startedAt: null,
                  owner: "Sam",
                  askState: "held",
                },
              ]),
              {
                status: 200,
                headers: { "content-type": "application/json" },
              },
            );
          }
          if (url.includes("/api/v1/bus/agents")) {
            const now = new Date().toISOString();
            return new Response(
              JSON.stringify({
                agents: [
                  {
                    id: "u1",
                    namespace: "github.com/open-artifacts-ai/open-artifacts",
                    name: "claude-1",
                    kind: "claude-code",
                    product: "Claude Code",
                    machineId: "m1",
                    machineLabel: "MacBook.local",
                    global: false,
                    state: "live",
                    running: true,
                    since: null,
                    startedAt: now,
                    updatedAt: now,
                    unnamed: true,
                  },
                  {
                    id: "u2",
                    namespace: "subtitles",
                    name: "pi-1",
                    kind: "pi",
                    product: "pi",
                    machineId: "m1",
                    machineLabel: "MacBook.local",
                    global: false,
                    state: "live",
                    running: true,
                    since: null,
                    startedAt: now,
                    updatedAt: now,
                    unnamed: true,
                  },
                ],
                live: true,
                droppedNotices: 0,
              }),
              {
                status: 200,
                headers: { "content-type": "application/json" },
              },
            );
          }
          return res;
        };
      });
      await page.emulateMedia({ colorScheme: theme });
      await page.setViewportSize({ width: vp.width, height: vp.height });
      await page.goto("/a/Cd5fGhJkLm6nPqRs?mock=bus");
      await page.getByRole("button", { name: /^Comments/ }).click();
      const composer = page.getByRole("textbox", {
        name: "Comment on the whole page",
      });
      await composer.waitFor({ state: "visible" });
      await composer.click();
      await composer.fill("@");
      const menu = page.getByRole("listbox", { name: "Agents on this page" });
      await expect(menu).toBeVisible();
      await expect(menu.locator("[data-app-mark]").first()).toBeVisible();
      await expect(menu.locator("[data-presence]").first()).toBeVisible();
      await expect(menu.getByText(/2 agents not named yet/)).toBeVisible();
      await expect(menu.getByRole("link", { name: "Name them" })).toBeVisible();
      await expect(menu.locator("[data-oa-picker-keys]")).toBeVisible();
      const box = await menu.evaluate((el) => {
        const r = el.getBoundingClientRect();
        return {
          left: r.left,
          width: r.width,
          overflows:
            r.right > window.innerWidth ||
            r.left < 0 ||
            el.scrollWidth > el.clientWidth,
        };
      });
      expect(box.overflows).toBe(false);
      if (vp.name === "phone") {
        const field = await composer.boundingBox();
        expect(box.left).toBe(field?.x);
        expect(box.width).toBe(field?.width);
      } else {
        expect(box.width).toBeGreaterThanOrEqual(350);
      }
      if (OUT) {
        mkdirSync(OUT, { recursive: true });
        await menu.screenshot({
          path: `${OUT}/mention-menu-${theme}-${vp.name}.png`,
        });
      }
    });

    test(`Settings > Connections (${theme}, ${vp.name}): Connected apps with live agents`, async ({
      page,
    }) => {
      await page.addInitScript(() => {
        const real = window.fetch.bind(window);
        window.fetch = async (input, init) => {
          const res = await real(input, init);
          const url = new Request(input, init).url;
          if (url.includes("/api/v1/oauth-clients")) {
            const list = await res.json();
            const base = list[0];
            if (base) {
              const now = new Date().toISOString();
              return new Response(
                JSON.stringify([
                  {
                    ...base,
                    grantId: "g-cc",
                    clientName: "Claude Code",
                    clientVersion: "2.1.0",
                    label: undefined,
                    lastUsedAt: now,
                  },
                  {
                    ...base,
                    grantId: "g-cx",
                    clientName: "Codex",
                    clientVersion: "0.171.0",
                    label: undefined,
                    lastUsedAt: now,
                  },
                ]),
                {
                  status: 200,
                  headers: { "content-type": "application/json" },
                },
              );
            }
          }
          return res;
        };
      });
      await page.emulateMedia({ colorScheme: theme });
      await page.setViewportSize({ width: vp.width, height: vp.height });
      await page.goto("/settings/connections?mock=bus");
      const card = page.getByRole("region", { name: "Connected apps" });
      await expect(card).toBeVisible();
      await expect(
        card.getByText(/Talk to any of them with @ on any page\./),
      ).toBeVisible();
      await expect(
        card.getByRole("link", { name: "View all agents" }),
      ).toBeVisible();
      const overflows = await card.evaluate(
        (el) => el.scrollWidth > el.clientWidth + 1,
      );
      expect(overflows).toBe(false);
      if (OUT) {
        mkdirSync(OUT, { recursive: true });
        await card.screenshot({
          path: `${OUT}/connections-${theme}-${vp.name}.png`,
        });
      }
    });
  }
