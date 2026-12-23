import { HOSTED_AI_FLAG } from "@oa/shared";
import { fixtures } from "@oa/shared/mocks/fixtures";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { qk } from "../src/api/queries";
import { LibraryAssistant } from "../src/library/assistant/LibraryAssistant";
import { installHarness, lastClient, wrapper } from "./harness";

// #5709: the open panel follows the phone keyboard through the visual viewport.
installHarness();

const me = {
  ...fixtures.me,
  canConnect: true,
  flags: { ...fixtures.me.flags, [HOSTED_AI_FLAG]: true },
};
const real = window.visualViewport;
const root = () => document.documentElement.style;

function viewport(height: number) {
  const vv = Object.assign(new EventTarget(), {
    height,
    offsetTop: 0,
    scale: 1,
  });
  Object.defineProperty(window, "visualViewport", {
    configurable: true,
    value: vv,
  });
  return (next: number, offsetTop = 0) =>
    act(() => {
      Object.assign(vv, { height: next, offsetTop });
      vv.dispatchEvent(new Event("resize"));
    });
}

afterEach(() => {
  Object.defineProperty(window, "visualViewport", {
    configurable: true,
    value: real,
  });
});

function Harness() {
  const [open, setOpen] = useState(false);
  return (
    <LibraryAssistant
      destination={{ label: "Library", readOnly: false }}
      docs
      slides
      open={open}
      onOpenChange={setOpen}
      hidden={false}
      onCreated={vi.fn()}
    />
  );
}

describe("the Assistant panel and the phone keyboard (#5709)", () => {
  it("publishes the keyboard metrics only while the panel is open", () => {
    const resize = viewport(window.innerHeight);
    render(<Harness />, { wrapper });
    lastClient.setQueryData(qk.me, me);
    expect(root().getPropertyValue("--oa-kb")).toBe("");

    fireEvent.click(screen.getByRole("button", { name: "Open Assistant" }));
    const panel = screen.getByRole("dialog");
    expect(panel.hasAttribute("data-keyboard")).toBe(false);

    resize(window.innerHeight - 300, 100);
    expect(panel.hasAttribute("data-keyboard")).toBe(true);
    expect(root().getPropertyValue("--oa-kb")).toBe("200px");
    expect(root().getPropertyValue("--oa-vvh")).toBe(
      `${(window.innerHeight - 300) / 100}px`,
    );

    resize(window.innerHeight);
    expect(panel.hasAttribute("data-keyboard")).toBe(false);
    expect(root().getPropertyValue("--oa-kb")).toBe("0px");

    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(root().getPropertyValue("--oa-kb")).toBe("");
    expect(root().getPropertyValue("--oa-vvh")).toBe("");
  });
});
