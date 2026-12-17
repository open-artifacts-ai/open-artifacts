import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { WindowControls } from "../../src/renderer/components/WindowControls.tsx";

describe("WindowControls", () => {
  it("keeps the caption buttons in order as direct children of the control group", () => {
    const { container } = render(<WindowControls />);
    const buttons = screen.getAllByRole("button");
    expect(
      Array.from(container.querySelectorAll(".oa-win-ctl > button")),
    ).toEqual(buttons);
    expect(
      buttons.map((button) => [
        button.getAttribute("aria-label"),
        button.textContent,
      ]),
    ).toEqual([
      ["Minimize window", "−"],
      ["Maximize window", "□"],
      ["Close window", "✕"],
    ]);
    for (const button of buttons) {
      expect(button).toHaveAttribute("type", "button");
      expect(button).toBeDisabled();
    }
  });

  const actions = ["Minimize", "Maximize", "Close"] as const;
  it.each(actions)(
    "disables only %s when its handler is missing",
    (missing) => {
      const clicked = vi.fn();
      const handler = (action: (typeof actions)[number]) =>
        action === missing ? undefined : () => clicked(action);
      render(
        <WindowControls
          onWindowMinimize={handler("Minimize")}
          onWindowMaximize={handler("Maximize")}
          onWindowClose={handler("Close")}
        />,
      );

      for (const action of actions) {
        const button = screen.getByRole("button", { name: `${action} window` });
        if (action === missing) expect(button).toBeDisabled();
        else expect(button).toBeEnabled();
        fireEvent.click(button);
      }
      expect(clicked.mock.calls.flat()).toEqual(
        actions.filter((action) => action !== missing),
      );
    },
  );
});
