import { type DecisionEntry, type DecisionsList, R } from "@oa/shared";
import { fixtures } from "@oa/shared/mocks";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { describe, expect, it } from "vitest";
import { filterDecisions } from "../src/decisions/DecisionsPage";
import { installHarness, mount, server } from "./harness";

installHarness();

const sampleItems: DecisionEntry[] = [
  {
    id: "ask:c_open",
    status: "open",
    artifact: { id: "a_plan", title: "Release plan" },
    threadId: "t_open",
    commentId: "c_open",
    question: "Ship 0.355.0 tonight?",
    answer: null,
    actor: {
      kind: "agent",
      name: "OA Platform",
      for: "Leo",
      me: false,
    },
    decidedByMe: false,
    at: "2026-12-06T16:00:00.000Z",
    href: "/a/a_plan?thread=t_open",
  },
  {
    id: "dec:a_arch:c_changed",
    status: "decided",
    artifact: { id: "a_arch", title: "Architecture RFC" },
    threadId: "t_changed",
    commentId: "c_changed",
    question: "Which queue backend should we use?",
    answer: "Cloudflare Queues",
    actor: { kind: "user", id: "u_me", name: "Leo", me: true },
    decidedByMe: true,
    was: {
      optionId: "do",
      label: "Durable Object alarm",
      at: "2026-12-05T10:00:00.000Z",
    },
    at: "2026-12-06T12:00:00.000Z",
    href: "/a/a_arch?thread=t_changed",
  },
  {
    id: "dec:a_plan:c_done",
    status: "decided",
    artifact: { id: "a_plan", title: "Release plan" },
    threadId: "t_done",
    commentId: "c_done",
    question: "Keep feature behind Quonfig flag?",
    answer: "Yes, default off",
    actor: { kind: "user", id: "u_me", name: "Leo", me: true },
    decidedByMe: true,
    at: "2026-12-04T09:00:00.000Z",
    href: "/a/a_plan?thread=t_done",
  },
];

const withPhase2 = (data: DecisionsList = { items: sampleItems }) => {
  server.use(
    http.get(`*${R.me}`, () => {
      const me = structuredClone(fixtures.me);
      me.flags = { ...me.flags, "asks.phase2": true };
      return HttpResponse.json(me);
    }),
    http.get(`*${R.meDecisions}`, () => HttpResponse.json(data)),
  );
};

describe("filterDecisions unit tests (#2456 Phase 2)", () => {
  it("filters by All, Decided by me, Open asks, and Changed", () => {
    expect(
      filterDecisions(sampleItems, { filter: "all", query: "" }),
    ).toHaveLength(3);
    expect(
      filterDecisions(sampleItems, { filter: "mine", query: "" }).map(
        (i) => i.id,
      ),
    ).toEqual(["dec:a_arch:c_changed", "dec:a_plan:c_done"]);
    expect(
      filterDecisions(sampleItems, { filter: "open", query: "" }).map(
        (i) => i.id,
      ),
    ).toEqual(["ask:c_open"]);
    expect(
      filterDecisions(sampleItems, { filter: "changed", query: "" }).map(
        (i) => i.id,
      ),
    ).toEqual(["dec:a_arch:c_changed"]);
  });

  it("matches instant search across question, answer, artifact title, and previous pick", () => {
    expect(
      filterDecisions(sampleItems, { filter: "all", query: "0.355" }).map(
        (i) => i.id,
      ),
    ).toEqual(["ask:c_open"]);
    expect(
      filterDecisions(sampleItems, { filter: "all", query: "cloudflare" }).map(
        (i) => i.id,
      ),
    ).toEqual(["dec:a_arch:c_changed"]);
    expect(
      filterDecisions(sampleItems, {
        filter: "all",
        query: "architecture rfc",
      }).map((i) => i.id),
    ).toEqual(["dec:a_arch:c_changed"]);
    expect(
      filterDecisions(sampleItems, {
        filter: "all",
        query: "durable object",
      }).map((i) => i.id),
    ).toEqual(["dec:a_arch:c_changed"]);
  });

  it("filters by artifactId (page)", () => {
    expect(
      filterDecisions(sampleItems, {
        filter: "all",
        query: "",
        artifactId: "a_plan",
      }).map((i) => i.id),
    ).toEqual(["ask:c_open", "dec:a_plan:c_done"]);
  });
});

