import { expect, test } from "@playwright/test";

// #3828: comments off must not remove Chat or its history.
for (const width of [1280, 390]) {
  test(`comments off keeps Chat and its history at ${width}px`, async ({
    page,
  }) => {
    await page.emulateMedia({ colorScheme: "light" });
    await page.setViewportSize({ width, height: 844 });
    await page.goto("/a/Cd5fGhJkLm6nPqRs?mock=bus");
    // Chat is on with comments on; say something.
    await page
      .getByRole("button", { name: /^Comments/ })
      .first()
      .click();
    await page.getByRole("tab", { name: "Chat", exact: true }).click();
    const input = page.getByRole("textbox", { name: "Message" });
    await input.fill("Kept after comments off");
    await input.press("Enter");
    await expect(
      page.getByText("Kept after comments off", { exact: true }),
    ).toBeVisible();
    // The owner turns comments off (chat was unset: it keeps its value).
    const status = await page.evaluate(async () => {
      const res = await fetch("/api/v1/artifacts/Cd5fGhJkLm6nPqRs", {
        method: "PATCH",
        headers: { "Content-Type": "application/json", "X-OA-Request": "1" },
        body: JSON.stringify({ comments: "off" }),
      });
      const summary = await (
        await fetch("/api/v1/artifacts/Cd5fGhJkLm6nPqRs")
      ).json();
      return { status: res.status, ...summary };
    });
    expect(status).toMatchObject({ status: 200, comments: false, chat: true });
    // Leave and come back inside the app (a reload resets the mock): the page
    // summary is read again, now with comments off.
    await page.evaluate(() => {
      history.pushState({}, "", "/");
      dispatchEvent(new PopStateEvent("popstate"));
    });
    await expect(page.getByRole("heading", { name: "Library" })).toBeVisible();
    await page.evaluate(() => {
      history.pushState({}, "", "/a/Cd5fGhJkLm6nPqRs?mock=bus");
      dispatchEvent(new PopStateEvent("popstate"));
    });
    const entry = page
      .getByRole("button", { name: /^(Comments|Chat)/ })
      .first();
    await expect(entry).toBeVisible();
    if ((await entry.getAttribute("aria-expanded")) !== "true")
      await entry.click();
    await expect(
      page.getByText("Kept after comments off", { exact: true }),
    ).toBeVisible();
    await expect(page.getByRole("textbox", { name: "Message" })).toBeVisible();
  });
}

// A new page with comments off and chat omitted starts with chat off.
test("creating with comments off and chat omitted: chat_off", async ({
  page,
}) => {
  await page.goto("/?mock=bus");
  await expect(page.getByRole("heading", { name: "Library" })).toBeVisible();
  const out = await page.evaluate(async () => {
    const h = { "Content-Type": "application/json", "X-OA-Request": "1" };
    const created = await fetch("/api/v1/artifacts", {
      method: "POST",
      headers: h,
      body: JSON.stringify({
        title: "n",
        format: "html",
        content: "x",
        comments: "off",
      }),
    });
    const { id } = await created.json();
    const summary = await (await fetch(`/api/v1/artifacts/${id}`)).json();
    const chat = await fetch(`/api/v1/artifacts/${id}/chat`, {
      method: "POST",
      headers: h,
      body: JSON.stringify({ text: "hi" }),
    });
    return {
      created: created.status,
      comments: summary.comments,
      chat: summary.chat,
      post: chat.status,
      code: (await chat.json()).error?.code,
    };
  });
  expect(out).toEqual({
    created: 201,
    comments: false,
    chat: false,
    post: 403,
    code: "chat_off",
  });
});

// A repeated comments-off update keeps chat following comments.
test("a repeated comments-off update keeps chat following comments", async ({
  page,
}) => {
  await page.goto("/?mock=bus");
  await expect(page.getByRole("heading", { name: "Library" })).toBeVisible();
  const out = await page.evaluate(async () => {
    const h = { "Content-Type": "application/json", "X-OA-Request": "1" };
    const make = async () =>
      (
        await (
          await fetch("/api/v1/artifacts", {
            method: "POST",
            headers: h,
            body: JSON.stringify({
              title: "n",
              format: "html",
              content: "x",
              comments: "off",
            }),
          })
        ).json()
      ).id as string;
    const patch = (id: string, comments: string) =>
      fetch(`/api/v1/artifacts/${id}`, {
        method: "PATCH",
        headers: h,
        body: JSON.stringify({ comments }),
      });
    const control = await make();
    const again = await make();
    await patch(again, "off");
    const res: Record<string, unknown> = {};
    for (const [k, id] of [
      ["control", control],
      ["again", again],
    ] as const) {
      await patch(id, "everyone");
      const summary = await (await fetch(`/api/v1/artifacts/${id}`)).json();
      const chat = await fetch(`/api/v1/artifacts/${id}/chat`, {
        method: "POST",
        headers: h,
        body: JSON.stringify({ text: "hi" }),
      });
      res[k] = {
        comments: summary.comments,
        chat: summary.chat,
        post: chat.status,
      };
    }
    return res;
  });
  const same = { comments: true, chat: true, post: 201 };
  expect(out).toEqual({ control: same, again: same });
});
