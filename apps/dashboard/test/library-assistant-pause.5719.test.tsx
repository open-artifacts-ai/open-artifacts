import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { HOSTED_AI_FLAG } from "@oa/shared";
import { fixtures } from "@oa/shared/mocks/fixtures";
import { fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { qk } from "../src/api/queries";
import { LibraryAssistant } from "../src/library/assistant/LibraryAssistant";
import { installHarness, lastClient, wrapper } from "./harness";

// #5803: "Pause border" was removed from the panel header while keeping OS
// prefers-reduced-motion support on the pill's animated rim (#5719).
installHarness();
const STALE_KEY = "oa.library.rim-paused";

const me = {
  ...fixtures.me,
  canConnect: true,
  flags: { ...fixtures.me.flags, [HOSTED_AI_FLAG]: true },
};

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

function mount() {
  render(<Harness />, { wrapper });
  lastClient.setQueryData(qk.me, me);
}

const pill = () => screen.getByRole("button", { name: "Open Assistant" });
const openPanel = () => fireEvent.click(pill());
const close = () => screen.getByRole("button", { name: "Close" });

afterEach(() => {
  localStorage.clear();
  vi.restoreAllMocks();
});

describe("the pill rim without a Pause border control (#5803)", () => {
  it("never renders Pause border or Resume border in the panel header", () => {
    mount();
    openPanel();
    expect(screen.queryByRole("button", { name: /border$/i })).toBeNull();
    expect(close().classList.contains("oa-lib-push")).toBe(true);
    expect(close().previousElementSibling?.tagName).toBe("SMALL");
  });

  it("ignores stale rim-paused storage and keeps the rim element", () => {
    localStorage.setItem(STALE_KEY, "1");
    mount();
    expect(pill().hasAttribute("data-rim-paused")).toBe(false);
    expect(pill().querySelector(".oa-lib-rim")).not.toBeNull();
    openPanel();
    expect(screen.queryByRole("button", { name: /border$/i })).toBeNull();
    fireEvent.click(close());
    expect(pill().hasAttribute("data-rim-paused")).toBe(false);
    expect(pill().querySelector(".oa-lib-rim")).not.toBeNull();
  });

  it("still honors prefers-reduced-motion in the stylesheet", () => {
    const css = readFileSync(
      resolve(
        import.meta.dirname,
        "../src/library/assistant/libraryAssistant.css",
      ),
      "utf8",
    );
    expect(css).not.toContain("data-rim-paused");
    expect(css).not.toContain("oa-lib-motion");
    expect(css).toMatch(
      /@media\s*\(prefers-reduced-motion:\s*reduce\)\s*\{[\s\S]*?\.oa-lib-open\s*\{[^}]*transition:\s*none;/,
    );
    expect(css).toMatch(
      /@media\s*\(prefers-reduced-motion:\s*reduce\)\s*\{[\s\S]*?\.oa-lib-rim::before\s*\{[^}]*display:\s*none;/,
    );
  });
});
