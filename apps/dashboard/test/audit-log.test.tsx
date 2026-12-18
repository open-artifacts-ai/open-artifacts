import { AUDIT_WINDOW_HEADER, type AuditEvent, R } from "@oa/shared";
import {
  cleanup,
  fireEvent,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { afterEach, describe, expect, it, vi } from "vitest";
import { calls, installHarness, mount, mountHosted, server } from "./harness";

// #2458: Settings > Audit log page (step 1 + plan states).
installHarness();
afterEach(() => vi.useRealTimers());

const NOW = new Date("2026-11-13T15:00:00.000Z");

const SAMPLE_EVENTS: AuditEvent[] = [
  {
    id: "evt_8Kd3mXc7",
    at: "2026-11-13T13:40:12.000Z",
    actor: {
      kind: "user",
      id: "u-maya",
      email: "maya@acme.com",
      cred: { kind: "oauth_grant", id: "g-design" },
    },
    action: "artifact.share",
    target: { type: "artifact", id: "a-pricing" },
    spaceId: "sp-eng",
    reason: null,
    detail: { role: "editor" },
    display: {
      actorName: "Maya Chen",
      credLabel: "OA Design",
      credClient: "Claude Code",
      targetName: "Pricing table",
      spaceName: "Engineering",
      refs: { grantee: "sam@acme.com" },
    },
  },
  {
    id: "evt_5Ask9Xy3",
    at: "2026-11-13T12:30:00.000Z",
    actor: {
      kind: "user",
      id: "u-maya",
      email: "maya@acme.com",
      cred: { kind: "session", id: "google:1700000000000" },
    },
    action: "ask.approve",
    target: { type: "ask", id: "cmt-ask1" },
    spaceId: "sp-eng",
    reason: null,
    detail: {
      artifactId: "a-pricing",
      threadId: "th-ask1",
      commentId: "cmt-ask1",
      optionId: "yes",
      action: "share",
      passkey: true,
      typed: true,
      askerIsAgent: true,
    },
    display: {
      actorName: "Maya Chen",
      refs: { artifact: "Pricing table", optionLabel: "Yes, share" },
    },
  },
  {
    id: "evt_2Ab4cDe9",
    at: "2026-11-13T11:10:00.000Z",
    actor: {
      kind: "user",
      id: "u-maya",
      email: "maya@acme.com",
      cred: { kind: "session", id: "google:1700000000000" },
    },
    action: "artifact.visibility",
    target: { type: "artifact", id: "a-q4" },
    spaceId: "sp-eng",
    reason: null,
    detail: { from: "private", to: "public" },
    display: {
      actorName: "Maya Chen",
      targetName: "Q4 launch plan",
      spaceName: "Engineering",
    },
  },
  {
    id: "evt_3Fg5hJk1",
    at: "2026-11-12T16:20:00.000Z",
    actor: {
      kind: "sync",
      id: null,
      email: null,
      cred: { kind: "system", id: null },
    },
    action: "user.status",
    target: { type: "user", id: "u-priya" },
    spaceId: null,
    reason: "directory_delete",
    detail: { status: "removed", groupName: "eng" },
    display: {
      targetName: "Priya Shah",
      targetRemoved: true,
    },
  },
  {
    id: "evt_4Lm6nPq2",
    at: "2026-11-09T09:05:00.000Z",
    actor: {
      kind: "user",
      id: "u-carol",
      email: "carol@acme.com",
      cred: { kind: "pat", id: "tok-ci" },
    },
    action: "artifact.delete",
    target: { type: "artifact", id: "a-old" },
    spaceId: null,
    reason: null,
    detail: null,
    display: {
      actorName: "Carol Departed",
      actorRemoved: true,
      credLabel: "deploy-ci",
      targetName: "Old roadmap",
    },
  },
];

const auditHandler = (
  items: AuditEvent[] = SAMPLE_EVENTS,
  opts?: {
    nextCursor?: string | null;
    total?: number;
    totalCapped?: boolean;
    hasAny?: boolean;
    windowDays?: number;
  },
) =>
  http.get(`*${R.audit}`, () =>
    HttpResponse.json(
      {
        items,
        nextCursor: opts?.nextCursor ?? null,
        total: opts?.total ?? items.length,
        totalCapped: opts?.totalCapped ?? false,
        hasAny: opts?.hasAny ?? items.length > 0,
      },
      opts?.windowDays
        ? { headers: { [AUDIT_WINDOW_HEADER]: String(opts.windowDays) } }
        : undefined,
    ),
  );

describe("Settings > Audit log access and tab visibility (#2458)", () => {
  it("owner and admin see the Audit log tab; member and guest do not", async () => {
    mountHosted("/settings/audit", true, undefined, [auditHandler()]);
    const nav = await screen.findByRole("navigation", {
      name: "Settings sections",
    });
    expect(
      await within(nav).findByRole("link", { name: "Audit log" }),
    ).toHaveAttribute("href", "/settings/audit");
    cleanup();

    mountHosted(
      "/settings/audit",
      true,
      (m) => ({ ...m, user: { ...m.user, role: "admin" } }),
      [auditHandler()],
    );
    const adminNav = await screen.findByRole("navigation", {
      name: "Settings sections",
    });
    expect(
      await within(adminNav).findByRole("link", { name: "Audit log" }),
    ).toHaveAttribute("href", "/settings/audit");
    cleanup();

    mountHosted("/settings/profile", true, (m) => ({
      ...m,
      user: { ...m.user, role: "member" },
    }));
    const memberNav = await screen.findByRole("navigation", {
      name: "Settings sections",
    });
    await within(memberNav).findByRole("link", { name: "Profile" });
    expect(
      within(memberNav).queryByRole("link", { name: "Audit log" }),
    ).toBeNull();
  });

  it("member and guest on direct link /settings/audit see the refusal message and make no audit request", async () => {
    for (const role of ["member", "guest"] as const) {
      const reqs = calls("GET");
      mountHosted("/settings/audit", true, (m) => ({
        ...m,
        user: { ...m.user, role },
      }));
      expect(
        await screen.findByText(
          "Only owners and admins can open the audit log.",
        ),
      ).toBeVisible();
      expect(reqs.some((c) => c.path === R.audit)).toBe(false);
    }
  });

  it("self-hosted owner sees full page with no plan mark", async () => {
    server.use(auditHandler());
    mount("/settings/audit");
    expect(await screen.findByText("Made Q4 launch plan public")).toBeVisible();
    expect(screen.queryByText(/Contact us about Business/i)).toBeNull();
    expect(screen.queryByText(/Example, not your data/i)).toBeNull();
  });
});

describe("Audit log rows, day headers, and in-place row detail", () => {
  it("groups newest first under Today / Yesterday / date headers with actor how lines and expands in place", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    mountHosted("/settings/audit", true, undefined, [auditHandler()]);

    expect(
      await screen.findByText(
        "Shared Pricing table with sam@acme.com as an editor",
      ),
    ).toBeVisible();
    expect(screen.getByText("Made Q4 launch plan public")).toBeVisible();
    expect(
      screen.getByText(
        'Removed Priya Shah: no longer in the Google group "eng"',
      ),
    ).toBeVisible();
    expect(
      screen.getByText("Deleted Old roadmap (in Trash for 30 days)"),
    ).toBeVisible();

    // Day headers
    expect(screen.getByText(/^Today · /)).toBeVisible();
    expect(screen.getByText(/^Yesterday · /)).toBeVisible();
    expect(screen.getByText(/Nov 9/)).toBeVisible();

    // Actor + how lines & removed suffix
    expect(screen.getByText("through their agent OA Design")).toBeVisible();
    expect(screen.getByText("in the browser")).toBeVisible();
    expect(screen.getByText("Directory sync")).toBeVisible();
    expect(screen.getByText("Carol Departed (removed)")).toBeVisible();
    expect(screen.getByText("through token deploy-ci")).toBeVisible();

    // Footer retention line
    expect(
      screen.getByText(
        /Times are in your time zone \(.+\)\. Kept for 400 days\./,
      ),
    ).toBeVisible();

    // Expand first row in place
    const rowBtn = screen
      .getByText("Shared Pricing table with sam@acme.com as an editor")
      .closest("button");
    expect(rowBtn).toBeTruthy();
    if (!rowBtn) throw new Error("expected row button");
    expect(rowBtn).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(rowBtn);
    expect(rowBtn).toHaveAttribute("aria-expanded", "true");
    expect(
      screen.getByText("OA Design, an agent of Maya Chen, on Claude Code"),
    ).toBeVisible();
    expect(screen.getByText("2026-11-13 13:40:12 UTC")).toBeVisible();
    expect(screen.getByText("evt_8Kd3mXc7")).toBeVisible();
    expect(screen.getByText("sam@acme.com (editor)")).toBeVisible();

    // Expand ask.approve row and verify picked option label + thread link
    const askBtn = screen
      .getByText("Approved a share on Pricing table")
      .closest("button");
    expect(askBtn).toBeTruthy();
    if (!askBtn) throw new Error("expected ask row button");
    fireEvent.click(askBtn);
    expect(
      screen.getByText(
        /Maya picked "Yes, share" on the agent's ask, with their passkey/,
      ),
    ).toBeVisible();
    expect(screen.getByRole("link", { name: "see the ask" })).toHaveAttribute(
      "href",
      "/a/a-pricing#thread-th-ask1",
    );
  });
});

