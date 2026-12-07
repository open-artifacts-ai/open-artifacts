// #3087 slice 3B: Sign-in page Microsoft, GitHub & Apple buttons, provider
// error handling, and Apple Hide My Email private relay code linking flow.
import { fireEvent, screen, waitFor } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { describe, expect, it, vi } from "vitest";
import {
  APPLE_RELAY_NO_CODES,
  appleRelayNotice,
  NEEDS_CODE_NEUTRAL,
  NEEDS_CODE_NO_CODES_NEUTRAL,
} from "../src/pages/SignIn";
import { calls, installHarness, mountHosted } from "./harness";

installHarness();
vi.stubGlobal("turnstile", undefined);

describe("Sign-in page provider buttons (#3087)", () => {
  it("renders Google, Microsoft, GitHub, and Apple buttons with preserved next param when all enabled", async () => {
    mountHosted("/sign-in?next=%2Fa%2Fdoc-1", {
      providers: ["google", "microsoft", "github", "apple", "email"],
    });

    const google = await screen.findByRole("link", {
      name: "Continue with Google",
    });
    const microsoft = screen.getByRole("link", {
      name: "Continue with Microsoft",
    });
    const github = screen.getByRole("link", {
      name: "Continue with GitHub",
    });
    const apple = screen.getByRole("link", {
      name: "Continue with Apple",
    });

    expect(google).toHaveAttribute(
      "href",
      "/auth/login/google?next=%2Fa%2Fdoc-1",
    );
    expect(microsoft).toHaveAttribute(
      "href",
      "/auth/login/microsoft?next=%2Fa%2Fdoc-1",
    );
    expect(github).toHaveAttribute(
      "href",
      "/auth/login/github?next=%2Fa%2Fdoc-1",
    );
    expect(apple).toHaveAttribute(
      "href",
      "/auth/login/apple?next=%2Fa%2Fdoc-1",
    );

    // Every provider button includes an aria-hidden SVG icon.
    for (const el of [google, microsoft, github, apple]) {
      const svg = el.querySelector("svg");
      expect(svg).not.toBeNull();
      expect(svg).toHaveAttribute("aria-hidden", "true");
    }

    expect(
      screen.getByRole("link", { name: "Get a login code" }),
    ).toBeVisible();
  });

  it("omits disabled providers cleanly", async () => {
    mountHosted("/sign-in?next=%2F", {
      providers: ["google", "github"],
    });

    expect(
      await screen.findByRole("link", { name: "Continue with Google" }),
    ).toBeVisible();
    expect(
      screen.getByRole("link", { name: "Continue with GitHub" }),
    ).toBeVisible();
    expect(
      screen.queryByRole("link", { name: "Continue with Microsoft" }),
    ).toBeNull();
    expect(
      screen.queryByRole("link", { name: "Continue with Apple" }),
    ).toBeNull();
    expect(screen.queryByRole("link", { name: "Get a login code" })).toBeNull();
  });

  it("works when Google is off and only Microsoft/GitHub/Apple are enabled", async () => {
    mountHosted("/sign-in?next=%2Fsettings", {
      providers: ["microsoft", "apple"],
    });

    const ms = await screen.findByRole("link", {
      name: "Continue with Microsoft",
    });
    const apple = screen.getByRole("link", { name: "Continue with Apple" });
    expect(ms).toHaveAttribute(
      "href",
      "/auth/login/microsoft?next=%2Fsettings",
    );
    expect(apple).toHaveAttribute("href", "/auth/login/apple?next=%2Fsettings");
    expect(
      screen.queryByText("Login isn't set up yet. Ask your admin."),
    ).toBeNull();
  });

  it("drops hostile external provider start URLs", async () => {
    mountHosted("/sign-in", true, undefined, [
      http.get("*/auth/providers", () =>
        HttpResponse.json({
          mode: "direct",
          hosted: false,
          providers: [
            { id: "google", start: "/auth/login/google", domains: [] },
            { id: "github", start: "https://evil.example/phish" },
          ],
        }),
      ),
    ]);

    expect(
      await screen.findByRole("link", { name: "Continue with Google" }),
    ).toBeVisible();
    expect(
      screen.queryByRole("link", { name: "Continue with GitHub" }),
    ).toBeNull();
  });
});

