// #4554 swipe left to snooze on the Inbox page (inbox.swipe_snooze): Needs
// you rows snooze, snoozed rows wake, updates never move.
import {
  INBOX_SEARCH_V2_FLAG,
  INBOX_SWIPE_SNOOZE_FLAG,
  type InboxBulkBody,
  type InboxSearchItem,
  parseInboxQuery,
  R,
} from "@oa/shared";
import { fixtures } from "@oa/shared/mocks";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { describe, expect, it } from "vitest";
import { findVisibleToast, installHarness, mount, server } from "./harness";
import { FIRST_LOAD_MS } from "./timeouts";

installHarness();

const base = {
  level: "needs_you" as const,
  artifact: { id: "a_rel", title: "Release Checklist" },
  actor: { kind: "agent" as const, name: "Manager", me: false },
  createdAt: new Date(Date.now() - 4 * 60_000).toISOString(),
  readAt: null,
  folder: null,
  agentState: "live" as const,
  agentHarness: null,
  liveBucket: "live" as const,
  project: null,
};

const ASK: InboxSearchItem = {
  ...base,
  id: "ask:c_1",
  kind: "ask",
  urgency: "approval",
  text: "Manager asks: Ship it?",
  href: "/a/a_rel?thread=t_1",
  scope: "needs_you",
  snoozed: false,
};
const SNOOZED: InboxSearchItem = {
  ...base,
  id: "ask:c_2",
  kind: "ask",
  urgency: "approval",
  text: "Manager asks: Later one?",
  href: "/a/a_rel?thread=t_2",
  scope: "needs_you",
  snoozed: true,
  snoozedUntil: new Date(Date.now() + 2 * 60 * 60_000).toISOString(),
};
const UPDATE: InboxSearchItem = {
  ...base,
  id: "itm:u_1",
  level: "update",
  kind: "reply",
  text: "Design replied",
  href: "/a/a_rel?thread=t_3",
  scope: "updates",
  snoozed: false,
};

function setup(swipe: boolean, items: InboxSearchItem[]) {
  const bulk: InboxBulkBody[] = [];
  server.use(
    http.get(`*${R.me}`, () => {
      const me = structuredClone(fixtures.me);
      me.flags[INBOX_SEARCH_V2_FLAG] = true;
      me.flags[INBOX_SWIPE_SNOOZE_FLAG] = swipe;
      me.inbox = { needsYou: items.length, unreadUpdates: 0 };
      return HttpResponse.json(me);
    }),
    http.get(`*${R.inboxSearch}`, ({ request }) => {
      const url = new URL(request.url);
      const q = url.searchParams.get("q") ?? "";
      return HttpResponse.json({
        items,
        total: items.length,
        page: 1,
        pageSize: 25,
        hasMore: false,
        scope: url.searchParams.get("scope") ?? "needs_you",
        group: "date",
        parsed: parseInboxQuery(q),
      });
    }),
    http.get(`*${R.inboxFacets}`, ({ request }) =>
      HttpResponse.json({
        kind: new URL(request.url).searchParams.get("kind") ?? "from",
        q: "",
        facets: [],
      }),
    ),
    http.get(`*${R.inboxFilters}`, () => HttpResponse.json({ filters: [] })),
    http.post(`*${R.inboxBulk}`, async ({ request }) => {
      const body = (await request.json()) as InboxBulkBody;
      bulk.push(body);
      return HttpResponse.json({
        ok: true,
        action: body.action,
        updated: body.itemIds?.length ?? 0,
        skipped: 0,
      });
    }),
  );
  return bulk;
}

const rowOf = async (id: string) =>
  waitFor(
    () => {
      const el = document.querySelector(`[data-inbox-search-row="${id}"]`);
      expect(el).not.toBeNull();
      return el as HTMLElement;
    },
    { timeout: FIRST_LOAD_MS },
  );

function drag(el: HTMLElement, dx: number) {
  const p = { pointerId: 3, pointerType: "touch", clientY: 50 };
  fireEvent.pointerDown(el, { ...p, clientX: 300, button: 0 });
  fireEvent.pointerMove(el, { ...p, clientX: 300 + Math.sign(dx) * 10 });
  fireEvent.pointerMove(el, { ...p, clientX: 300 + dx });
  fireEvent.pointerUp(el, { ...p, clientX: 300 + dx });
}

describe("Inbox swipe left to snooze (#4554)", () => {
  it("flag off: rows do not move", async () => {
    setup(false, [ASK]);
    mount("/inbox");
    const row = await rowOf(ASK.id);
    drag(row, -260);
    expect(row).not.toHaveAttribute("data-swipe");
    expect(row.querySelector("[data-swipe-tray]")).toBeNull();
  });

  it("a short swipe reveals the tray; Pick time offers the Inbox's presets", async () => {
    const bulk = setup(true, [ASK]);
    mount("/inbox");
    const row = await rowOf(ASK.id);
    drag(row, -90);
    expect(row).toHaveAttribute("data-swipe", "open");
    fireEvent.pointerDown(
      within(row).getByRole("button", { name: "Pick time" }),
      {
        button: 0,
        pointerType: "mouse",
      },
    );
    const items = await screen.findAllByRole("menuitem");
    expect(items.map((i) => i.firstChild?.textContent)).toEqual([
      "In 1 hour",
      "In 4 hours",
      "Tomorrow",
      "Next week",
    ]);
    fireEvent.click(screen.getByRole("menuitem", { name: /Next week/ }));
    await waitFor(() =>
      expect(bulk).toContainEqual(
        expect.objectContaining({
          action: "snooze",
          until: "next_week",
          itemIds: [ASK.id],
        }),
      ),
    );
  });

  it("a full swipe snoozes an hour, hides the row, and Undo unsnoozes", async () => {
    const bulk = setup(true, [ASK]);
    mount("/inbox");
    drag(await rowOf(ASK.id), -300);
    await waitFor(() =>
      expect(bulk[0]).toEqual(
        expect.objectContaining({
          action: "snooze",
          until: "1h",
          itemIds: [ASK.id],
        }),
      ),
    );
    const t = (await findVisibleToast(/^Snoozed until /)).closest(
      "[data-sonner-toast]",
    ) as HTMLElement;
    expect(within(t).getByRole("button", { name: "Tomorrow" })).toBeVisible();
    fireEvent.click(within(t).getByRole("button", { name: "Undo" }));
    await waitFor(() =>
      expect(bulk.at(-1)).toEqual({ action: "unsnooze", itemIds: [ASK.id] }),
    );
  });

  it("a snoozed row reveals Wake now", async () => {
    const bulk = setup(true, [SNOOZED]);
    mount("/inbox");
    const row = await rowOf(SNOOZED.id);
    drag(row, -70);
    const tray = row.querySelector('[data-swipe-tray="wake"]') as HTMLElement;
    expect(tray).not.toBeNull();
    fireEvent.click(within(tray).getByRole("button", { name: "Wake now" }));
    await waitFor(() =>
      expect(bulk.at(-1)).toEqual({
        action: "unsnooze",
        itemIds: [SNOOZED.id],
      }),
    );
    await findVisibleToast("Moved back to Needs you.");
  });

  it("updates never move", async () => {
    setup(true, [UPDATE]);
    mount("/inbox?scope=updates");
    const row = await rowOf(UPDATE.id);
    drag(row, -260);
    expect(row).not.toHaveAttribute("data-swipe");
    expect(row.querySelector("[data-swipe-tray]")).toBeNull();
  });
});