describe("Server-side filters, chips, pagination, and CSV export", () => {
  it("sends filter query params to server, shows chips & row count, and clears filters", async () => {
    const reqs = calls("GET");
    mountHosted("/settings/audit", true, undefined, [
      http.get(`*${R.audit}`, ({ request }) => {
        const u = new URL(request.url);
        const via = u.searchParams.get("via");
        const filtered =
          via === "agent" ? SAMPLE_EVENTS.slice(0, 1) : SAMPLE_EVENTS;
        return HttpResponse.json({
          items: filtered,
          nextCursor: null,
          total: filtered.length,
          totalCapped: false,
        });
      }),
    ]);

    await screen.findByText("Made Q4 launch plan public");

    // Change "By hand or agent" filter to "Through an agent"
    const viaBtn = screen.getByRole("combobox", { name: "By hand or agent" });
    fireEvent.click(viaBtn);
    fireEvent.click(
      await screen.findByRole("option", { name: "Through an agent" }),
    );

    await waitFor(() =>
      expect(
        reqs.some((c) => c.path === R.audit && c.search.get("via") === "agent"),
      ).toBe(true),
    );
    expect(await screen.findByText("1 row")).toBeVisible();
    expect(screen.getByRole("button", { name: "Export 1 row" })).toBeVisible();
    expect(screen.getByRole("button", { name: "Clear filters" })).toBeVisible();

    // Clear filters resets back to unfiltered
    fireEvent.click(screen.getByRole("button", { name: "Clear filters" }));
    await waitFor(() =>
      expect(screen.getByText("Made Q4 launch plan public")).toBeVisible(),
    );
  });

  it("disables CSV export and asks for a shorter range over 10,000 rows", async () => {
    mountHosted("/settings/audit", true, undefined, [
      auditHandler(SAMPLE_EVENTS, { total: 10_000, totalCapped: true }),
    ]);
    await screen.findByText("Made Q4 launch plan public");
    const exportBtn = screen.getByRole("button", { name: /Over 10,000 rows/i });
    expect(exportBtn).toBeDisabled();
    expect(screen.getByText(/shorter/i)).toBeVisible();
  });

  it("Show older loads the next cursor page", async () => {
    mountHosted("/settings/audit", true, undefined, [
      http.get(`*${R.audit}`, ({ request }) => {
        const cursor = new URL(request.url).searchParams.get("cursor");
        if (!cursor) {
          return HttpResponse.json({
            items: SAMPLE_EVENTS.slice(0, 1),
            nextCursor: "page2",
            total: 2,
            totalCapped: false,
            hasAny: true,
          });
        }
        return HttpResponse.json({
          items: SAMPLE_EVENTS.slice(2, 3),
          nextCursor: null,
        });
      }),
    ]);

    await screen.findByText(
      "Shared Pricing table with sam@acme.com as an editor",
    );
    const older = screen.getByRole("button", { name: "Show older" });
    fireEvent.click(older);
    expect(await screen.findByText("Made Q4 launch plan public")).toBeVisible();
    expect(screen.queryByRole("button", { name: "Show older" })).toBeNull();
  });

  it("target picker picks a page/person (never sends free text) and chip removes it", async () => {
    const reqs = calls("GET");
    mountHosted("/settings/audit", true, undefined, [auditHandler()]);
    await screen.findByText("Made Q4 launch plan public");

    const beforeCount = reqs.filter((c) => c.path === R.audit).length;
    const pickerBtn = screen.getByRole("button", {
      name: "Find a page or person",
    });
    fireEvent.click(pickerBtn);
    const filterInput = await screen.findByRole("textbox", {
      name: "Filter pages, shared folders, or people",
    });
    fireEvent.change(filterInput, { target: { value: "Pricing" } });
    // Typing alone does NOT fire a free-text audit query
    expect(reqs.filter((c) => c.path === R.audit).length).toBe(beforeCount);

    const opt = await screen.findByRole("option", { name: "Pricing table" });
    fireEvent.click(opt);

    await waitFor(() =>
      expect(
        reqs.some(
          (c) =>
            c.path === R.audit &&
            c.search.get("target") === "artifact:a-pricing",
        ),
      ).toBe(true),
    );
    const removeChip = await screen.findByRole("button", {
      name: "Remove filter Pricing table",
    });
    fireEvent.click(removeChip);
    await waitFor(() =>
      expect(
        screen.queryByRole("button", { name: "Remove filter Pricing table" }),
      ).toBeNull(),
    );
  });

  it("Export CSV requests the exact filtered view with format=csv", async () => {
    const exportUrls: URL[] = [];
    const origCreate = URL.createObjectURL;
    const origRevoke = URL.revokeObjectURL;
    URL.createObjectURL = vi.fn(() => "blob:audit-csv");
    URL.revokeObjectURL = vi.fn();
    try {
      mountHosted("/settings/audit?via=agent", true, undefined, [
        auditHandler(SAMPLE_EVENTS.slice(0, 1)),
        http.get(`*${R.auditExport}`, ({ request }) => {
          exportUrls.push(new URL(request.url));
          return new HttpResponse(
            "when,who,through,activity,sentence,page or person,event id\n",
            { headers: { "content-type": "text/csv; charset=utf-8" } },
          );
        }),
      ]);
      const btn = await screen.findByRole("button", { name: "Export 1 row" });
      fireEvent.click(btn);
      await waitFor(() => expect(exportUrls).toHaveLength(1));
      expect(exportUrls[0]?.searchParams.get("format")).toBe("csv");
      expect(exportUrls[0]?.searchParams.get("via")).toBe("agent");
    } finally {
      URL.createObjectURL = origCreate;
      URL.revokeObjectURL = origRevoke;
    }
  });
});

