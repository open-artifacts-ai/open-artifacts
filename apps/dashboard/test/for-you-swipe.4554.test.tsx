// #4554 swipe left to snooze in For you (inbox.swipe_snooze), on the mocks.
// Design of record: https://artifacts.leourbina.com/a/cjAfvXMs7iv8Rccz v3.
import { R } from "@oa/shared";
import { createHandlers } from "@oa/shared/mocks";
import {
  act,
  fireEvent,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { describe, expect, it } from "vitest";
import {
  calls,
  events,
  findVisibleToast,
  installHarness,
  mount,
  server,
} from "./harness";
import { FIRST_LOAD_MS } from "./timeouts";

installHarness();

const ASK = "ask:fyAskComment1";

const forYou = (swipe: boolean) =>
  server.use(
    ...createHandlers({
      events,
      forYou: "mixed",
      bus: true,
      flags: { "inbox.swipe_snooze": swipe },
    }),
  );

const openPanel = async () => {
  fireEvent.click(
    await screen.findByRole(
      "button",
      { name: /^For you/ },
      { timeout: FIRST_LOAD_MS },
    ),
  );
  const panel = await screen.findByRole("dialog", { name: "For you" });
  await within(panel).findByRole("region", { name: "Needs you" });
  return panel;
};

const rowOf = (panel: HTMLElement, id: string) =>
  panel.querySelector(`[data-for-you-item="${id}"]`) as HTMLElement;

/** A touch drag on `el` from x=300 by `dx` (negative: left). */
function drag(
  el: HTMLElement,
  dx: number,
  opts: { pointerType?: string; startX?: number } = {},
) {
  const x0 = opts.startX ?? 300;
  const pointerType = opts.pointerType ?? "touch";
  const base = { pointerId: 7, pointerType, clientY: 100 };
  fireEvent.pointerDown(el, { ...base, clientX: x0, button: 0 });
  // Past the slop first, so the gesture picks a side; then the rest.
  fireEvent.pointerMove(el, { ...base, clientX: x0 + Math.sign(dx) * 10 });
  fireEvent.pointerMove(el, { ...base, clientX: x0 + dx });
  fireEvent.pointerUp(el, { ...base, clientX: x0 + dx });
}

const bulkBodies = () => {
  const posts = calls("POST");
  return () =>
    posts.filter((c) => c.path === R.inboxBulk).map((c) => c.body as unknown);
};

describe("For you swipe left to snooze (#4554)", () => {
  it("flag off: a row does not move and has no tray", async () => {
    forYou(false);
    mount("/");
    const panel = await openPanel();
    const row = rowOf(panel, ASK);
    drag(row, -250);
    expect(row).not.toHaveAttribute("data-swipe");
    expect(row.style.transform).toBe("");
    expect(row.querySelector("[data-swipe-tray]")).toBeNull();
  });

  it("a short swipe reveals 1 h and Pick time, and sends nothing", async () => {
    forYou(true);
    const bodies = bulkBodies();
    mount("/");
    const panel = await openPanel();
    const row = rowOf(panel, ASK);
    expect(row).toHaveAttribute("data-swipe", "closed");
    drag(row, -100);
    expect(row).toHaveAttribute("data-swipe", "open");
    expect(row.style.transform).toBe("translateX(-152px)");
    const tray = row.querySelector("[data-swipe-tray]") as HTMLElement;
    expect(tray).not.toHaveAttribute("aria-hidden");
    expect(within(tray).getByRole("button", { name: /1 h/ })).toBeVisible();
    expect(
      within(tray).getByRole("button", { name: "Pick time" }),
    ).toBeVisible();
    expect(bodies()).toEqual([]);
    // A tap on the open row closes the tray and opens nothing.
    fireEvent.pointerDown(row, {
      pointerId: 8,
      pointerType: "touch",
      clientX: 150,
      clientY: 100,
    });
    fireEvent.pointerUp(row, {
      pointerId: 8,
      pointerType: "touch",
      clientX: 150,
      clientY: 100,
    });
    expect(row).toHaveAttribute("data-swipe", "closed");
    expect(screen.queryByRole("dialog", { name: "For you" })).not.toBeNull();
  });

  it("a full swipe snoozes an hour, with Tomorrow and Undo", async () => {
    forYou(true);
    const bodies = bulkBodies();
    mount("/");
    const panel = await openPanel();
    drag(rowOf(panel, ASK), -260);
    await waitFor(() =>
      expect(bodies()).toContainEqual(
        expect.objectContaining({
          action: "snooze",
          until: "1h",
          itemIds: [ASK],
        }),
      ),
    );
    // It leaves Needs you at once.
    await waitFor(() =>
      expect(
        within(panel)
          .getByRole("region", { name: "Needs you" })
          .querySelector(`[data-for-you-item="${ASK}"]`),
      ).toBeNull(),
    );
    const toastText = await findVisibleToast(
      /^Snoozed until (tomorrow at )?\d{1,2}:\d{2}\.$/,
    );
    const t = toastText.closest("[data-sonner-toast]") as HTMLElement;
    fireEvent.click(within(t).getByRole("button", { name: "Tomorrow" }));
    await waitFor(() =>
      expect(bodies()).toContainEqual(
        expect.objectContaining({ action: "snooze", until: "tomorrow" }),
      ),
    );
    expect(bodies()).toHaveLength(2); // Reschedule directly, with no intermediate wake.
    const updated = await findVisibleToast(/^Updated to tomorrow at 8:00\.$/);
    fireEvent.click(
      within(updated.closest("[data-sonner-toast]") as HTMLElement).getByRole(
        "button",
        { name: "Undo" },
      ),
    );
    await waitFor(() =>
      expect(bodies().at(-1)).toEqual({ action: "unsnooze", itemIds: [ASK] }),
    );
    await waitFor(() =>
      expect(
        within(panel)
          .getByRole("region", { name: "Needs you" })
          .querySelector(`[data-for-you-item="${ASK}"]`),
      ).not.toBeNull(),
    );
  });

  it("Pick time offers the design's three times", async () => {
    forYou(true);
    const bodies = bulkBodies();
    mount("/");
    const panel = await openPanel();
    const row = rowOf(panel, ASK);
    drag(row, -100);
    fireEvent.pointerDown(
      within(row).getByRole("button", { name: "Pick time" }),
      {
        button: 0,
        pointerType: "mouse",
      },
    );
    const items = await screen.findAllByRole("menuitem");
    expect(items.map((i) => i.textContent?.replace(/[\d:]+$/, ""))).toEqual([
      "In 1 hour",
      "In 3 hours",
      "Tomorrow morning",
    ]);
    fireEvent.click(screen.getByRole("menuitem", { name: /Tomorrow morning/ }));
    await waitFor(() =>
      expect(bodies()).toContainEqual(
        expect.objectContaining({ action: "snooze", until: "morning" }),
      ),
    );
  });

  it("a Later row reveals Wake now, and waking returns it to Needs you", async () => {
    forYou(true);
    const bodies = bulkBodies();
    mount("/");
    const panel = await openPanel();
    drag(rowOf(panel, ASK), -260);
    const line = await waitFor(() => {
      const el = panel.querySelector("[data-for-you-later-line]");
      expect(el).not.toBeNull();
      return el as HTMLElement;
    });
    fireEvent.click(line);
    const later = await waitFor(() => {
      const el = rowOf(panel, ASK);
      expect(el).not.toBeNull();
      return el;
    });
    // Mouse and keyboard: a Wake now button on the row.
    expect(
      within(later).getAllByRole("button", { name: "Wake now" }),
    ).toHaveLength(1);
    drag(later, -70);
    expect(later).toHaveAttribute("data-swipe", "open");
    const tray = later.querySelector('[data-swipe-tray="wake"]') as HTMLElement;
    fireEvent.click(within(tray).getByRole("button", { name: "Wake now" }));
    await waitFor(() =>
      expect(bodies().at(-1)).toEqual({ action: "unsnooze", itemIds: [ASK] }),
    );
    await findVisibleToast("Moved back to Needs you.");
    await waitFor(() =>
      expect(
        within(panel)
          .getByRole("region", { name: "Needs you" })
          .querySelector(`[data-for-you-item="${ASK}"]`),
      ).not.toBeNull(),
    );
  });

  it("mouse and keyboard: Later on the ask row, with the design's times", async () => {
    forYou(true);
    const bodies = bulkBodies();
    mount("/");
    const panel = await openPanel();
    const row = rowOf(panel, ASK);
    fireEvent.pointerDown(within(row).getByRole("button", { name: /Later/ }), {
      button: 0,
      pointerType: "mouse",
    });
    const items = await screen.findAllByRole("menuitem");
    expect(items.map((i) => i.firstChild?.textContent)).toEqual([
      "In 1 hour",
      "In 3 hours",
      "Tomorrow morning",
    ]);
    fireEvent.click(screen.getByRole("menuitem", { name: /In 1 hour/ }));
    await waitFor(() =>
      expect(bodies()).toContainEqual(
        expect.objectContaining({
          action: "snooze",
          until: "1h",
          itemIds: [ASK],
        }),
      ),
    );
    // The Later row says when it is back.
    fireEvent.click(
      await waitFor(() => {
        const el = panel.querySelector("[data-for-you-later-line]");
        expect(el).not.toBeNull();
        return el as HTMLElement;
      }),
    );
    await waitFor(() =>
      expect(rowOf(panel, ASK)).toHaveTextContent(
        /Back (tomorrow )?at \d{1,2}:\d{2} · /,
      ),
    );
  });

  it("updates never move", async () => {
    forYou(true);
    mount("/");
    const panel = await openPanel();
    const update = panel.querySelector(
      '[data-for-you-item][data-level="update"]',
    ) as HTMLElement;
    expect(update).not.toBeNull();
    drag(update, -260);
    expect(update).not.toHaveAttribute("data-swipe");
    expect(update.querySelector("[data-swipe-tray]")).toBeNull();
  });

  it("a mouse drag, or a touch from the left edge, moves nothing", async () => {
    forYou(true);
    const bodies = bulkBodies();
    mount("/");
    const panel = await openPanel();
    const row = rowOf(panel, ASK);
    drag(row, -260, { pointerType: "mouse" });
    expect(row).toHaveAttribute("data-swipe", "closed");
    drag(row, -260, { startX: 10 });
    expect(row).toHaveAttribute("data-swipe", "closed");
    expect(row.style.transform).toBe("");
    // An up or down move is a scroll, not a swipe.
    fireEvent.pointerDown(row, {
      pointerId: 9,
      pointerType: "touch",
      clientX: 300,
      clientY: 100,
    });
    fireEvent.pointerMove(row, {
      pointerId: 9,
      pointerType: "touch",
      clientX: 290,
      clientY: 140,
    });
    fireEvent.pointerUp(row, {
      pointerId: 9,
      pointerType: "touch",
      clientX: 200,
      clientY: 160,
    });
    expect(row).toHaveAttribute("data-swipe", "closed");
    await act(async () => {});
    expect(bodies()).toEqual([]);
  });
});
