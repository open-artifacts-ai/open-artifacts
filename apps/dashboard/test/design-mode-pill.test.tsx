import { fireEvent, render, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { DocModeSwitcher } from "../src/viewer/doc/DocModeSwitcher";

it("offers only Editing and Viewing for a Design editor", async () => {
  const onChange = vi.fn();
  render(
    <DocModeSwitcher
      surface="design"
      suggesting={false}
      mode="editing"
      canEdit
      canComment
      onChange={onChange}
    />,
  );
  const trigger = screen.getByRole("button", { name: "Design mode: Editing" });
  fireEvent.keyDown(trigger, { key: "ArrowDown" });
  const picks = Array.from(document.querySelectorAll("[data-mode-pick]")).map(
    (el) => el.getAttribute("data-mode-pick"),
  );
  expect(picks).toEqual(["editing", "viewing"]);
  expect(screen.getByText("Edit artboards and layers directly")).toBeTruthy();
});

it("clamps a commenter to Viewing when suggesting is off", () => {
  render(
    <DocModeSwitcher
      surface="design"
      suggesting={false}
      mode="editing"
      canEdit={false}
      canComment
      onChange={vi.fn()}
    />,
  );
  expect(
    screen.getByRole("button", { name: "Design mode: Viewing" }),
  ).toHaveAttribute("data-doc-mode", "viewing");
});

it("shows the static Viewing pill for a reader", () => {
  const { container } = render(
    <DocModeSwitcher
      surface="design"
      suggesting={false}
      mode="editing"
      canEdit={false}
      canComment={false}
      onChange={vi.fn()}
    />,
  );
  expect(container.querySelector("[data-doc-mode-readonly]")).not.toBeNull();
  expect(container.querySelector("button")).toBeNull();
});
