// #4189: Playwright regression tests proving direct navigation to /f/:folderId
// never flashes "Page not found" while /api/v1/me is still in-flight, and flag-gated
// routes (/memory) still fail closed to "Page not found" once /api/v1/me resolves false.
import { DEFAULT_RUNTIME_FLAGS, R } from "@oa/shared";
import { createHandlers } from "@oa/shared/mocks";
import { expect, type Page, test } from "@playwright/test";
import { getResponse } from "msw";

const FOLDER_ID = "FldQ4Launch00001";

async function installNotFoundObserver(page: Page) {
  await page.addInitScript(() => {
    const win = window as unknown as { __oaSawNotFound?: boolean };
    win.__oaSawNotFound = false;
    const scan = () => {
      if (document.body?.textContent?.includes("Page not found")) {
        win.__oaSawNotFound = true;
      }
    };
    const start = () => {
      scan();
      const target = document.documentElement ?? document;
      new MutationObserver(scan).observe(target, {
        childList: true,
        subtree: true,
        characterData: true,
      });
    };
    if (document.readyState === "loading") {
      document.addEventListener("DOMContentLoaded", start, { once: true });
    } else {
      start();
    }
  });
}

async function mockApiWithDeferredMe(page: Page, authed: boolean) {
  const handlers = createHandlers({
    seedFolders: true,
    flags: { ...DEFAULT_RUNTIME_FLAGS },
  });
  let markMeRequested!: () => void;
  const meRequested = new Promise<void>((resolve) => {
    markMeRequested = resolve;
  });
  let releaseMe!: () => void;
  const meGate = new Promise<void>((resolve) => {
    releaseMe = resolve;
  });
  const folderRequests: string[] = [];

  await page.route("**/api/v1/**", async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname.includes("/folders")) {
      folderRequests.push(url.pathname);
    }
    if (url.pathname === R.me) {
      markMeRequested();
      await meGate;
      if (!authed) {
        return route.fulfill({
          status: 401,
          contentType: "application/json",
          body: JSON.stringify({
            error: { code: "unauthorized", message: "Sign in required" },
          }),
        });
      }
    }
    const response = await getResponse(
      handlers,
      new Request(url, {
        method: route.request().method(),
        headers: {
          ...route.request().headers(),
          Authorization: "Bearer mock",
        },
        body: route.request().postData() ?? undefined,
      }),
    );
    return route.fulfill({
      status: response?.status ?? 404,
      contentType: response?.headers.get("content-type") ?? "application/json",
      body: (await response?.text()) ?? "",
    });
  });

  return {
    meRequested,
    releaseMe,
    folderRequests,
  };
}

test("/f/:folderId never flashes Page not found while /api/v1/me is pending", async ({
  page,
}) => {
  await installNotFoundObserver(page);
  const { meRequested, releaseMe, folderRequests } =
    await mockApiWithDeferredMe(page, true);

  await page.goto(`/f/${FOLDER_ID}?mock=off`, {
    waitUntil: "domcontentloaded",
  });
  await meRequested;

  // App shell is mounted while /api/v1/me is still in-flight: must NOT flash 404
  // and must NOT fire folder API calls before auth resolves.
  await expect(page.locator("#oa-main")).toBeVisible();
  await expect(
    page.getByRole("heading", { level: 1, name: "Page not found" }),
  ).toHaveCount(0);
  expect(folderRequests).toEqual([]);
  expect(
    await page.evaluate(
      () =>
        (window as unknown as { __oaSawNotFound?: boolean }).__oaSawNotFound,
    ),
  ).toBe(false);

  releaseMe();

  await expect(
    page.getByRole("heading", { level: 1, name: "Q4 Launch" }),
  ).toBeVisible();
  expect(
    await page.evaluate(
      () =>
        (window as unknown as { __oaSawNotFound?: boolean }).__oaSawNotFound,
    ),
  ).toBe(false);
});

test("/memory fails closed to Page not found once /api/v1/me resolves with 401", async ({
  page,
}) => {
  await installNotFoundObserver(page);
  const { meRequested, releaseMe, folderRequests } =
    await mockApiWithDeferredMe(page, false);

  await page.goto("/memory?mock=off", {
    waitUntil: "domcontentloaded",
  });
  await meRequested;

  // Still loading: no premature 404 yet.
  await expect(page.locator("#oa-main")).toBeVisible();
  await expect(
    page.getByRole("heading", { level: 1, name: "Page not found" }),
  ).toHaveCount(0);
  expect(folderRequests).toEqual([]);

  releaseMe();

  await expect(
    page.getByRole("heading", { level: 1, name: "Page not found" }),
  ).toBeVisible();
  await expect(
    page.getByRole("heading", {
      level: 1,
      name: "Teach your agents how you like to work",
    }),
  ).toHaveCount(0);
});