describe("Empty, nothing matches, error, Team window, and Solo plan states", () => {
  it("shows verbatim empty state when no events exist", async () => {
    mountHosted("/settings/audit", true, undefined, [auditHandler([])]);
    expect(await screen.findByText("Nothing here yet.")).toBeVisible();
    expect(
      screen.getByText(
        "Sharing, role changes, logins and what agents do for people show up here as they happen.",
      ),
    ).toBeVisible();
    expect(screen.getByText("Kept for 400 days.")).toBeVisible();
  });

  it("shows verbatim nothing-matches state when filters match zero rows or older rows exist outside the default range", async () => {
    mountHosted("/settings/audit?via=token", true, undefined, [
      auditHandler([]),
    ]);
    expect(
      await screen.findByText("Nothing matches these filters."),
    ).toBeVisible();
    expect(
      screen.getByText("Try a longer date range, or clear the filters."),
    ).toBeVisible();
    cleanup();

    // No chips, but server reports older rows exist outside the default 30-day range.
    mountHosted("/settings/audit", true, undefined, [
      auditHandler([], { hasAny: true }),
    ]);
    expect(
      await screen.findByText("Nothing matches these filters."),
    ).toBeVisible();
    expect(
      screen.getByRole("button", { name: "Show last 400 days" }),
    ).toBeVisible();
  });

  it("shows verbatim error state with Try again button", async () => {
    mountHosted("/settings/audit", true, undefined, [
      http.get(`*${R.audit}`, () =>
        HttpResponse.json(
          { error: { code: "internal", message: "boom" } },
          { status: 500 },
        ),
      ),
    ]);
    expect(await screen.findByText("The audit log didn't load.")).toBeVisible();
    expect(screen.getByText("Nothing is lost.")).toBeVisible();
    expect(screen.getByRole("button", { name: "Try again" })).toBeVisible();
  });

  it("shows Team 30-day banner and end-of-list cutoff when X-OA-Audit-Window-Days is present", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    mountHosted("/settings/audit", true, undefined, [
      auditHandler(SAMPLE_EVENTS, { windowDays: 30 }),
    ]);
    expect(
      await screen.findByText(
        "You're seeing the last 30 days. Your activity is recorded and kept for 400 days; the rest opens with Business.",
      ),
    ).toBeVisible();
    expect(
      screen.getByRole("link", { name: "Contact us about Business" }),
    ).toBeVisible();
    expect(screen.getByText(/the end of what Team can read/)).toBeVisible();
    expect(
      screen.getByText(
        "Older activity is kept, up to 400 days. It opens with Business.",
      ),
    ).toBeVisible();
  });

  it("shows Solo upsell with labelled examples on 403 plan_required", async () => {
    mountHosted("/settings/audit", true, undefined, [
      http.get(`*${R.audit}`, () =>
        HttpResponse.json(
          {
            error: {
              code: "plan_required",
              message: "The audit log is on the Business plan.",
              details: { requires: "business", tier: "solo" },
            },
          },
          { status: 403 },
        ),
      ),
    ]);
    expect(
      await screen.findByText("See who did what, by hand or through an agent"),
    ).toBeVisible();
    expect(screen.getByRole("link", { name: "See plans" })).toHaveAttribute(
      "href",
      "/settings/plan",
    );
    expect(screen.getByText("Example, not your data")).toBeVisible();
  });
});
