import { expect, test } from "@playwright/test";

const id = "Cd5fGhJkLm6nPqRs";
const url = `/a/${id}?mock=agents&asks=1&panel=open&tab=comments&flags=viewer.top_nav_v2=true`;

for (const width of [1280, 390]) {
  const phone = width === 390;
  for (const colorScheme of ["light", "dark"] as const) {
    test(`#4780 #4782 neutral Asks and pinned note, ${width}px ${colorScheme}`, async ({
      page,
    }) => {
      await page.emulateMedia({ colorScheme });
      await page.setViewportSize({ width, height: 844 });
      await page.goto(url);
      const shelf = page.locator("[data-flat-shelf]");
      const thread = shelf.locator("[data-thread]", {
        hasText: "Which layout do we ship?",
      });
      const dark = colorScheme === "dark";
      const paper = dark ? "rgb(32, 37, 48)" : "rgb(244, 246, 249)";
      await expect(thread).toHaveCSS("background-color", paper);
      await expect(thread).toHaveCSS(
        "border-color",
        dark ? "rgba(240, 190, 74, 0.34)" : "rgba(180, 120, 0, 0.34)",
      );
      await expect(thread).toHaveCSS("padding", "12px");
      const field = shelf.getByRole("textbox", {
        name: "Comment on the whole page",
      });
      const post = shelf.getByRole("button", { name: "Post", exact: true });
      await expect(post).toBeDisabled();
      await expect(field).toHaveAttribute(
        "placeholder",
        "Write a comment or @mention",
      );
      await expect(field).toHaveCSS("height", phone ? "48px" : "44px");
      await expect(field).toHaveCSS("font-size", phone ? "16px" : "14px");
      const initial = await post.boundingBox();
      await thread.getByRole("button", { name: /Wide hero/ }).click();
      await expect(thread.locator("[data-ask-decided-foot]")).toBeVisible();
      await expect(thread).toHaveCSS("background-color", paper);
      await expect(thread).toHaveCSS(
        "border-color",
        dark ? "rgb(38, 44, 55)" : "rgb(225, 229, 236)",
      );
      await thread.getByRole("button", { name: "Change", exact: true }).click();
      await expect(
        thread.getByRole("button", { name: /Compact hero/ }),
      ).toBeVisible();
      await field.focus();
      await expect(field).toHaveCSS("height", phone ? "78px" : "76px");
      await field.fill("First line");
      await field.press("Enter");
      await expect(field).toHaveValue("First line\n");
      await field.fill("Another line\n".repeat(16));
      await expect(field).toHaveCSS("height", phone ? "144px" : "155px");
      expect(await field.evaluate((e) => e.scrollHeight > e.clientHeight)).toBe(
        true,
      );
      await expect(post).toBeEnabled();
      expect(await post.boundingBox()).toEqual(initial);
      await page.setViewportSize({ width, height: 620 });
      await expect(field).toHaveCSS("height", "94px");
      await expect(post).toBeInViewport({ ratio: 1 });
    });
  }
}

test("#4782 mention button, keyboard selection and Escape preserve a mobile draft", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(url);
  const note = page.locator(".shelf-field");
  const field = note.getByRole("textbox");
  await field.fill("Check");
  await note.getByRole("button", { name: "Mention a person or agent" }).click();
  await expect(field).toHaveValue("Check @");
  const options = note.getByRole("option");
  await expect(options.nth(1)).toBeVisible();
  await field.press("ArrowDown");
  await expect(options.nth(1)).toHaveAttribute("aria-selected", "true");
  const name = await options.nth(1).locator("b").innerText();
  await field.press("Enter");
  await expect(field).toHaveValue(`Check @${name} `);
  await field.pressSequentially("@");
  await expect(options.first()).toBeVisible();
  await field.press("Escape");
  await expect(note.getByRole("listbox")).toHaveCount(0);
  await field.press("Escape");
  await expect(field).toHaveValue(`Check @${name} @`);
  // Mobile keyboards shrink only the visual viewport on iOS.
  await page.evaluate(() => {
    const vv = window.visualViewport;
    if (!vv) throw new Error("Missing visual viewport");
    Object.defineProperty(vv, "height", { value: 490 });
    vv.dispatchEvent(new Event("resize"));
  });
  await expect
    .poll(() =>
      note
        .locator("[data-post]")
        .evaluate((e) => e.getBoundingClientRect().bottom),
    )
    .toBeLessThan(490);
});

test("#4782 a failed post retains the picture, text and page agent opt-out through Retry", async ({
  page,
}) => {
  await page.addInitScript((id) => {
    const real = window.fetch.bind(window);
    const root = `/api/v1/artifacts/${id}`;
    let fail = true;
    window.fetch = async (input, init) => {
      const req = input instanceof Request ? input : new Request(input, init);
      const path = new URL(req.url).pathname;
      if (fail && req.method === "POST" && path === `${root}/comments`) {
        fail = false;
        return Response.json(
          { error: { code: "internal_error", message: "Try again." } },
          { status: 500 },
        );
      }
      const res = await real(input, init);
      if (req.method !== "GET" || path !== root) return res;
      return Response.json({
        ...(await res.json()),
        pageAgent: {
          key: "agent:planner",
          name: "Planner",
          me: true,
          for: "Sam",
          linked: true,
        },
      });
    };
  }, id);
  await page.goto(url);
  const note = page.locator(".shelf-field");
  const field = note.getByRole("textbox");
  const png = await page.evaluate(
    () => document.createElement("canvas").toDataURL().split(",")[1],
  );
  await note.locator("input[type=file]").setInputFiles({
    name: "chart.png",
    mimeType: "image/png",
    buffer: Buffer.from(png ?? "", "base64"),
  });
  const thumb = note.locator('[data-attached-picture="done"]');
  await expect(thumb).toBeVisible();
  await expect(note.locator(".shelf-notify")).toHaveCount(0);
  await field.fill("Check the chart");
  await note
    .getByRole("button", { name: "Remove Planner from recipients" })
    .click();
  await field.press("Control+Enter");
  await expect(note.getByRole("alert")).toContainText(
    "Your draft is still here.",
  );
  await expect(field).toHaveValue("Check the chart");
  await expect(thumb).toBeVisible();
  await expect(
    note.getByRole("button", { name: "Notify Planner" }),
  ).toBeVisible();
  const post = page.waitForRequest(
    (r) =>
      r.method() === "POST" && new URL(r.url()).pathname.endsWith("/comments"),
  );
  await note.getByRole("button", { name: "Retry" }).click();
  expect((await post).postDataJSON()).toMatchObject({
    body: "Check the chart",
    notifyPageAgent: false,
    pictures: [{ pictureId: expect.any(String) }],
  });
  await expect(field).toHaveValue("");
  await expect(thumb).toHaveCount(0);
});
