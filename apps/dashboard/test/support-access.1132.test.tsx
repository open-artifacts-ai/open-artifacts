// @vitest-environment jsdom
// open-artifacts-cloud#1132: Account > Profile Support access card & top
// read-only impersonation banner (DoR J9yzBFEWY1qt38YW v1).
import {
  ADMIN_SUPPORT_ACCESS_FLAG,
  DEFAULT_RUNTIME_FLAGS,
  type Me,
  R,
  type SupportAccessStatus,
} from "@oa/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ImpersonationBanner } from "../src/layout/ImpersonationBanner";
import { SupportAccessCard } from "../src/settings/SupportAccessCard";

function makeMe(
  over: {
    hosted?: boolean;
    flagOn?: boolean;
    role?: "owner" | "admin" | "member" | "guest";
    impersonatedBy?: { operator: string; expiresAt: string };
  } = {},
): Me {
  const imp = over.impersonatedBy;
  return {
    user: {
      id: "u1",
      email: "dana@northstar.co",
      name: "Dana Reyes",
      role: over.role ?? "owner",
      lastSeenAt: null,
    },
    instance: {
      name: "Northstar",
      defaultVisibility: "private",
      appUrl: "https://northstar.open-artifacts.app",
      mcpUrl: "https://northstar.open-artifacts.app/mcp",
      emailEnabled: true,
      plan: "paid",
      docs: "on",
      update: null,
      features: [],
      hosted: over.hosted ?? true,
      tier: "team",
      signIn: { mode: "direct", providers: ["google"] },
    },
    displayName: "Dana Reyes",
    handle: "dana",
    suggestedName: null,
    needsDisplayName: false,
    commentEmail: true,
    nameHiddenAs: null,
    flags: {
      ...DEFAULT_RUNTIME_FLAGS,
      [ADMIN_SUPPORT_ACCESS_FLAG]: over.flagOn ?? true,
    },
    inbox: { needsYou: 0, unreadUpdates: 0, openDecisions: 0 },
    auth: {
      method: imp ? "support_impersonation" : "google",
      readOnly: Boolean(imp),
      cap: null,
      expiresAt: imp ? imp.expiresAt : null,
      ...(imp ? { impersonatedBy: imp } : {}),
    },
    canConnect: !imp,
    busOn: !imp,
  };
}

