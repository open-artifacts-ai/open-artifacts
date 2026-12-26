// #5958: v10 named invite and full no-access screens (DoR dq3Yp4PywsnN2wrB v8).
// Covers hosted and self-hosted modes, desktop (1280px) and phone (390px),
// light and dark themes, and reduced-motion.
import { expect, type Page, test } from "@playwright/test";

type Mode = "hosted" | "self-hosted";

async function mockAuth(
  page: Page,
  opts: {
    mode: Mode;
    invite?:
      | {
          status: "active";
          inviter: string;
          workspace: string;
          maskedEmail: string;
          methods: ("google" | "email")[];
        }
      | { status: "expired"; workspace: string }
      | null;
    refused?: { email?: string } | null;
  },
) {
  await page.addInitScript((cfg) => {
    const origFetch = window.fetch.bind(window);
    window.fetch = (input, init) => {
      const url = new URL(
        String(input instanceof Request ? input.url : input),
        window.location.origin,
      );
      if (url.pathname === "/auth/providers") {
        return Promise.resolve(
          Response.json(
            cfg.mode === "hosted"
              ? {
                  mode: "direct",
                  hosted: true,
                  providers: [
                    {
                      id: "google",
                      start: "/auth/login/google",
                      domains: ["acme.com"],
                    },
                    { id: "email", domainCodes: true, guests: true },
                  ],
                }
              : {
                  mode: "access",
                  hosted: false,
                  providers: [{ id: "access", start: "/auth/login" }],
                },
          ),
        );
      }
      if (url.pathname === "/api/v1/me") {
        return Promise.resolve(
          new Response(JSON.stringify({ error: "unauthenticated" }), {
            status: 401,
            headers: { "content-type": "application/json" },
          }),
        );
      }
      if (url.pathname === "/auth/invite") {
        if (!cfg.invite)
          return Promise.resolve(new Response(null, { status: 404 }));
        return Promise.resolve(Response.json(cfg.invite));
      }
      if (url.pathname === "/auth/refused") {
        if (!cfg.refused)
          return Promise.resolve(new Response(null, { status: 404 }));
        return Promise.resolve(Response.json(cfg.refused));
      }
      if (url.pathname === "/auth/code/request") {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              maskedEmail: "d***@acme.com",
              codeLength: 8,
              resendAfter: 30,
              expiresIn: 600,
            }),
            { status: 202, headers: { "content-type": "application/json" } },
          ),
        );
      }
      return origFetch(input, init);
    };
  }, opts);
}

for (const colorScheme of ["light", "dark"] as const) {
  for (const [width, height] of [
    [1280, 820],
    [390, 844],
  ] as const) {
    test(`named invite screen renders and fits at ${width}px ${colorScheme}`, async ({
      page,
    }) => {
      await page.emulateMedia({ colorScheme, reducedMotion: "reduce" });
      await page.setViewportSize({ width, height });
      await mockAuth(page, {
        mode: "hosted",
        invite: {
          status: "active",
          inviter: "Maya Chen",
          workspace: "Acme",
          maskedEmail: "d***@acme.com",
          methods: ["google", "email"],
        },
      });
      await page.goto("/sign-in?invite=u1.sig");
      await expect(
        page.getByRole("heading", { name: "Maya Chen invited you to Acme" }),
      ).toBeVisible();
      await expect(
        page.getByText(
          "Join the pages, decisions and notes Acme shares with its agents.",
        ),
      ).toBeVisible();
      const google = page.getByRole("link", { name: "Join with Google" });
      const email = page.getByRole("button", { name: "Email me a code" });
      await expect(google).toBeVisible();
      await expect(email).toBeVisible();
      expect((await google.boundingBox())?.height ?? 0).toBeGreaterThanOrEqual(
        48,
      );
      expect((await email.boundingBox())?.height ?? 0).toBeGreaterThanOrEqual(
        48,
      );
      await expect(
        page.locator("body").evaluate((el) => el.scrollWidth),
      ).resolves.toBeLessThanOrEqual(width);

      // Clicking "Email me a code" enters the code step cleanly.
      await email.click();
      await expect(
        page.getByRole("heading", { name: "Check your email" }),
      ).toBeVisible();
      await expect(
        page.getByRole("textbox", { name: "Code", exact: true }),
      ).toBeVisible();
    });

    for (const mode of ["hosted", "self-hosted"] as const) {
      test(`full no-access screen renders in ${mode} mode at ${width}px ${colorScheme}`, async ({
        page,
      }) => {
        await page.emulateMedia({ colorScheme, reducedMotion: "reduce" });
        await page.setViewportSize({ width, height });
        await mockAuth(page, {
          mode,
          refused: { email: "maya@gmail.com" },
        });
        await page.goto(
          mode === "hosted"
            ? "/sign-in?error=no_access&via=google"
            : "/no-access",
        );
        await expect(
          page.getByRole("heading", { name: /This account can't open/ }),
        ).toBeVisible();
        await expect(page.getByText("maya@gmail.com")).toBeVisible();
        const action = page.getByRole("link", { name: "Try another account" });
        await expect(action).toBeVisible();
        expect(
          (await action.boundingBox())?.height ?? 0,
        ).toBeGreaterThanOrEqual(48);
        await expect(page.locator(".oa-auth .tiles.quiet")).toBeVisible();
        await expect(page.locator(".oa-auth .big")).toBeVisible();
        await expect(
          page.locator("body").evaluate((el) => el.scrollWidth),
        ).resolves.toBeLessThanOrEqual(width);
      });
    }
  }
}

test("expired invite renders the expired split screen", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 820 });
  await mockAuth(page, {
    mode: "hosted",
    invite: { status: "expired", workspace: "Acme" },
  });
  await page.goto("/sign-in?invite=u1.old");
  await expect(
    page.getByRole("heading", { name: "This invite has expired" }),
  ).toBeVisible();
  await expect(
    page.getByText("Ask whoever invited you to Acme to send a new one."),
  ).toBeVisible();
  await expect(
    page.getByRole("link", { name: "Log in with another account" }),
  ).toBeVisible();
});

test("flag off (404) falls back to existing sign-in and no-access views", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 820 });
  await mockAuth(page, { mode: "hosted", invite: null, refused: null });
  await page.goto("/sign-in?invite=u1.sig");
  await expect(
    page.getByRole("link", { name: "Continue with Google" }),
  ).toBeVisible();
  await page.goto("/sign-in?error=no_access&via=google");
  await expect(page.getByRole("alert")).toContainText(
    "This Google account doesn't have access here yet.",
  );
});
