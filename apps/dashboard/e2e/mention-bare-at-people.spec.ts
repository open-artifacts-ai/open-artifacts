// #3432: typing a bare @ on a phone viewport immediately suggests people
// (thread people first, then page owner/shared, then other members with
// "Can't see this page" for non-readers), and typing narrows the list.
import { devices, expect, test } from "@playwright/test";

const ID = "Cd5fGhJkLm6nPqRs";
const { defaultBrowserType: _d, ...phone } = devices["iPhone 14"];

test.use({
  ...phone,
  launchOptions: { args: ["--disable-features=LocalNetworkAccessChecks"] },
});

test("phone viewport: bare @ in reply composer shows thread people then page people and narrows on typing", async ({
  page,
}) => {
  const now = new Date().toISOString();
  await page.addInitScript(
    ({ id, now }) => {
      const real = window.fetch.bind(window);
      const threadPeople = [
        {
          kind: "user",
          id: "usr_sam",
          name: "Sam Thread",
          me: false,
          canRead: true,
        },
        {
          kind: "user",
          id: "usr_zzzoe",
          name: "E2E zzzoe",
          me: false,
          canRead: false,
        },
      ];
      const pagePeople = [
        {
          kind: "user",
          id: "usr_dana",
          name: "Dana Whitfield",
          me: false,
          canRead: true,
        },
        {
          kind: "user",
          id: "usr_danielle",
          name: "Danielle Okafor",
          me: false,
          canRead: false,
        },
      ];
      window.fetch = async (input, init) => {
        const req = new Request(input, init);
        if (req.url.includes(`/api/v1/artifacts/${id}/comments`)) {
          return new Response(
            JSON.stringify({
              threads: [
                {
                  id: "t-phone-1",
                  anchor: { kind: "note" },
                  version: 1,
                  status: "open",
                  resolvedBy: null,
                  resolvedAt: null,
                  createdAt: now,
                  comments: [
                    {
                      id: "c-phone-1",
                      body: "Can you check this section with @zzzoe?",
                      author: {
                        kind: "user",
                        id: "usr_sam",
                        name: "Sam Thread",
                        me: false,
                      },
                      people: [
                        {
                          kind: "user",
                          id: "usr_zzzoe",
                          name: "E2E zzzoe",
                          me: false,
                        },
                      ],
                      createdAt: now,
                      editedAt: null,
                      typed: true,
                      can: { edit: false, delete: false },
                    },
                  ],
                },
              ],
              open: 1,
              truncated: false,
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (req.url.includes(`/api/v1/artifacts/${id}/mention-candidates`)) {
          const body = (await req.clone().json()) as {
            q: string;
            threadId?: string;
          };
          const q = body.q.trim().toLowerCase();
          const pool =
            q === "" && body.threadId === "t-phone-1"
              ? [...threadPeople, ...pagePeople]
              : [...pagePeople, ...threadPeople];
          const items =
            q === ""
              ? pool
              : pool.filter((p) => p.name.toLowerCase().includes(q));
          return new Response(JSON.stringify({ items }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        return real(input, init);
      };
    },
    { id: ID, now },
  );

  await page.goto(`/a/${ID}?mock=agents`);
  await page.getByRole("button", { name: /^Comments/ }).click();
  const sheet = page.locator("[data-sheet-height]");
  await expect(sheet).toBeVisible();

  await sheet.getByRole("button", { name: "Reply" }).click();
  const replyBox = sheet.getByRole("textbox", { name: "Reply" });
  await replyBox.waitFor({ state: "visible" });
  await replyBox.click();
  await replyBox.fill("@");

  const menu = page.getByRole("listbox", { name: "Agents and people" });
  await expect(menu).toBeVisible();
  await expect(menu.getByRole("option", { name: /Sam Thread/ })).toBeVisible();
  await expect(menu.getByRole("option", { name: /E2E zzzoe/ })).toContainText(
    "Can't see this page",
  );
  await expect(
    menu.getByRole("option", { name: /Dana Whitfield/ }),
  ).toBeVisible();
  await expect(
    menu.getByRole("option", { name: /Danielle Okafor/ }),
  ).toContainText("Can't see this page");

  // Thread participants appear before page candidates
  const labels = await menu.getByRole("option").allTextContents();
  const samIdx = labels.findIndex((t) => t.includes("Sam Thread"));
  const zzzoeIdx = labels.findIndex((t) => t.includes("E2E zzzoe"));
  const danaIdx = labels.findIndex((t) => t.includes("Dana Whitfield"));
  expect(samIdx).toBeGreaterThanOrEqual(0);
  expect(zzzoeIdx).toBeGreaterThan(samIdx);
  expect(danaIdx).toBeGreaterThan(zzzoeIdx);

  // Typing narrows the list
  await replyBox.fill("@danielle");
  await expect(
    menu.getByRole("option", { name: /Danielle Okafor/ }),
  ).toBeVisible();
  await expect(
    menu.getByRole("option", { name: /Dana Whitfield/ }),
  ).toHaveCount(0);
});