function renderWithQuery(
  ui: React.ReactNode,
  me: Me,
  fetchImpl?: typeof fetch,
) {
  if (fetchImpl) vi.stubGlobal("fetch", fetchImpl);
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  qc.setQueryData(["me"], me);
  return {
    qc,
    ...render(<QueryClientProvider client={qc}>{ui}</QueryClientProvider>),
  };
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("SupportAccessCard (DoR J9yzBFEWY1qt38YW v1)", () => {
  it("renders nothing when flag is OFF, when self-hosted, or for guests", () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);

    const off = renderWithQuery(
      <SupportAccessCard me={makeMe({ hosted: true, flagOn: false })} />,
      makeMe({ hosted: true, flagOn: false }),
    );
    expect(screen.queryByTestId("support-access-card")).toBeNull();
    off.unmount();

    const selfHosted = renderWithQuery(
      <SupportAccessCard me={makeMe({ hosted: false, flagOn: true })} />,
      makeMe({ hosted: false, flagOn: true }),
    );
    expect(screen.queryByTestId("support-access-card")).toBeNull();
    selfHosted.unmount();

    const guest = renderWithQuery(
      <SupportAccessCard
        me={makeMe({ hosted: true, flagOn: true, role: "guest" })}
      />,
      makeMe({ hosted: true, flagOn: true, role: "guest" }),
    );
    expect(screen.queryByTestId("support-access-card")).toBeNull();
    guest.unmount();

    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("walks through off -> confirm -> granted -> off with exact DoR copy and optimistic updates", async () => {
    let current: SupportAccessStatus = {
      state: "off",
      grantId: null,
      expiresAt: null,
      impersonationExpiresAt: null,
      lastViewedAt: null,
      lastDurationMinutes: null,
    };

    const fetchMock: typeof fetch = vi.fn(async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = (init?.method ?? "GET").toUpperCase();
      if (url.endsWith(R.meSupportAccess) && method === "GET") {
        return new Response(JSON.stringify(current), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.endsWith(R.meSupportAccess) && method === "POST") {
        current = {
          state: "granted",
          grantId: "g-1",
          expiresAt: "2026-12-26T14:00:00.000Z",
          impersonationExpiresAt: null,
          lastViewedAt: null,
          lastDurationMinutes: null,
        };
        return new Response(JSON.stringify(current), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.endsWith(R.meSupportAccess) && method === "DELETE") {
        current = {
          state: "off",
          grantId: null,
          expiresAt: null,
          impersonationExpiresAt: null,
          lastViewedAt: null,
          lastDurationMinutes: null,
        };
        return new Response(JSON.stringify(current), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response("{}", { status: 404 });
    });

    const me = makeMe();
    renderWithQuery(<SupportAccessCard me={me} />, me, fetchMock);

    // State 1: off
    expect(await screen.findByText("Support access")).toBeTruthy();
    expect(
      screen.getByText(
        "Let Open Artifacts support view your account, read-only, to help with a problem.",
      ),
    ).toBeTruthy();
    expect(
      screen.getByText(
        "Support cannot change, share, delete or download anything, or see your sign-in or billing settings.",
      ),
    ).toBeTruthy();

    // State 2: confirm
    fireEvent.click(
      screen.getByRole("button", { name: "Allow support access" }),
    );
    expect(
      screen.getByText(
        "Allow support to view your account once? They will see what you see, including page contents, for up to 30 minutes.",
      ),
    ).toBeTruthy();
    expect(
      screen.getByText(
        "Unused access expires in 24 hours. You can revoke it at any time.",
      ),
    ).toBeTruthy();

    // State 3: granted
    fireEvent.click(screen.getByRole("button", { name: "Allow once" }));
    await waitFor(() => {
      expect(
        screen.getByText(
          "Support access is allowed until 26 Dec, 14:00 UTC. Not used yet.",
        ),
      ).toBeTruthy();
    });

    // Revoke -> off
    fireEvent.click(screen.getByRole("button", { name: "Revoke" }));
    await waitFor(() => {
      expect(
        screen.getByRole("button", { name: "Allow support access" }),
      ).toBeTruthy();
    });
  });

  it("renders live state countdown and transitions to used on End access", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-25T14:15:28.000Z"));

    let current: SupportAccessStatus = {
      state: "live",
      grantId: "g-live",
      expiresAt: "2026-12-26T14:00:00.000Z",
      impersonationExpiresAt: "2026-12-25T14:30:00.000Z",
      lastViewedAt: "2026-12-25T14:02:00.000Z",
      lastDurationMinutes: null,
    };

    const fetchMock: typeof fetch = vi.fn(async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = (init?.method ?? "GET").toUpperCase();
      if (url.endsWith(R.meSupportAccess) && method === "GET") {
        return new Response(JSON.stringify(current), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.endsWith(R.meSupportAccess) && method === "DELETE") {
        current = {
          state: "used",
          grantId: "g-live",
          expiresAt: "2026-12-26T14:00:00.000Z",
          impersonationExpiresAt: null,
          lastViewedAt: "2026-12-25T14:02:00.000Z",
          lastDurationMinutes: 12,
        };
        return new Response(JSON.stringify(current), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response("{}", { status: 404 });
    });

    const me = makeMe();
    renderWithQuery(<SupportAccessCard me={me} />, me, fetchMock);

    await waitFor(() => {
      expect(
        screen.getByText("Support is viewing your account now. Ends in 14:32."),
      ).toBeTruthy();
    });

    fireEvent.click(screen.getByRole("button", { name: "End access" }));
    await waitFor(() => {
      expect(
        screen.getByText(
          "Support viewed your account on 25 Dec, 14:02 UTC for 12 minutes. Access has ended.",
        ),
      ).toBeTruthy();
    });
  });

  it("rolls back optimistic grant and shows an error notice on server refusal", async () => {
    const offStatus: SupportAccessStatus = {
      state: "off",
      grantId: null,
      expiresAt: null,
      impersonationExpiresAt: null,
      lastViewedAt: null,
      lastDurationMinutes: null,
    };
    const fetchMock: typeof fetch = vi.fn(async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = (init?.method ?? "GET").toUpperCase();
      if (url.endsWith(R.meSupportAccess) && method === "GET") {
        return new Response(JSON.stringify(offStatus), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.endsWith(R.meSupportAccess) && method === "POST") {
        return new Response(
          JSON.stringify({
            error: {
              code: "internal",
              message: "Service temporarily unavailable",
            },
          }),
          { status: 503, headers: { "content-type": "application/json" } },
        );
      }
      return new Response("{}", { status: 404 });
    });

    const me = makeMe();
    renderWithQuery(<SupportAccessCard me={me} />, me, fetchMock);

    fireEvent.click(
      await screen.findByRole("button", { name: "Allow support access" }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Allow once" }));

    await waitFor(() => {
      expect(screen.getByText("Service temporarily unavailable")).toBeTruthy();
      expect(
        screen.getByRole("button", { name: "Allow support access" }),
      ).toBeTruthy();
    });
  });

  it("renders live state with countdown and dimmed disabled End access during read-only impersonation without calling the blocked status endpoint", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-25T14:15:28.000Z"));
    const fetchSpy = vi.fn();
    const me = makeMe({
      impersonatedBy: {
        operator: "leo@open-artifacts.app",
        expiresAt: "2026-12-25T14:30:00.000Z",
      },
    });
    renderWithQuery(<SupportAccessCard me={me} />, me, fetchSpy);
    expect(
      screen.getByText("Support is viewing your account now. Ends in 14:32."),
    ).toBeTruthy();
    const btn = screen.getByRole("button", {
      name: "End access",
    }) as HTMLButtonElement;
    expect(btn.disabled).toBe(true);
    expect(btn.getAttribute("data-ro")).toBe("true");
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe("ImpersonationBanner (DoR J9yzBFEWY1qt38YW v1)", () => {
  it("renders nothing when not impersonated, when self-hosted, or when flag is OFF", () => {
    const a = renderWithQuery(<ImpersonationBanner me={makeMe()} />, makeMe());
    expect(screen.queryByTestId("impersonation-banner")).toBeNull();
    a.unmount();

    const imp = {
      operator: "leo@open-artifacts.app",
      expiresAt: "2026-12-25T14:30:00.000Z",
    };
    const b = renderWithQuery(
      <ImpersonationBanner
        me={makeMe({ hosted: false, impersonatedBy: imp })}
      />,
      makeMe({ hosted: false, impersonatedBy: imp }),
    );
    expect(screen.queryByTestId("impersonation-banner")).toBeNull();
    b.unmount();

    const c = renderWithQuery(
      <ImpersonationBanner
        me={makeMe({ flagOn: false, impersonatedBy: imp })}
      />,
      makeMe({ flagOn: false, impersonatedBy: imp }),
    );
    expect(screen.queryByTestId("impersonation-banner")).toBeNull();
    c.unmount();
  });

  it("renders exact DoR warning banner copy, countdown, and calls exit endpoint", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-25T14:15:28.000Z"));

    const calls: Array<{ url: string; method: string }> = [];
    const fetchMock: typeof fetch = vi.fn(async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = (init?.method ?? "GET").toUpperCase();
      calls.push({ url, method });
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });

    const me = makeMe({
      impersonatedBy: {
        operator: "leo@open-artifacts.app",
        expiresAt: "2026-12-25T14:30:00.000Z",
      },
    });
    renderWithQuery(<ImpersonationBanner me={me} />, me, fetchMock);

    const banner = screen.getByTestId("impersonation-banner");
    expect(banner.getAttribute("role")).toBe("status");
    expect(
      screen.getByText("Viewing as dana@northstar.co (read-only)"),
    ).toBeTruthy();
    expect(screen.getByText("· Ends in 14:32 ·")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Exit" }));
    await waitFor(() => {
      expect(
        calls.some(
          (c) => c.url.endsWith(R.supportAccessExit) && c.method === "POST",
        ),
      ).toBe(true);
    });
  });
});
