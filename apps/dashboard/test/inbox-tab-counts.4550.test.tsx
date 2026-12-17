// #4550: the Updates tab shows its unread count on load (from /me, no extra
// fetch), and switching tabs never flashes another tab's number while the
// new tab's search is still loading (keepPreviousData's placeholder).
import {
  INBOX_SEARCH_V2_FLAG,
  type InboxSearchResponse,
  parseInboxQuery,
  R,
} from "@oa/shared";
import { fixtures } from "@oa/shared/mocks";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { describe, expect, it } from "vitest";
import { installHarness, lastClient, mount, server } from "./harness";

installHarness();

function respond(url: URL, total: number): InboxSearchResponse {
  const q = url.searchParams.get("q") ?? "";
  return {
    items: [],
    total,
    page: Number(url.searchParams.get("page") ?? "1"),
    pageSize: Number(url.searchParams.get("limit") ?? "25"),
    hasMore: false,
    scope: (url.searchParams.get("scope") ??
      "needs_you") as InboxSearchResponse["scope"],
    group: "date",
    parsed: parseInboxQuery(q),
  };
}

/** The Updates list search (limit 25) has landed in the cache. */
const updatesListSettled = () =>
  lastClient
    .getQueryCache()
    .findAll()
    .some(
      (q) =>
        JSON.stringify(q.queryKey).includes('"scope":"updates"') &&
        JSON.stringify(q.queryKey).includes('"limit":25') &&
        q.state.status === "success" &&
        q.state.fetchStatus === "idle",
    );

/** A promise the test resolves by hand: the Updates search stays pending. */
function gate() {
  let open = () => {};
  const p = new Promise<void>((r) => {
    open = r;
  });
  return { p, open };
}

function setup(opts: {
  inbox: { needsYou: number; unreadUpdates: number; openDecisions: number };
  /** Search totals per scope (the list's own count). */
  totals: Record<string, number>;
  /** Hold scope=updates searches until opened. */
  holdUpdates?: Promise<void>;
}) {
  const searches: URL[] = [];
  server.use(
    http.get(`*${R.me}`, () => {
      const me = structuredClone(fixtures.me);
      me.flags[INBOX_SEARCH_V2_FLAG] = true;
      me.inbox = opts.inbox;
      return HttpResponse.json(me);
    }),
    http.get(`*${R.inboxFilters}`, () => HttpResponse.json({ filters: [] })),
    http.get(`*${R.inboxSearch}`, async ({ request }) => {
      const url = new URL(request.url);
      searches.push(url);
      const scope = url.searchParams.get("scope") ?? "needs_you";
      if (scope === "updates" && opts.holdUpdates) await opts.holdUpdates;
      return HttpResponse.json(respond(url, opts.totals[scope] ?? 0));
    }),
  );
  return { searches };
}

const tab = (name: RegExp) =>
  within(screen.getByRole("tablist", { name: "Inbox views" })).getByRole(
    "tab",
    { name },
  );
const badge = (el: HTMLElement) =>
  el.querySelector(".oa-ib-tab-badge")?.textContent ?? null;

describe("Inbox tab counts (#4550)", () => {
  it("shows the Updates count on load from /me, with no Updates search", async () => {
    const { searches } = setup({
      inbox: { needsYou: 5, unreadUpdates: 3, openDecisions: 0 },
      totals: { needs_you: 5, updates: 3 },
    });
    mount("/inbox");
    await waitFor(() => expect(badge(tab(/Updates/))).toBe("3"));
    expect(badge(tab(/Needs you/))).toBe("5");
    expect(tab(/Needs you/)).toHaveAttribute("aria-selected", "true");
    // The badge needs no search of its own (the old eager preset fetch).
    expect(
      searches.some((u) => u.searchParams.get("scope") === "updates"),
    ).toBe(false);
  });

  it("never shows Needs you's number on Updates while the Updates search loads", async () => {
    const hold = gate();
    setup({
      inbox: { needsYou: 5, unreadUpdates: 3, openDecisions: 0 },
      // The Needs you list total differs from /me on purpose: the old code
      // put this placeholder total on the Updates badge.
      // The Updates total now includes six read-but-open updates.
      totals: { needs_you: 7, updates: 9 },
      holdUpdates: hold.p,
    });
    mount("/inbox");
    await waitFor(() => expect(badge(tab(/Needs you/))).toBe("7"));

    // Every Updates badge text from the click until the search lands.
    const seen = new Set<string | null>();
    const watch = new MutationObserver(() => {
      seen.add(badge(tab(/Updates/)));
    });
    watch.observe(screen.getByRole("tablist", { name: "Inbox views" }), {
      subtree: true,
      childList: true,
      characterData: true,
    });

    fireEvent.click(tab(/Updates/));
    await waitFor(() =>
      expect(tab(/Updates/)).toHaveAttribute("aria-selected", "true"),
    );
    // Pending: Updates keeps /me's 3, Needs you drops back to /me's 5.
    expect(badge(tab(/Updates/))).toBe("3");
    expect(badge(tab(/Needs you/))).toBe("5");

    hold.open();
    await waitFor(() => expect(updatesListSettled()).toBe(true));
    expect(badge(tab(/Updates/))).toBe("3");
    watch.disconnect();
    // Updates never read Needs you's 7 at any point.
    expect(seen.has("7")).toBe(false);
  });

  it("no unread updates: no Updates badge, and no fallback fetch", async () => {
    const { searches } = setup({
      inbox: { needsYou: 2, unreadUpdates: 0, openDecisions: 0 },
      totals: { needs_you: 2, updates: 0 },
    });
    mount("/inbox");
    await waitFor(() => expect(badge(tab(/Needs you/))).toBe("2"));
    expect(badge(tab(/Updates/))).toBeNull();
    expect(
      searches.some((u) => u.searchParams.get("scope") === "updates"),
    ).toBe(false);
  });
});
