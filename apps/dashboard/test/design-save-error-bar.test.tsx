import { fireEvent, render, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { DesignSaveErrorBar } from "../src/viewer/DesignSaveErrorBar";

const handlers = () => ({
  onDiscard: vi.fn(),
  onReloadLatest: vi.fn(),
});

it("renders nothing without an error", () => {
  const { container } = render(
    <DesignSaveErrorBar error={null} {...handlers()} />,
  );
  expect(container.firstChild).toBeNull();
});

it("names the published version and the edited target on a conflict", () => {
  const h = handlers();
  const { container } = render(
    <DesignSaveErrorBar
      error={{ kind: "conflict", message: "x" }}
      target="Hero"
      currentVersion={7}
      {...h}
    />,
  );
  const bar = container.querySelector("[data-design-save-error]");
  expect(bar?.getAttribute("role")).toBe("alert");
  expect(bar?.getAttribute("data-error-kind")).toBe("conflict");
  expect(bar?.textContent).toContain(
    "Save conflict (409): Another collaborator published v7 while you edited Hero.",
  );
  fireEvent.click(screen.getByRole("button", { name: "Reload latest" }));
  expect(h.onReloadLatest).toHaveBeenCalledOnce();
  fireEvent.click(screen.getByRole("button", { name: "Discard change" }));
  expect(h.onDiscard).toHaveBeenCalledOnce();
  expect(container.querySelector("[data-design-retry]")).toBeNull();
});

it("offers Retry on a plain error", () => {
  const onRetry = vi.fn();
  const { container } = render(
    <DesignSaveErrorBar
      error={{ kind: "error", message: "Network down" }}
      onRetry={onRetry}
      retryLabel="Retry Canvas change"
      {...handlers()}
    />,
  );
  expect(container.textContent).toContain("Network down");
  fireEvent.click(screen.getByRole("button", { name: "Retry Canvas change" }));
  expect(onRetry).toHaveBeenCalledOnce();
});