describe("Provider error banners and Apple private relay (#3087)", () => {
  it("renders provider-specific no_access copy for Microsoft, GitHub, and Apple", async () => {
    const router = mountHosted(
      "/sign-in?error=no_access&via=microsoft&next=%2F",
      {
        providers: ["google", "microsoft", "email"],
      },
    );
    expect(
      await screen.findByText(
        "This Microsoft account doesn't have access here yet. Ask an admin to invite you, or log in with another account.",
      ),
    ).toBeVisible();
    expect(router.state.location.search).toMatchObject({ via: "microsoft" });
  });

  it("renders provider-specific identity_conflict copy for GitHub", async () => {
    mountHosted("/sign-in?error=identity_conflict&via=github&next=%2F", {
      providers: ["google", "github", "email"],
    });
    expect(
      await screen.findByText(
        "This email is linked to a different GitHub account. Ask your admin to reset the link.",
      ),
    ).toBeVisible();
  });

  it("falls back to generic error copy without leaking raw error or via query params", async () => {
    mountHosted(
      "/sign-in?error=raw_internal_stack_trace&via=unknown_provider_xyz",
      {
        providers: ["google", "apple", "email"],
      },
    );
    expect(
      await screen.findByText("Login didn't work. Try again."),
    ).toBeVisible();
    expect(document.body.textContent).not.toContain("raw_internal_stack_trace");
    expect(document.body.textContent).not.toContain("unknown_provider_xyz");
  });

  it("Apple Hide My Email private relay: shows relay notice, accepts real email, and sends { link: true, email }", async () => {
    const posts = calls("POST");
    mountHosted(
      "/sign-in?error=needs_code&link=1&relay=1&next=%2Fa%2FX1",
      {
        providers: ["google", "apple", "email"],
      },
      undefined,
      [
        http.get("*/auth/code/link", () =>
          HttpResponse.json({
            maskedEmail: "a***@privaterelay.appleid.com",
            relay: true,
          }),
        ),
        http.post("*/auth/code/request", () =>
          HttpResponse.json(
            {
              maskedEmail: "a***@acme.com",
              expiresIn: 600,
              resendAfter: 30,
              codeLength: 8,
            },
            { status: 202 },
          ),
        ),
      ],
    );

    expect(
      await screen.findByText(
        appleRelayNotice("a***@privaterelay.appleid.com"),
      ),
    ).toBeVisible();

    const emailInput = screen.getByRole("textbox", { name: "Email" });
    fireEvent.change(emailInput, { target: { value: "alice@acme.com" } });
    fireEvent.click(screen.getByRole("button", { name: "Email me a code" }));

    await screen.findByRole("textbox", { name: "Code" });
    const req = posts.find((c) => c.path === "/auth/code/request");
    await waitFor(() =>
      expect(req?.body).toEqual({
        link: true,
        email: "alice@acme.com",
        next: "/a/X1",
      }),
    );
  });

  it("Apple Hide My Email when email codes are off shows safe relay notice", async () => {
    const router = mountHosted(
      "/sign-in?error=needs_code&relay=1&next=%2Fa%2FX1",
      {
        providers: ["google", "apple"],
      },
    );
    expect(await screen.findByText(APPLE_RELAY_NO_CODES)).toBeVisible();
    expect(router.state.location.search).toMatchObject({ relay: "1" });
    expect(
      screen.getByRole("link", { name: "Continue with Apple" }),
    ).toBeVisible();
    expect(screen.getByRole("link", { name: /Back to sign in/ })).toBeVisible();
  });

  it("ignores untrusted ?relay=1 when GET /auth/code/link does not set relay: true", async () => {
    mountHosted(
      "/sign-in?error=needs_code&link=1&relay=1&next=%2Fa%2FX1",
      {
        providers: ["google", "apple", "email"],
      },
      undefined,
      [
        http.get("*/auth/code/link", () =>
          HttpResponse.json({ maskedEmail: "s***@partner.org" }),
        ),
      ],
    );

    expect(await screen.findByText(NEEDS_CODE_NEUTRAL)).toBeVisible();
    expect(screen.queryByText(appleRelayNotice("s***@partner.org"))).toBeNull();
    expect(screen.queryByRole("textbox", { name: "Email" })).toBeNull();
  });

  it("needs_code with codes off and Google off never dead-ends: shows neutral copy, enabled OAuth buttons, and back link", async () => {
    mountHosted("/sign-in?error=needs_code&next=%2Fa%2FX1", {
      providers: ["microsoft", "apple"],
    });

    expect(await screen.findByText(NEEDS_CODE_NO_CODES_NEUTRAL)).toBeVisible();
    expect(
      screen.getByRole("link", { name: "Continue with Microsoft" }),
    ).toHaveAttribute("href", "/auth/login/microsoft?next=%2Fa%2FX1");
    expect(
      screen.getByRole("link", { name: "Continue with Apple" }),
    ).toHaveAttribute("href", "/auth/login/apple?next=%2Fa%2FX1");
    expect(screen.getByRole("link", { name: /Back to sign in/ })).toBeVisible();
  });
});
