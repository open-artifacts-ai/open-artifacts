import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import { DesignCanvasToolbar } from "../src/viewer/DesignCanvasToolbar";

afterEach(cleanup);

function pill(editSourceDisabled = false) {
  return render(
    <div className="oa-float-pill" data-tight="">
      <DesignCanvasToolbar
        addDisabled={false}
        duplicateDisabled={false}
        addElementDisabled={false}
        hand={false}
        setHand={vi.fn()}
        chrome={{
          zoom: <span />,
          onPresent: vi.fn(),
          pin: { on: false, set: vi.fn() },
          editSource: {
            onToggle: vi.fn(),
            active: false,
            disabled: editSourceDisabled,
            title: editSourceDisabled ? "Select an HTML Artboard" : undefined,
          },
          ask: <button type="button">Ask Agent Ctrl+J</button>,
        }}
      />
    </div>,
  );
}

test("the tight pill keeps accessible names for Pin and Edit source", () => {
  pill();
  expect(screen.getByRole("button", { name: "Pin" })).toBeTruthy();
  const edit = screen.getByRole("button", { name: "Edit source" });
  expect(edit.getAttribute("title")).toBe("Edit source");
  expect(edit.querySelector(".oa-fb-label")?.textContent).toBe("Edit source");
  // Pill order: Pin comes before Edit source, and Ask comes last.
  const buttons = [...document.querySelectorAll("button")].map(
    (b) => b.getAttribute("aria-label") ?? b.textContent,
  );
  expect(buttons.indexOf("Pin")).toBeLessThan(buttons.indexOf("Edit source"));
  expect(buttons.indexOf("Edit source")).toBeLessThan(
    buttons.indexOf("Ask Agent Ctrl+J"),
  );
});

test("a disabled Edit source keeps its name and explains itself in the title", () => {
  pill(true);
  const edit = screen.getByRole("button", { name: "Edit source" });
  expect(edit.getAttribute("title")).toBe("Select an HTML Artboard");
});
