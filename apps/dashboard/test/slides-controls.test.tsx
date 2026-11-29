import { fireEvent, render, screen, within } from "@testing-library/react";
import { useState } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { SlidesControls } from "../src/viewer/SlidesControls";

afterEach(() => vi.unstubAllGlobals());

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
        state={{ index: 0, count: 2, step: 0, steps: 0 }}
        reading={reading}
        setReading={setReading}
        send={send}
        onInteract={() => {}}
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
  expect(screen.getByRole("status")).toHaveTextContent("Slide 1 of 2");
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
