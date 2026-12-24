import { expect, type Locator, test } from "@playwright/test";

const artifactId = "Cd5fGhJkLm6nPqRs";
const slug = "a-link-long-enough-to-pick-up-the-work";

const metrics = (locator: Locator) =>
  locator.evaluate((el) => {
    const style = getComputedStyle(el);
    const rect = el.getBoundingClientRect();
    const box = el.parentElement;
    if (!box) throw new Error("Missing readable link row");
    const row = getComputedStyle(box);
    const bounds = box.getBoundingClientRect();
    const scale =
      style.transform === "none" ? 1 : new DOMMatrix(style.transform).a;
    return {
      height: bounds.height,
      font: style.fontFamily,
      size: parseFloat(style.fontSize) * scale,
      center: rect.top + rect.height / 2 - bounds.top,
      innerOutline: style.outlineStyle,
      shadow: style.boxShadow,
      radius: style.borderRadius,
      border: row.borderColor,
      outline: row.outlineStyle,
      color: row.outlineColor,
      rightGap: bounds.right - rect.right,
    };
  });

for (const width of [1280, 390]) {
  for (const theme of ["light", "dark"] as const) {
    test(`Readable link stays compact at ${width}px in ${theme}`, async ({
      page,
    }) => {
      await page.setViewportSize({ width, height: 960 });
      await page.emulateMedia({ colorScheme: theme });
      // Give the existing Landing page fixture an owner handle and a long slug.
      await page.addInitScript(
        ({ artifactId, slug }) => {
          const real = window.fetch.bind(window);
          window.fetch = async (input, init) => {
            const response = await real(input, init);
            const url = input instanceof Request ? input.url : String(input);
            if (
              new URL(url, location.href).pathname !==
                `/api/v1/artifacts/${artifactId}` ||
              !response.ok
            )
              return response;
            const artifact = await response.json();
            return Response.json({
              ...artifact,
              owner: { ...artifact.owner, handle: "leo" },
              slug,
            });
          };
        },
        { artifactId, slug },
      );
      await page.goto(
        `/a/${artifactId}?panel=open&tab=share&flags=artifacts.slug_urls`,
      );
      await page.getByRole("button", { name: /Manage access/ }).click();
      const card = page
        .locator(".oa-share")
        .getByText("Readable link", { exact: true })
        .locator("..");
      const button = (name: string) =>
        card.getByRole("button", { name, exact: true });
      const field = card.getByRole("textbox", { name: "Readable link slug" });
      const shot = async (name: string) => {
        const dir = process.env.READABLE_LINK_SHOTS;
        if (!dir) return;
        await page.mouse.move(0, 0);
        await card.scrollIntoViewIfNeeded();
        await card.screenshot({
          path: `${dir}/${width}-${theme}-${name}.png`,
          animations: "disabled",
          caret: "initial",
        });
        await page.screenshot({
          path: `${dir}/${width}-${theme}-${name}-page.png`,
          animations: "disabled",
          caret: "initial",
        });
      };
      const path = card.getByTitle(`/@leo/${slug}`);
      await expect(path).toBeVisible();
      const read = await metrics(path);
      await shot("read");
      await button("Edit").click();
      await expect(field).toBeFocused();
      await expect(field).toHaveValue(slug);
      const focused = await metrics(field);
      const prefix = await metrics(card.getByText("/@leo/", { exact: true }));
      await shot("focused");
      await field.blur();
      await expect(field).not.toBeFocused();
      const blurred = await metrics(field);
      await shot("unfocused");
      await field.fill("invalid--link");
      await field.press("Enter");
      await expect(field).toHaveAttribute("aria-invalid", "true");
      await expect(field).toBeFocused();
      const invalid = await metrics(field);
      await shot("error");
      await field.blur();
      await shot("error-blur");
      const invalidBlurred = await metrics(field);
      expect(read.size).toBe(11.5);
      expect(read.height).toBe(36);
      expect(prefix.font).toBe(read.font);
      expect(prefix.size).toBe(read.size);
      if (width === 390) await expect(field).toHaveCSS("font-size", "16px");
      for (const state of [focused, blurred, invalid, invalidBlurred]) {
        expect(state.height).toBe(read.height);
        expect(state.font).toBe(prefix.font);
        expect(state.size).toBeCloseTo(prefix.size);
        expect(state.center).toBeCloseTo(prefix.center, 1);
        expect(state.rightGap).toBeCloseTo(1, 1);
        expect(state.innerOutline).toBe("none");
        expect(state.shadow).toBe("none");
        expect(state.radius).toBe("0px");
      }
      expect(focused.outline).toBe("solid");
      expect(blurred.outline).toBe("none");
      expect(blurred.border).toBe(read.border);
      expect(invalid.outline).toBe("solid");
      expect(invalid.color).not.toBe(focused.color);
      expect(invalidBlurred.outline).toBe("none");
      expect(invalidBlurred.border).toBe(invalid.color);
      await field.fill(slug);
      await expect(field).toHaveAttribute("aria-invalid", "false");
      await field.press("Enter");
      await expect(path).toBeVisible();
    });
  }
}
