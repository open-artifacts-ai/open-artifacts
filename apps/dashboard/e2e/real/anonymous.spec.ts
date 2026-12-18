import {
  APP,
  artifactFrame,
  expect,
  publishViaApi,
  test,
  uniq,
} from "./fixtures";

test("a public artifact opens logged out", { tag: "@smoke" }, async ({
  browser,
  member,
}) => {
  const { id } = await publishViaApi(member.pat, {
    title: `Open ${uniq()}`,
    format: "markdown",
    content: "# Open to all",
    visibility: "public",
  });
  const anon = await browser.newContext({ baseURL: APP });
  const page = await anon.newPage();
  await page.addInitScript(() => {
    document.addEventListener("securitypolicyviolation", (event) => {
      document.documentElement.dataset.cspViolation = event.effectiveDirective;
    });
  });
  const shell = await page.goto(`/a/${id}`);
  expect(await shell?.headerValue("content-security-policy")).toContain(
    "script-src 'self'",
  );
  await expect(
    artifactFrame(page).getByRole("heading", { name: "Open to all" }),
  ).toBeVisible();
  await expect(page).toHaveURL(`${APP}/a/${id}`);
  expect(
    await page.locator("html").getAttribute("data-csp-violation"),
  ).toBeNull();
  await anon.close();
});
