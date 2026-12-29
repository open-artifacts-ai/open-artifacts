import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { useState } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { SlidesControls } from "../src/viewer/SlidesControls";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("reads version-specific text in manifest order and returns focus on Escape", async () => {
  const fetchManifest = vi.fn(async () =>
    Response.json({
      schemaVersion: 1,
      assets: [],
      slides: [
        {
          id: "start",
          title: "Cover",
          text: "<b>Ordinary text</b>",
          alt: ["Chart"],
        },
        { id: "end", title: "Closing", text: "Summary", alt: [] },
      ],
    }),
  );
  vi.stubGlobal("fetch", fetchManifest);
  const send = vi.fn();
  function Harness() {
    const [reading, setReading] = useState(false);
    return (
      <SlidesControls
        id="deck"
        version={2}
        loaded
        state={{ index: 0, count: 2, step: 1, steps: 2 }}
        reading={reading}
        setReading={setReading}
        send={send}
        onInteract={() => {}}
        presenting={false}
        onPresent={() => {}}
      />
    );
  }
  render(<Harness />);
  expect(fetchManifest).toHaveBeenCalledWith(
    "/api/v1/artifacts/deck/versions/2/files/slides.json",
    expect.objectContaining({ credentials: "same-origin" }),
  );
  expect(send).toHaveBeenCalledWith("state");
  const readerButton = await screen.findByRole("button", {
    name: "Read slide text",
  });
  expect(screen.getByRole("status")).toHaveAccessibleName(
    "Slide 1 of 2, step 1 of 2",
  );
  fireEvent.keyDown(screen.getByRole("button", { name: "Next" }), {
    key: "ArrowRight",
  });
  expect(send).toHaveBeenLastCalledWith("next");
  fireEvent.click(readerButton);
  const reader = within(screen.getByRole("region", { name: "Slide text" }));
  expect(reader.getByRole("heading", { name: "Slide text" })).toHaveFocus();
  expect(
    reader
      .getAllByRole("heading", { level: 3 })
      .map((node) => node.textContent),
  ).toEqual(["Cover", "Closing"]);
  expect(reader.getByText("<b>Ordinary text</b>")).toBeVisible();
  expect(reader.getByText("Chart")).toBeVisible();
  fireEvent.keyDown(reader.getByRole("heading", { name: "Slide text" }), {
    key: "Escape",
  });
  expect(readerButton).toHaveFocus();
});

it("rejects an invalid manifest before exposing playback or reading controls", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => Response.json({ schemaVersion: 2, slides: [] })),
  );
  render(
    <SlidesControls
      id="deck"
      version={1}
      loaded
      state={{ index: 0, count: 2, step: 0, steps: 0 }}
      reading={false}
      setReading={() => {}}
      send={() => {}}
      onInteract={() => {}}
      presenting={false}
      onPresent={() => {}}
    />,
  );
  expect(
    await screen.findByText(
      "This version’s slide information couldn’t be read.",
    ),
  ).toBeVisible();
  expect(screen.getByRole("button", { name: "Next" })).toHaveAttribute(
    "aria-disabled",
    "true",
  );
  expect(screen.queryByRole("button", { name: "Read slide text" })).toBeNull();
});

