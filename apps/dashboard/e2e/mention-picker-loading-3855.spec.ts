// #3855: typing @Prod while the agent list fetch is still in flight must show
// a loading state and NEVER flash "No one called \"Prod\" here" before Product
// arrives; "No one called" appears only after the fresh list has settled with
// no matches. Verified at 1280px and 390px, in light and dark themes.
import { expect, type Page, test } from "@playwright/test";

const ID = "Cd5fGhJkLm6nPqRs";

type HarnessWindow = Window & {
  __agentsDeferred?: {
    holdNext: () => void;
    releaseAll: () => void;
    pendingCount: () => number;
    fetchCount: () => number;
    candidatesCount: () => number;
  };
};

async function installDeferredAgents(page: Page) {
  await page.addInitScript(
    ([id]) => {
      const real = window.fetch.bind(window);
      const agents = [
        {
          key: "role:r1:product",
          name: "Product",
          online: true,
          state: "online",
          product: "Claude Code",
          machine: "MacBook",
        },
      ];
      let hold = true;
      let fetchCount = 0;
      let candidatesCount = 0;
      const waiters: Array<() => void> = [];

      (window as HarnessWindow).__agentsDeferred = {
        holdNext: () => {
          hold = true;
        },
        releaseAll: () => {
          hold = false;
          while (waiters.length > 0) {
            const resolve = waiters.shift();
            resolve?.();
          }
        },
        pendingCount: () => waiters.length,
        fetchCount: () => fetchCount,
        candidatesCount: () => candidatesCount,
      };

      window.fetch = async (input, init) => {
        const url = input instanceof Request ? input.url : String(input);
        const path = new URL(url, location.href).pathname;
        const method =
          (input instanceof Request ? input.method : init?.method) ?? "GET";
        if (path === `/api/v1/artifacts/${id}/agents` && method === "GET") {
          fetchCount++;
          if (hold) {
            await new Promise<void>((resolve) => {
              waiters.push(resolve);
            });
          }
          return new Response(JSON.stringify(agents), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        if (
          path === `/api/v1/artifacts/${id}/mention-candidates` &&
          method === "POST"
        ) {
          candidatesCount++;
          return new Response(JSON.stringify({ items: [] }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        return real(input, init);
      };
    },
    [ID] as const,
  );
}

for (const { label, viewport, theme } of [
  {
    label: "1280px light",
    viewport: { width: 1280, height: 900 },
    theme: "light" as const,
  },
  {
    label: "1280px dark",
    viewport: { width: 1280, height: 900 },
    theme: "dark" as const,
  },
  {
    label: "390px light",
    viewport: { width: 390, height: 844 },
    theme: "light" as const,
  },
  {
    label: "390px dark",
    viewport: { width: 390, height: 844 },
    theme: "dark" as const,
  },
]) {
  test(`mention picker never flashes 'No one called' while /agents loads (${label})`, async ({
    page,
  }) => {
    await page.setViewportSize(viewport);
    await page.emulateMedia({ colorScheme: theme });
    await installDeferredAgents(page);

    await page.goto(`/a/${ID}?mock=agents`);
    await page.getByRole("button", { name: /^Comments/ }).click();

    const composer = page.getByRole("textbox", {
      name: "Comment on the whole page",
    });
    await expect(composer).toBeVisible();
    await composer.click();
    await page.keyboard.type("@Prod");

    // Wait until /agents is in flight AND /mention-candidates has settled with [].
    await page.waitForFunction(() => {
      const h = (window as HarnessWindow).__agentsDeferred;
      return (h?.pendingCount() ?? 0) > 0 && (h?.candidatesCount() ?? 0) > 0;
    });

    const loadingMenu = page.locator("[data-oa-picker-loading]");
    await expect(loadingMenu).toBeVisible();
    await expect(loadingMenu).toHaveAttribute("aria-busy", "true");
    await expect(loadingMenu).toHaveText("Loading…");
    await expect(page.getByText(/No one called/)).toHaveCount(0);

    // Menu must fit inside the viewport cleanly at both 1280px and 390px.
    const box = await loadingMenu.boundingBox();
    expect(box).not.toBeNull();
    if (box) {
      expect(box.x).toBeGreaterThanOrEqual(0);
      expect(box.x + box.width).toBeLessThanOrEqual(viewport.width + 1);
      expect(box.y).toBeGreaterThanOrEqual(0);
      expect(box.y + box.height).toBeLessThanOrEqual(viewport.height + 1);
    }

    // Resolve the deferred /agents fetch: Product appears, Loading… disappears.
    await page.evaluate(() => {
      (window as HarnessWindow).__agentsDeferred?.releaseAll();
    });
    const menu = page.getByRole("listbox");
    await expect(menu.getByRole("option", { name: /Product/ })).toBeVisible();
    await expect(page.getByText("Loading…")).toHaveCount(0);
    await expect(page.getByText(/No one called/)).toHaveCount(0);

    // Close picker, hold the next fresh /agents fetch (waitingForFreshAgents),
    // and type an unmatched query "@Nope": must show Loading… while in flight,
    // and show "No one called" ONLY after the fresh list settles.
    await page.keyboard.press("Escape");
    await expect(menu).toHaveCount(0);

    const prevCandidates = await page.evaluate(
      () => (window as HarnessWindow).__agentsDeferred?.candidatesCount() ?? 0,
    );
    await page.evaluate(() => {
      (window as HarnessWindow).__agentsDeferred?.holdNext();
    });

    await composer.fill("");
    await composer.click();
    await page.keyboard.type("@Nope");

    await page.waitForFunction((prev) => {
      const h = (window as HarnessWindow).__agentsDeferred;
      return (h?.pendingCount() ?? 0) > 0 && (h?.candidatesCount() ?? 0) > prev;
    }, prevCandidates);

    await expect(loadingMenu).toBeVisible();
    await expect(loadingMenu).toHaveText("Loading…");
    await expect(page.getByText(/No one called/)).toHaveCount(0);

    // Release the fresh /agents fetch: now "No one called \"Nope\" here" appears.
    await page.evaluate(() => {
      (window as HarnessWindow).__agentsDeferred?.releaseAll();
    });
    await expect(menu.getByText('No one called "Nope" here')).toBeVisible();
    await expect(page.getByText("Loading…")).toHaveCount(0);
  });
}
