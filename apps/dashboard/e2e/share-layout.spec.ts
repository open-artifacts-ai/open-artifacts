// Area 5 on @oa/ui/shadcn: the Share panel's geometry, and Sonner toasts
// (Design: bottom-right 16px in; full width less the 16px gutters on
// phones; a "Dismiss" close button with a 24px hit area and the 2px ring;
// errors announced assertively). Each run attaches a screenshot.
import { expect, type Locator, type Page, test } from "@playwright/test";

const openShare = async (page: Page) => {
  await page.goto("/");
  await page.getByRole("link", { name: "Landing page" }).first().click();
  await page.waitForURL(/\/a\//);
  await page.goto(`${page.url().split("?")[0]}?panel=open&tab=share`);
  await expect(
    page.getByRole("radiogroup", { name: "General access" }),
  ).toBeVisible();
  await expect(
    page.locator(".oa-share li [role=combobox]").first(),
  ).toBeVisible();
};

const toastBox = (page: Page) =>
  page
    .locator("[data-sonner-toast]")
    .first()
    .evaluate((t) => {
      const r = t.getBoundingClientRect();
      const close = t.querySelector("[data-close-button]");
      const c = close?.getBoundingClientRect();
      return {
        left: Math.round(r.left),
        right: Math.round(window.innerWidth - r.right),
        bottom: Math.round(window.innerHeight - r.bottom),
        close: close?.getAttribute("aria-label"),
        hit: c ? Math.round(Math.min(c.width, c.height)) : 0,
      };
    });

const box = (locator: Locator) =>
  locator.evaluate((el) => {
    const { x, y, width, height, right, bottom } = el.getBoundingClientRect();
    return {
      x,
      y,
      width,
      right,
      bottom,
      centerY: y + height / 2,
      overflow: el.scrollWidth - el.clientWidth,
    };
  });

// #5619: only hosted caps guests to view (guests_read_only). Self-hosted
// guests edit, so their row carries no caption or note. #3748: both fixtures
// recognize outside addresses as guests, and Bob is already a member.
const guestModes = [
  { mode: "hosted", fixture: "email-only", readOnly: true },
  { mode: "self-hosted", fixture: "guest-notices", readOnly: false },
];

for (const { mode, fixture, readOnly } of guestModes) {
  for (const width of [1280, 390]) {
    for (const colorScheme of ["light", "dark"] as const) {
      test(`${mode} guest role stays beside the address at ${width}px ${colorScheme}`, async ({
        page,
      }) => {
        const guest = "alexandra.santos+review@outside.example";
        await page.setViewportSize({ width, height: 900 });
        await page.emulateMedia({ colorScheme, reducedMotion: "reduce" });
        await page.goto(
          `/a/Cd5fGhJkLm6nPqRs?panel=open&tab=share&hosted=${fixture}`,
        );
        await page
          .getByRole("textbox", { name: "Email", exact: true })
          .fill(guest);
        await page.getByRole("button", { name: "Add", exact: true }).click();
        const menu = page.getByRole("combobox", { name: `Role for ${guest}` });
        const row = page.getByRole("listitem").filter({ has: menu });
        const caption = row.getByText("Editor once they join the team");
        const note = row.getByRole("status");
        // The share notice marks the add as settled, so the absence checks
        // below can't pass early.
        await expect(
          page.getByText(`Shared with ${guest}`).first(),
        ).toBeVisible();
        await expect(menu).toHaveText("Editor");
        if (readOnly) {
          await expect(caption).toBeVisible();
          await expect(note).toContainText("Guests can only view.");
        } else {
          await expect(caption).toHaveCount(0);
          await expect(note).toHaveCount(0);
        }
        await row.scrollIntoViewIfNeeded();
        await page.evaluate(() => document.fonts.ready);

        const [name, role, memberRole, bounds] = await Promise.all([
          box(row.getByTitle(guest)),
          box(menu),
          box(page.getByRole("combobox", { name: "Role for bob@example.com" })),
          box(row),
        ]);
        expect(role.centerY).toBeCloseTo(name.centerY, 0);
        expect(role.x).toBeCloseTo(memberRole.x, 0);
        expect(role.width).toBe(140);
        expect(name.width).toBeGreaterThan(0);
        expect(name.right).toBeLessThan(role.x);
        expect(role.right).toBeLessThanOrEqual(bounds.right);
        expect(bounds.overflow).toBe(0);
        if (!readOnly) return;
        const [hint, status] = await Promise.all([box(caption), box(note)]);
        expect(hint.x).toBeCloseTo(name.x, 0);
        expect(hint.y).toBeGreaterThanOrEqual(name.bottom);
        expect(hint.right).toBeLessThanOrEqual(role.x);
        expect(hint.overflow).toBe(0);
        expect(status.x).toBeCloseTo(name.x, 0);
        expect(status.y).toBeGreaterThanOrEqual(
          Math.max(hint.bottom, role.bottom),
        );
        expect(status.overflow).toBe(0);
      });
    }
  }
}

for (const [width, theme] of [[390, "light"]] as const) {
  test(`share panel and toasts at ${width}px ${theme}`, async ({
    page,
    context,
  }, info) => {
    await context.grantPermissions(["clipboard-read", "clipboard-write"]);
    await page.emulateMedia({ colorScheme: theme });
    await page.setViewportSize({ width, height: 900 });
    await openShare(page);

    // Nothing in the panel is wider than the viewport; people rows keep
    // the role select at 140px and truncate the address.
    const g = await page.evaluate(() => ({
      sideScroll:
        document.documentElement.scrollWidth -
        document.documentElement.clientWidth,
      roles: [
        ...document.querySelectorAll<HTMLElement>(
          ".oa-share li [role=combobox]",
        ),
      ].map((s) => s.getBoundingClientRect().width),
    }));
    expect(g.sideScroll).toBe(0);
    expect(g.roles.length).toBeGreaterThan(0);
    for (const w of g.roles) expect(w).toBe(140);
    await info.attach(`share-${width}-${theme}`, {
      body: await page.screenshot(),
      contentType: "image/png",
    });

    // A success toast: placed per Design, with an accessible close button.
    await page.getByRole("button", { name: "Copy link" }).last().click();
    await expect(page.getByText("Link copied")).toBeVisible();
    // Sonner's enter animation slides it up: measure once it has landed.
    await expect
      .poll(async () => (await toastBox(page)).bottom)
      .toBeGreaterThanOrEqual(16);
    const t = await toastBox(page);
    expect(t.close).toBe("Dismiss");
    expect(t.hit).toBeGreaterThanOrEqual(24);
    expect(t.bottom).toBeGreaterThanOrEqual(16);
    if (width <= 600) {
      expect(t.left).toBe(16);
      expect(t.right).toBe(16);
    } else expect(t.right).toBe(16);
    await info.attach(`toast-success-${width}-${theme}`, {
      body: await page.screenshot(),
      contentType: "image/png",
    });
  });
}