describe("Decisions folded into Inbox (#4358)", () => {
  it.each([true, false])(
    "shows no Decisions sidebar link with asks.phase2=%s",
    async (on) => {
      server.use(
        http.get(`*${R.me}`, () => {
          const me = structuredClone(fixtures.me);
          me.flags = { ...me.flags, "asks.phase2": on };
          return HttpResponse.json(me);
        }),
      );
      mount("/");
      await screen.findByRole("link", { name: /Inbox/ });
      const primary = screen.getByRole("navigation", { name: "Primary" });
      expect(
        within(primary).queryByRole("link", { name: /Decisions/ }),
      ).toBeNull();
      expect(document.querySelector('a[href="/decisions"]')).toBeNull();
    },
  );

  it("redirects /decisions to /inbox?tab=decisions", async () => {
    withPhase2();
    const router = mount("/decisions");
    await waitFor(() => expect(router.state.location.pathname).toBe("/inbox"));
    expect(router.state.location.search).toEqual({ tab: "decisions" });
  });

  it("carries q over and maps the old filter and page filter into tokens", async () => {
    withPhase2();
    const router = mount(
      "/decisions?q=queue&filter=changed&page=Release%20plan&utm=x",
    );
    await waitFor(() => expect(router.state.location.pathname).toBe("/inbox"));
    expect(router.state.location.search).toEqual({
      tab: "decisions",
      q: 'is:changed queue page:"Release plan"',
    });
  });

  it("redirects even when asks.phase2 is off, instead of Page not found", async () => {
    server.use(
      http.get(`*${R.me}`, () => {
        const me = structuredClone(fixtures.me);
        me.flags = { ...me.flags, "asks.phase2": false };
        return HttpResponse.json(me);
      }),
    );
    const router = mount("/decisions?filter=open");
    await waitFor(() => expect(router.state.location.pathname).toBe("/inbox"));
    expect(router.state.location.search).toEqual({
      tab: "decisions",
      q: "is:open",
    });
    expect(screen.queryByRole("heading", { name: /not found/i })).toBeNull();
  });

  it("legacy Inbox (search off) Decisions tab keeps search, filter chips, page filter, 'Was: ...' pick history, and home links", async () => {
    withPhase2();
    server.use(
      http.get(`*${R.me}`, () => {
        const me = structuredClone(fixtures.me);
        me.flags = {
          ...me.flags,
          "asks.phase2": true,
          "inbox.search_v2": false,
        };
        return HttpResponse.json(me);
      }),
    );
    mount("/inbox?tab=decisions");
    await screen.findByRole("heading", { level: 1, name: "Inbox" });

    const list = await screen.findByRole("list", { name: "Decisions" });
    expect(within(list).getAllByRole("listitem")).toHaveLength(3);

    // Shows "Was: ..." pick history on changed decision and home page link.
    const changedRow = document.querySelector<HTMLElement>(
      '[data-decision-entry="dec:a_arch:c_changed"]',
    );
    expect(changedRow).not.toBeNull();
    expect(changedRow?.textContent).toContain("✓ Cloudflare Queues");
    expect(
      changedRow?.querySelector("[data-decision-was]")?.textContent,
    ).toContain("Was: Durable Object alarm");
    expect(within(changedRow as HTMLElement).getByRole("link")).toHaveAttribute(
      "href",
      "/a/a_arch?thread=t_changed",
    );

    // Filter chip: Changed
    fireEvent.click(screen.getByRole("button", { name: /Changed/ }));
    expect(
      within(screen.getByRole("list", { name: "Decisions" })).getAllByRole(
        "listitem",
      ),
    ).toHaveLength(1);

    // Filter chip: Open asks
    fireEvent.click(screen.getByRole("button", { name: /Open asks/ }));
    const openRows = within(
      screen.getByRole("list", { name: "Decisions" }),
    ).getAllByRole("listitem");
    expect(openRows).toHaveLength(1);
    expect(openRows[0]).toHaveTextContent("Ship 0.355.0 tonight?");
    expect(openRows[0]).toHaveTextContent("Waiting on you");

    // Back to All + instant search by artifact title
    fireEvent.click(screen.getByRole("button", { name: /^All/ }));
    const search = screen.getByRole("searchbox", { name: "Search decisions" });
    fireEvent.change(search, { target: { value: "Quonfig" } });
    const searchRows = within(
      screen.getByRole("list", { name: "Decisions" }),
    ).getAllByRole("listitem");
    expect(searchRows).toHaveLength(1);
    expect(searchRows[0]).toHaveTextContent(
      "Keep feature behind Quonfig flag?",
    );

    // Clear search and filter by page dropdown
    fireEvent.change(search, { target: { value: "" } });
    const pageSelect = screen.getByRole("combobox", { name: "Filter by page" });
    fireEvent.change(pageSelect, { target: { value: "a_plan" } });
    expect(
      within(screen.getByRole("list", { name: "Decisions" })).getAllByRole(
        "listitem",
      ),
    ).toHaveLength(2);
  });

  it("redirects guests at /decisions to /shared", async () => {
    server.use(
      http.get(`*${R.me}`, () => {
        const me = structuredClone(fixtures.me);
        me.user.role = "guest";
        me.flags = { ...me.flags, "asks.phase2": true };
        return HttpResponse.json(me);
      }),
    );
    const router = mount("/decisions");
    await waitFor(() => expect(router.state.location.pathname).toBe("/shared"));
  });
});
