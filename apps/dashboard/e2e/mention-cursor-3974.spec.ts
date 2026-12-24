// #3974: cursor placement, single trailing space, arrow/backspace navigation,
// and mirror font-weight parity after inserting an @-mention in new-thread and
// reply composers.
import { expect, type Locator, test } from "@playwright/test";

const ID = "Cd5fGhJkLm6nPqRs";

async function sel(field: Locator) {
  return field.evaluate((el) => {
    const ta = el as HTMLTextAreaElement;
    return {
      value: ta.value,
      start: ta.selectionStart,
      end: ta.selectionEnd,
    };
  });
}

test.beforeEach(async ({ page }) => {
  await page.addInitScript(
    ([id]) => {
      const real = window.fetch.bind(window);
      const now = "2026-12-05T16:39:00Z";
      const agents = [
        {
          key: "role:product",
          name: "OA Product",
          online: true,
          state: "online",
        },
        {
          key: "agent:manager",
          name: "Manager",
          online: true,
          state: "online",
        },
      ];
      const people = [
        {
          kind: "user",
          id: "usr_leo",
          name: "Leo Urbina",
          handle: "leo",
          me: false,
          canRead: true,
        },
      ];
      window.fetch = async (input, init) => {
        const url = input instanceof Request ? input.url : String(input);
        const path = new URL(url, location.href).pathname;
        const method =
          (input instanceof Request ? input.method : init?.method) ?? "GET";
        if (path === `/api/v1/artifacts/${id}/agents` && method === "GET") {
          return new Response(JSON.stringify(agents), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        if (
          path === `/api/v1/artifacts/${id}/mention-candidates` &&
          method === "POST"
        ) {
          const raw =
            input instanceof Request
              ? await input.clone().text()
              : typeof init?.body === "string"
                ? init.body
                : "{}";
          const q = ((JSON.parse(raw) as { q?: string }).q ?? "")
            .trim()
            .toLowerCase();
          const items =
            q === ""
              ? people
              : people.filter(
                  (p) =>
                    p.handle.toLowerCase().includes(q) ||
                    p.name.toLowerCase().includes(q),
                );
          return new Response(JSON.stringify({ items }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        if (path === `/api/v1/artifacts/${id}/comments` && method === "GET") {
          return new Response(
            JSON.stringify({
              threads: [
                {
                  id: "t-3974",
                  anchor: { kind: "note" },
                  version: 1,
                  status: "open",
                  resolvedBy: null,
                  resolvedAt: null,
                  createdAt: now,
                  comments: [
                    {
                      id: "c-3974",
                      body: "Thread starter",
                      author: {
                        kind: "user",
                        id: "usr_sam",
                        name: "Sam Rivera",
                        me: false,
                      },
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
        return real(input, init);
      };
    },
    [ID] as const,
  );
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto(`/a/${ID}?mock=agents`);
  await page.getByRole("button", { name: /^Comments/ }).click();
  await expect(
    page.getByRole("complementary", { name: "Side panel" }),
  ).toBeVisible();
});

test("new-thread composer: Enter & click mention insertion, mid-sentence single space, arrow/backspace, and mirror weight parity", async ({
  page,
}) => {
  const composer = page.getByRole("textbox", {
    name: "Comment on the whole page",
  });
  const menu = page.locator('[role="listbox"]');

  // 1. End-of-text multi-word Enter-to-select + immediate follow-up typing.
  await composer.click();
  await page.keyboard.type("Also noticed @OA P");
  await expect(menu.getByRole("option", { name: /OA Product/ })).toBeVisible();
  await page.keyboard.press("Enter");
  expect(await sel(composer)).toEqual({
    value: "Also noticed @OA Product ",
    start: 25,
    end: 25,
  });

  // Mirror pill must have identical font-weight to textarea so the visual caret never drifts.
  const weights = await page.evaluate(() => {
    const ta = document.querySelector<HTMLTextAreaElement>(
      'textarea[aria-label="Comment on the whole page"]',
    );
    const pill = document.querySelector<HTMLElement>(
      "[data-oa-mirror] [data-oa-pill]",
    );
    return {
      ta: ta ? getComputedStyle(ta).fontWeight : null,
      pill: pill ? getComputedStyle(pill).fontWeight : null,
    };
  });
  expect(weights.ta).not.toBeNull();
  expect(weights.pill).toBe(weights.ta);

  await page.keyboard.type("that it works");
  expect(await sel(composer)).toEqual({
    value: "Also noticed @OA Product that it works",
    start: 38,
    end: 38,
  });

  // 2. Click-to-select single-word person (@leo) + arrow & backspace right after insertion.
  await composer.fill("");
  await composer.click();
  await page.keyboard.type("Hey @le");
  const leoOpt = menu.getByRole("option", { name: /@leo/ });
  await expect(leoOpt).toBeVisible();
  await leoOpt.click();
  expect(await sel(composer)).toEqual({
    value: "Hey @leo ",
    start: 9,
    end: 9,
  });

  await page.keyboard.press("ArrowLeft");
  expect(await sel(composer)).toEqual({
    value: "Hey @leo ",
    start: 8,
    end: 8,
  });
  await page.keyboard.press("ArrowRight");
  expect(await sel(composer)).toEqual({
    value: "Hey @leo ",
    start: 9,
    end: 9,
  });
  // First Backspace removes trailing space; second atomically removes @leo.
  await page.keyboard.press("Backspace");
  expect(await sel(composer)).toEqual({
    value: "Hey @leo",
    start: 8,
    end: 8,
  });
  await page.keyboard.press("Backspace");
  expect(await sel(composer)).toEqual({
    value: "Hey ",
    start: 4,
    end: 4,
  });

  // 3. Mid-sentence insertion before an existing space must NOT duplicate the space.
  await composer.fill("Ping  about this");
  await composer.evaluate((el) => {
    const ta = el as HTMLTextAreaElement;
    ta.focus();
    ta.setSelectionRange(5, 5);
  });
  await page.keyboard.type("@Man");
  await expect(menu.getByRole("option", { name: /@Manager/ })).toBeVisible();
  await page.keyboard.press("Enter");
  expect(await sel(composer)).toEqual({
    value: "Ping @Manager about this",
    start: 14,
    end: 14,
  });
  await page.keyboard.type("right now ");
  expect(await sel(composer)).toEqual({
    value: "Ping @Manager right now about this",
    start: 24,
    end: 24,
  });

  // 4. Mid-sentence insertion before multiple existing spaces collapses them to a single trailing space.
  await composer.fill("  tomorrow");
  await composer.evaluate((el) => {
    const ta = el as HTMLTextAreaElement;
    ta.focus();
    ta.setSelectionRange(0, 0);
  });
  await page.keyboard.type("@Man");
  await expect(menu.getByRole("option", { name: /@Manager/ })).toBeVisible();
  await page.keyboard.press("Enter");
  expect(await sel(composer)).toEqual({
    value: "@Manager tomorrow",
    start: 9,
    end: 9,
  });
  await page.keyboard.type("by ");
  expect(await sel(composer)).toEqual({
    value: "@Manager by tomorrow",
    start: 12,
    end: 12,
  });
});

test("reply composer: Enter & click mention insertion at end-of-text and mid-sentence", async ({
  page,
}) => {
  await page.getByRole("button", { name: "Reply" }).click();
  const reply = page.getByRole("textbox", { name: "Reply" });
  const menu = page.locator('[role="listbox"]');

  await reply.click();
  await page.keyboard.type("Looping in @OA P");
  await expect(menu.getByRole("option", { name: /OA Product/ })).toBeVisible();
  await page.keyboard.press("Enter");
  expect(await sel(reply)).toEqual({
    value: "Looping in @OA Product ",
    start: 23,
    end: 23,
  });
  await page.keyboard.type("now");
  expect(await sel(reply)).toEqual({
    value: "Looping in @OA Product now",
    start: 26,
    end: 26,
  });

  // Mid-sentence click-to-select before an existing space.
  await reply.fill("Ask  tomorrow");
  await reply.evaluate((el) => {
    const ta = el as HTMLTextAreaElement;
    ta.focus();
    ta.setSelectionRange(4, 4);
  });
  await page.keyboard.type("@le");
  const leoOpt = menu.getByRole("option", { name: /@leo/ });
  await expect(leoOpt).toBeVisible();
  await leoOpt.click();
  expect(await sel(reply)).toEqual({
    value: "Ask @leo tomorrow",
    start: 9,
    end: 9,
  });
  await page.keyboard.type("again ");
  expect(await sel(reply)).toEqual({
    value: "Ask @leo again tomorrow",
    start: 15,
    end: 15,
  });
});

test("new-thread composer: mention insertion before a newline preserves the newline", async ({
  page,
}) => {
  const composer = page.getByRole("textbox", {
    name: "Comment on the whole page",
  });
  const menu = page.locator('[role="listbox"]');

  await composer.fill("\ntomorrow");
  await composer.evaluate((el) => {
    const ta = el as HTMLTextAreaElement;
    ta.focus();
    ta.setSelectionRange(0, 0);
  });
  await page.keyboard.type("@Man");
  await expect(menu.getByRole("option", { name: /@Manager/ })).toBeVisible();
  await page.keyboard.press("Enter");
  expect(await sel(composer)).toEqual({
    value: "@Manager \ntomorrow",
    start: 9,
    end: 9,
  });
  await page.keyboard.type("please check");
  expect(await sel(composer)).toEqual({
    value: "@Manager please check\ntomorrow",
    start: 21,
    end: 21,
  });
});
