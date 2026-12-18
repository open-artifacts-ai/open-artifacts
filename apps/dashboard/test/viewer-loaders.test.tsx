import { fireEvent, render, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { CheckingSession } from "../src/handoff/Handoff";
import { TrayPlaceholder } from "../src/viewer/EmbeddedViewer";
import { FrameLoader } from "../src/viewer/FrameLoader";

const ring = () =>
  screen.getByRole("status", { name: "Loading artifact" }).querySelector("svg");

it("uses the same decorative ring during session, tray and frame loading", () => {
  const { rerender } = render(<CheckingSession />);
  const svg = ring();
  expect(svg).toHaveAttribute("aria-hidden", "true");
  expect(svg).toHaveAttribute("stroke-width", "4");
  expect(svg?.querySelector("circle:last-child")).toHaveAttribute(
    "stroke-dasharray",
    "42 90",
  );
  rerender(<TrayPlaceholder embedded={{ controls: null, openFull: null }} />);
  expect(ring()).toEqual(svg);
  const list = screen.getByRole("status", { name: "Loading comments" });
  expect(list.children).toHaveLength(3);
  expect(list.querySelectorAll(":scope > [aria-hidden=true]")).toHaveLength(3);
  expect(
    [...list.querySelectorAll(".body")].map((body) => body.childElementCount),
  ).toEqual([2, 1, 2, 3]);
  const props = { embed: false, timedOut: false, onRetry: vi.fn() };
  rerender(<FrameLoader {...props} show={false} />);
  expect(screen.queryByRole("status")).toBeNull();
  rerender(<FrameLoader {...props} show />);
  expect(ring()).toEqual(svg);
  rerender(<FrameLoader {...props} show timedOut />);
  expect(screen.queryByRole("status")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  expect(props.onRetry).toHaveBeenCalledOnce();
});

it("replaces both tray placeholders on failure and keeps navigation and retry available", () => {
  const retry = vi.fn();
  render(
    <TrayPlaceholder
      embedded={{
        controls: <button type="button">Close</button>,
        openFull: null,
        title: "Memo",
      }}
      retry={retry}
    />,
  );
  expect(screen.queryByRole("status")).toBeNull();
  expect(screen.getByRole("button", { name: "Close" })).toBeEnabled();
  expect(screen.getByRole("alert")).toHaveTextContent("Couldn’t open Memo");
  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  expect(retry).toHaveBeenCalledOnce();
});