it("offers a presentation action, keeps progress visible, and announces the end", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () =>
      Response.json({
        schemaVersion: 1,
        assets: [],
        slides: [{ id: "last", title: "Closing", text: "Thank you", alt: [] }],
      }),
    ),
  );
  const onPresent = vi.fn();
  const onOpenPresenter = vi.fn();
  const { rerender } = render(
    <SlidesControls
      id="deck"
      version={1}
      loaded
      state={{ index: 0, count: 1, step: 0, steps: 0 }}
      reading={false}
      setReading={() => {}}
      send={() => {}}
      onInteract={() => {}}
      presenting={false}
      onPresent={onPresent}
    />,
  );
  fireEvent.click(await screen.findByRole("button", { name: "Present" }));
  expect(onPresent).toHaveBeenCalledOnce();
  rerender(
    <SlidesControls
      id="deck"
      version={1}
      loaded
      state={{ index: 0, count: 1, step: 0, steps: 0 }}
      reading={false}
      setReading={() => {}}
      send={() => {}}
      onInteract={() => {}}
      presenting
      onPresent={onPresent}
      canPresenter
      onOpenPresenter={onOpenPresenter}
      presenterError="Allow pop-ups to open Presenter view."
    />,
  );
  fireEvent.click(screen.getByRole("button", { name: "Presenter view" }));
  expect(onOpenPresenter).toHaveBeenCalledOnce();
  expect(screen.getByRole("alert")).toHaveTextContent("Allow pop-ups");
  expect(
    screen.getByRole("button", { name: "Exit presentation" }),
  ).toBeVisible();
  expect(screen.getByText("Slide 1 of 1")).toBeVisible();
  expect(screen.getByText("End of presentation")).toBeVisible();
  expect(screen.queryByRole("button", { name: "Read slide text" })).toBeNull();
  rerender(
    <SlidesControls
      id="deck"
      version={1}
      loaded
      state={{ index: 0, count: 1, step: 0, steps: 0 }}
      reading={false}
      setReading={() => {}}
      send={() => {}}
      onInteract={() => {}}
      presenting={false}
      onPresent={onPresent}
    />,
  );
  expect(screen.getByRole("button", { name: "Present" })).toHaveFocus();
});

it("shows calm guidance when a deck has no slide player and keeps Read slide text available", async () => {
  vi.useFakeTimers();
  vi.stubGlobal(
    "fetch",
    vi.fn(async () =>
      Response.json({
        schemaVersion: 1,
        assets: [],
        slides: [{ id: "title", title: "Cover", text: "Hello", alt: [] }],
      }),
    ),
  );
  render(
    <SlidesControls
      id="deck"
      version={1}
      loaded
      reading={false}
      setReading={() => {}}
      send={() => {}}
      onInteract={() => {}}
      presenting={false}
      onPresent={() => {}}
    />,
  );
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    vi.advanceTimersByTime(3_000);
  });
  expect(
    screen.getByText(
      "Slide controls aren’t available for this deck. You can still read slide text below or use the deck’s own navigation.",
    ),
  ).toBeVisible();
  expect(screen.queryByText(/incompatible/i)).toBeNull();
  expect(screen.getByRole("button", { name: "Read slide text" })).toBeVisible();
});

it("reports a slide count mismatch when player state disagrees with slides.json", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () =>
      Response.json({
        schemaVersion: 1,
        assets: [],
        slides: [{ id: "only", title: "Only slide", text: "", alt: [] }],
      }),
    ),
  );
  render(
    <SlidesControls
      id="deck"
      version={1}
      loaded
      state={{ index: 0, count: 2, step: 0, steps: 0 }}
      reading={false}
      setReading={() => {}}
      send={() => {}}
      onInteract={() => {}}
      presenting={false}
      onPresent={() => {}}
    />,
  );
  expect(
    await screen.findByText("This deck’s slides don’t match slides.json."),
  ).toBeVisible();
  expect(screen.queryByText(/incompatible/i)).toBeNull();
});

function footerProps() {
  return {
    id: "deck",
    version: 1,
    loaded: true,
    reading: false,
    presenting: false,
    setReading: vi.fn(),
    send: vi.fn(),
    onInteract: vi.fn(),
    onPresent: vi.fn(),
    state: { index: 11, count: 12, step: 0, steps: 0 },
    deckOverride: {
      schemaVersion: 1 as const,
      assets: [],
      slides: Array.from({ length: 12 }, (_, index) => ({
        id: `slide-${index}`,
        title: "Slide",
        text: "",
        alt: [],
      })),
    },
  };
}

function idleLive() {
  return {
    active: null,
    mine: false,
    ready: true,
    busy: null,
    error: "",
    start: vi.fn(),
    end: vi.fn(),
    retry: vi.fn(),
  };
}

