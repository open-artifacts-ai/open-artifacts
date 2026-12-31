// #6135 Connected apps unified ON/OFF switch (DoR v4: WUhssHpRYUNTLneQ)
// Tests BOTH mcp.unified_memory=false (legacy UI preserved) and mcp.unified_memory=true
// (flat canonical grouping, serialized Undo-while-OFF-pending, atomic batch PATCH & rollback,
// internal bridge filtering, Antigravity icon, self-hosted vs hosted GitHub repo reads, capped users).
import {
  DEFAULT_RUNTIME_FLAGS,
  MCP_PATH,
  MCP_UNIFIED_MEMORY_FLAG,
  MEMORY_MCP_PATH,
  type Me,
  type OAuthClient,
  R,
} from "@oa/shared";
import { fixtures } from "@oa/shared/mocks";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { describe, expect, it } from "vitest";
import {
  CONNECTIONS_INTRO,
  CONNECTIONS_INTRO_UNIFIED,
} from "../src/settings/Agents";
import { installHarness, mount, mountHosted, server } from "./harness";

installHarness();

const BASE = fixtures.oauthClients[0] as OAuthClient;

function setFlags(opts: { unified: boolean; hosted?: boolean }) {
  server.use(
    http.get(`*${R.me}`, () =>
      HttpResponse.json({
        ...fixtures.me,
        instance: {
          ...fixtures.me.instance,
          hosted: opts.hosted ?? false,
        },
        flags: {
          ...DEFAULT_RUNTIME_FLAGS,
          [MCP_UNIFIED_MEMORY_FLAG]: opts.unified,
        },
      }),
    ),
  );
}

