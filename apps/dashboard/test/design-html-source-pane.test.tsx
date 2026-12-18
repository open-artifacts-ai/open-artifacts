import { fireEvent, render, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import DesignHtmlSourcePane from "../src/viewer/DesignHtmlSourcePane";

vi.mock("../src/viewer/source/CodeMirrorEditor", () => ({
  CodeMirrorEditor: ({
    value,
    ariaLabel,
    onChange,
  }: {
    value: string;
    ariaLabel: string;
    onChange: (next: string) => void;
  }) => (
    <textarea
      aria-label={ariaLabel}
      data-test-source=""
      value={value}
      onChange={(event) => onChange(event.target.value)}
    />
  ),
}));

const mountPane = (text: string, loadKey: string, onApply = vi.fn()) => (
  <DesignHtmlSourcePane
    src="artboards/hero.html"
    version={Number(loadKey)}
    maxBytes={1000}
    loadKey={loadKey}
    load={async () => text}
    preview={null}
    previewSize={{ width: 100, height: 100 }}
    previewLabel="Saved"
    canApply
    saving={false}
    onApply={onApply}
    onClose={vi.fn()}
  />
);
const box = () =>
  document.querySelector("[data-test-source]") as HTMLTextAreaElement;
const APPLY = "[data-design-source-apply]";

it("a collaborator's new file never lets a dirty draft overwrite it: Apply waits for Reload latest", async () => {
  const onApply = vi.fn().mockResolvedValue(true);
  const { rerender, container } = render(mountPane("<p>a</p>", "1", onApply));
  await screen.findByDisplayValue("<p>a</p>");
  fireEvent.change(box(), { target: { value: "<p>mine</p>" } });
  rerender(mountPane("<p>theirs</p>", "2", onApply));
  await vi.waitFor(() =>
    expect(
      container.querySelector("[data-design-source-stale]"),
    ).not.toBeNull(),
  );
  expect(box().value).toBe("<p>mine</p>");
  const apply = container.querySelector(APPLY) as HTMLButtonElement;
  expect(apply.disabled).toBe(true);
  fireEvent.click(apply);
  expect(onApply).not.toHaveBeenCalled();
  fireEvent.click(
    container.querySelector("[data-design-source-reload]") as Element,
  );
  expect(box().value).toBe("<p>theirs</p>");
  expect(container.querySelector("[data-design-source-stale]")).toBeNull();
});

it("the user's own saved text arriving back is not a conflict", async () => {
  const onApply = vi.fn().mockResolvedValue(true);
  const { rerender, container } = render(mountPane("<p>a</p>", "1", onApply));
  await screen.findByDisplayValue("<p>a</p>");
  fireEvent.change(box(), { target: { value: "<p>mine</p>" } });
  fireEvent.click(container.querySelector(APPLY) as Element);
  await vi.waitFor(() => expect(onApply).toHaveBeenCalledWith("<p>mine</p>"));
  fireEvent.change(box(), { target: { value: "<p>mine, more</p>" } });
  rerender(mountPane("<p>mine</p>", "2", onApply));
  await vi.waitFor(() =>
    expect((container.querySelector(APPLY) as HTMLButtonElement).disabled).toBe(
      false,
    ),
  );
  expect(container.querySelector("[data-design-source-stale]")).toBeNull();
  expect(box().value).toBe("<p>mine, more</p>");
});