it("keeps the promised reader available after a player timeout with live enabled", () => {
  vi.useFakeTimers();
  render(
    <SlidesControls {...footerProps()} state={undefined} live={idleLive()} />,
  );
  act(() => vi.advanceTimersByTime(3000));
  expect(screen.getByText(/You can still read slide text/)).toBeVisible();
  expect(screen.queryByRole("button", { name: "Go live" })).toBeNull();
  expect(screen.getByRole("button", { name: "Read slide text" })).toBeVisible();
});

it("keeps the 12-slide reader label at 390px and a labeled way back when live becomes available", () => {
  vi.stubGlobal("innerWidth", 390);
  const props = footerProps();
  const { rerender } = render(<SlidesControls {...props} />);
  expect(screen.getByRole("button", { name: "Read slide text" })).toHaveClass(
    "extra",
  );
  expect(screen.getByRole("button", { name: "Present" })).toBeVisible();
  rerender(<SlidesControls {...props} reading />);
  expect(
    screen.getByRole("button", { name: "Back to slides" }),
  ).not.toHaveAttribute("class");
  rerender(<SlidesControls {...props} reading live={idleLive()} />);
  expect(screen.queryByRole("button", { name: "Go live" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Back to slides" }));
  expect(props.setReading).toHaveBeenCalledWith(false);
});

it("marks interaction before presenting and going live", () => {
  const props = footerProps();
  const live = idleLive();
  render(<SlidesControls {...props} live={live} />);
  fireEvent.click(screen.getByRole("button", { name: "Go live" }));
  expect(props.onInteract).toHaveBeenCalledBefore(props.onPresent);
  expect(props.onPresent).toHaveBeenCalledBefore(live.start);
});

it("delegates Go live to onGoLive after onInteract when provided", () => {
  const props = footerProps();
  const live = idleLive();
  const onGoLive = vi.fn();
  render(<SlidesControls {...props} live={live} onGoLive={onGoLive} />);
  fireEvent.click(screen.getByRole("button", { name: "Go live" }));
  expect(props.onInteract).toHaveBeenCalledBefore(onGoLive);
  expect(props.onPresent).not.toHaveBeenCalled();
  expect(live.start).not.toHaveBeenCalled();
});

it("observes row and label widths and collapses secondary labels before the primary action", () => {
  vi.useFakeTimers();
  const observe = vi.fn();
  const disconnect = vi.fn();
  let resize = () => {};
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe = observe;
      disconnect = disconnect;
      constructor(callback: () => void) {
        resize = callback;
      }
    },
  );
  const props = footerProps();
  const { rerender } = render(<SlidesControls {...props} />);

  const row = observe.mock.calls[0][0] as HTMLElement;
  expect(row).toHaveClass("oa-slide-row");
  const label = row.querySelector("button > span") as HTMLElement;
  expect(observe).toHaveBeenCalledWith(label);
  expect(observe).toHaveBeenCalledWith(row.querySelector("output"));
  let width = 390;
  let labelWidth = 100;
  vi.spyOn(row, "getBoundingClientRect").mockImplementation(
    () => new DOMRect(0, 0, width),
  );
  vi.spyOn(label, "getBoundingClientRect").mockImplementation(
    () => new DOMRect(0, 0, row.dataset.tight ? 44 : labelWidth),
  );
  Object.defineProperties(row, {
    clientWidth: { get: () => width },
    scrollWidth: { get: () => (row.dataset.tight ? 360 : 280 + labelWidth) },
  });
  resize();
  vi.advanceTimersToNextFrame();
  expect(row.dataset.tight).toBeUndefined();
  labelWidth = 120;
  resize();
  vi.advanceTimersToNextFrame();
  expect(row.dataset.tight).toBe("secondary");
  const frames = vi.getTimerCount();
  resize();
  expect(vi.getTimerCount()).toBe(frames);
  rerender(<SlidesControls {...props} onInteract={vi.fn()} />);
  expect(disconnect).not.toHaveBeenCalled();
  width = 340;
  resize();
  vi.advanceTimersToNextFrame();
  expect(row.dataset.tight).toBe("all");
  width = 410;
  resize();
  vi.advanceTimersToNextFrame();
  expect(row.dataset.tight).toBeUndefined();
});