describe("#6135 Connected apps: flag OFF vs flag ON", () => {
  it("flag OFF (mcp.unified_memory=false): renders legacy Connected apps UI with filter bar, Revoke menu, and pre-#6135 intro", async () => {
    setFlags({ unified: false });
    mount("/settings/connections");
    expect(await screen.findByText(CONNECTIONS_INTRO)).toBeVisible();
    const card = await screen.findByRole("region", { name: "Connected apps" });
    expect(
      await within(card).findByRole("button", { name: /^All \(/ }),
    ).toBeVisible();
    expect(
      within(card).getByRole("button", { name: /^More for / }),
    ).toBeVisible();
    expect(
      within(card).queryByRole("switch", { name: /\(artifacts and memory\)/ }),
    ).toBeNull();
  });

  it("Codex R1 #1: groups ALL workspace + memory grants for the same canonical AI app into ONE row & ONE atomic toggle group", async () => {
    setFlags({ unified: true, hosted: true });
    const claudeGw1: OAuthClient = {
      ...BASE,
      grantId: "gw-claude-1",
      clientName: "Claude",
      clientVersion: undefined,
      label: undefined,
      resource: MCP_PATH,
      source: "gateway",
    };
    const claudeGw2: OAuthClient = {
      ...BASE,
      grantId: "gw-claude-2",
      clientName: "Claude",
      clientVersion: undefined,
      label: undefined,
      resource: MCP_PATH,
      source: "gateway",
    };
    const claudeMem: OAuthClient = {
      ...BASE,
      grantId: "g-claude-mem",
      clientName: "Claude Memory",
      clientVersion: undefined,
      label: undefined,
      resource: MEMORY_MCP_PATH,
    };
    const agy: OAuthClient = {
      ...BASE,
      grantId: "g-agy",
      clientName: "Google Antigravity",
      clientVersion: "0.1.0",
      label: undefined,
      resource: MCP_PATH,
    };
    const desktopBridge: OAuthClient = {
      ...BASE,
      grantId: "g-desktop",
      clientName: "Open Artifacts Desktop",
      label: undefined,
    };
    const memBridge: OAuthClient = {
      ...BASE,
      grantId: "g-mem-bridge",
      clientName: "Open Artifacts Memory 0.1.0",
      label: undefined,
      resource: MEMORY_MCP_PATH,
    };

    const requests: Array<{
      enabled: boolean;
      appKey?: string;
      grants?: Array<{ grantId: string; source?: string }>;
    }> = [];
    let state: OAuthClient[] = [
      claudeGw1,
      claudeGw2,
      claudeMem,
      agy,
      desktopBridge,
      memBridge,
    ];
    server.use(
      http.get(`*${R.oauthClients}`, () => HttpResponse.json(state)),
      http.patch(`*${R.oauthClients}`, async ({ request }) => {
        const body = (await request.json()) as {
          enabled: boolean;
          appKey?: string;
          grants?: Array<{ grantId: string; source?: string }>;
        };
        requests.push(body);
        const matches = (g: OAuthClient) =>
          body.appKey !== undefined
            ? ["gw-claude-1", "gw-claude-2", "g-claude-mem"].includes(g.grantId)
            : Boolean(body.grants?.some((ref) => ref.grantId === g.grantId));
        state = state.map((g) => {
          if (!matches(g)) return g;
          if (!body.enabled)
            return { ...g, disabledAt: "2026-12-31T06:00:00.000Z" };
          const { disabledAt: _, ...rest } = g;
          return rest;
        });
        return HttpResponse.json(state.filter(matches));
      }),
    );

    mount("/settings/connections");
    expect(await screen.findByText(CONNECTIONS_INTRO_UNIFIED)).toBeVisible();
    const card = await screen.findByRole("region", { name: "Connected apps" });
    await within(card).findByText("Claude");
    await within(card).findByText("Google Antigravity 0.1.0");

    // 2 Claude workspace grants + 1 Claude Memory grant collapse into ONE row; Antigravity is row 2; bridges excluded.
    expect(within(card).getAllByRole("listitem")).toHaveLength(2);
    expect(card.textContent).not.toContain("Open Artifacts Desktop");
    expect(card.textContent).not.toContain("Open Artifacts Memory");
    expect(within(card).queryByRole("button", { name: /^All/ })).toBeNull();
    expect(within(card).queryByRole("button", { name: /Revoke/i })).toBeNull();

    // Antigravity row renders the exact DoR v4 geometric SVG icon (not <img>).
    const agyRow = within(card)
      .getByText("Google Antigravity 0.1.0")
      .closest("li") as HTMLElement;
    expect(
      agyRow.querySelector("[data-face] svg path[d^='M12 3 4 20']"),
    ).not.toBeNull();

    // Toggling Claude OFF sends ONE constant-size PATCH /api/v1/oauth-clients with { enabled: false, appKey: "claude" }!
    const sw = within(card).getByRole("switch", {
      name: "Enable Claude (artifacts and memory)",
    });
    fireEvent.click(sw);
    await waitFor(() => expect(requests).toHaveLength(1));
    expect(requests[0]).toEqual({ enabled: false, appKey: "claude" });
    expect(sw).toHaveAttribute("aria-checked", "false");
  });

  it("Codex R3: toggling a 1,001-grant named gateway group sends { enabled, appKey } and toggles cleanly", async () => {
    setFlags({ unified: true, hosted: true });
    let state: OAuthClient[] = Array.from({ length: 1001 }, (_, i) => ({
      ...BASE,
      grantId: `gw-claude-${i}`,
      clientName: "Claude",
      clientVersion: undefined,
      label: undefined,
      source: "gateway" as const,
      resource: MCP_PATH,
    }));
    const seen: unknown[] = [];
    server.use(
      http.get(`*${R.oauthClients}`, () => HttpResponse.json(state)),
      http.patch(`*${R.oauthClients}`, async ({ request }) => {
        const body = (await request.json()) as {
          enabled: boolean;
          appKey?: string;
        };
        seen.push(body);
        state = state.map((g) => {
          if (!body.enabled)
            return { ...g, disabledAt: "2026-12-31T06:00:00.000Z" };
          const { disabledAt: _, ...rest } = g;
          return rest;
        });
        return HttpResponse.json(state);
      }),
    );

    mount("/settings/connections");
    const card = await screen.findByRole("region", { name: "Connected apps" });
    await within(card).findByText("Claude");
    expect(within(card).getAllByRole("listitem")).toHaveLength(1);

    const sw = within(card).getByRole("switch", {
      name: "Enable Claude (artifacts and memory)",
    });
    fireEvent.click(sw);
    await waitFor(() =>
      expect(seen).toEqual([{ enabled: false, appKey: "claude" }]),
    );
    expect(sw).toHaveAttribute("aria-checked", "false");
  });

  it("Codex R1 #2: serializes Undo clicked while OFF is still in-flight so server and switch ALWAYS end ON", async () => {
    setFlags({ unified: true, hosted: true });
    let state: OAuthClient[] = [
      {
        ...BASE,
        grantId: "g-claude-1",
        clientName: "Claude",
        clientVersion: undefined,
        label: undefined,
        resource: MCP_PATH,
      },
    ];
    let releaseOff: () => void = () => {};
    const offGate = new Promise<void>((r) => {
      releaseOff = r;
    });
    let inFlight = 0;
    let maxConcurrent = 0;
    const seenOrder: boolean[] = [];

    server.use(
      http.get(`*${R.oauthClients}`, () => HttpResponse.json(state)),
      http.patch(`*${R.oauthClients}`, async ({ request }) => {
        const body = (await request.json()) as {
          enabled: boolean;
          grants: Array<{ grantId: string }>;
        };
        inFlight++;
        maxConcurrent = Math.max(maxConcurrent, inFlight);
        seenOrder.push(body.enabled);
        try {
          if (body.enabled === false) {
            await offGate;
          }
          state = state.map((g) => {
            if (!body.enabled)
              return { ...g, disabledAt: "2026-12-31T06:00:00.000Z" };
            const { disabledAt: _, ...rest } = g;
            return rest;
          });
          return HttpResponse.json(state);
        } finally {
          inFlight--;
        }
      }),
    );

    mount("/settings/connections");
    const card = await screen.findByRole("region", { name: "Connected apps" });
    const sw = await within(card).findByRole("switch", {
      name: "Enable Claude (artifacts and memory)",
    });

    // 1. Click OFF -> OFF request starts and is HELD in flight.
    fireEvent.click(sw);
    await waitFor(() => expect(seenOrder).toEqual([false]));
    expect(sw).toHaveAttribute("aria-checked", "false");
    const toast = within(card).getByRole("status");

    // 2. Click Undo WHILE OFF IS STILL IN FLIGHT!
    fireEvent.click(within(toast).getByRole("button", { name: "Undo" }));
    // Optimistically back to ON immediately, and NO concurrent second request fired yet!
    expect(sw).toHaveAttribute("aria-checked", "true");
    expect(seenOrder).toEqual([false]);

    // 3. Release OFF -> queued ON runs strictly AFTER OFF completes!
    releaseOff();
    await waitFor(() => expect(seenOrder).toEqual([false, true]));
    expect(maxConcurrent).toBe(1);
    await waitFor(() => expect(state[0]?.disabledAt).toBeUndefined());
    expect(sw).toHaveAttribute("aria-checked", "true");
  });

  it("Codex R1 #2: atomic refusal on multi-grant app rolls back cleanly with visible alert and zero split state", async () => {
    setFlags({ unified: true, hosted: false });
    const g1: OAuthClient = {
      ...BASE,
      grantId: "g-1",
      clientName: "Claude Code",
      clientVersion: undefined,
      label: undefined,
      resource: MCP_PATH,
    };
    const g2: OAuthClient = {
      ...BASE,
      grantId: "g-2",
      clientName: "Claude Code Memory",
      clientVersion: undefined,
      label: undefined,
      resource: MEMORY_MCP_PATH,
    };
    server.use(
      http.get(`*${R.oauthClients}`, () => HttpResponse.json([g1, g2])),
      http.patch(`*${R.oauthClients}`, () =>
        HttpResponse.json(
          { error: { code: "not_found", message: "Second grant refused" } },
          { status: 404 },
        ),
      ),
    );

    mount("/settings/connections");
    const card = await screen.findByRole("region", { name: "Connected apps" });
    // Self-hosted preserves GitHub repo reads on direct OAuth row.
    expect(
      await within(card).findByRole("switch", {
        name: "GitHub repo reads for Claude Code",
      }),
    ).toBeVisible();

    const sw = within(card).getByRole("switch", {
      name: "Enable Claude Code (artifacts and memory)",
    });
    fireEvent.click(sw);

    await waitFor(() =>
      expect(within(card).getByRole("alert")).toHaveTextContent(
        "Second grant refused",
      ),
    );
    expect(sw).toHaveAttribute("aria-checked", "true");
    expect(within(card).queryByRole("status")).toBeNull();
  });

  it("capped / restricted user under flag ON can pause an enabled app OFF and cannot re-enable it", async () => {
    let grants: OAuthClient[] = [
      {
        ...BASE,
        grantId: "gw-1",
        clientName: "Claude",
        clientVersion: undefined,
        label: undefined,
        source: "gateway",
      },
    ];
    const capped = (m: Me): Me => ({
      ...m,
      user: { ...m.user, role: "member" },
      auth: m.auth && { ...m.auth, readOnly: true, cap: "restricted" },
      flags: { ...m.flags, [MCP_UNIFIED_MEMORY_FLAG]: true },
    });

    mountHosted("/settings/connections", true, capped, [
      http.get(`*${R.tokens}`, () => HttpResponse.json([])),
      http.get(`*${R.oauthClients}`, () => HttpResponse.json(grants)),
      http.get("*/api/v1/me/agent-listens", () =>
        HttpResponse.json({ entries: [] }),
      ),
      http.get("*/api/v1/me/agent-asks/held", () =>
        HttpResponse.json({ requests: [] }),
      ),
      http.patch(`*${R.oauthClients}`, async () => {
        grants = grants.map((g) => ({
          ...g,
          disabledAt: "2026-12-31T06:00:00.000Z",
        }));
        return HttpResponse.json(grants);
      }),
    ]);

    const card = await screen.findByRole("region", { name: "Connected apps" });
    const sw = await within(card).findByRole("switch", {
      name: "Enable Claude (artifacts and memory)",
    });
    expect(sw).toBeEnabled();
    fireEvent.click(sw);
    await waitFor(() => expect(sw).toHaveAttribute("aria-checked", "false"));
    await waitFor(() => expect(sw).toBeDisabled());
    expect(within(card).queryByRole("button", { name: "Undo" })).toBeNull();
  });
});
