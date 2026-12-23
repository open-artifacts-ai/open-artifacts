import { HOSTED_AI_FLAG } from "@oa/shared";
import { fixtures } from "@oa/shared/mocks/fixtures";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { qk } from "../src/api/queries";
import { LibraryAssistant } from "../src/library/assistant/LibraryAssistant";
import { installHarness, lastClient, wrapper } from "./harness";

// #5719: "Pause border" in the panel header stills the pill's rim.
installHarness();
const KEY = "oa.library.rim-paused";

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
const close = () =>
  fireEvent.click(screen.getByRole("button", { name: "Close" }));
const control = (name: "Pause border" | "Resume border") =>
  screen.queryByRole("button", { name });

/** The system's reduced-motion setting, changeable while mounted. */
function motionSetting(reduce: boolean) {
  const real = window.matchMedia;
  const listeners = new Set<() => void>();
  let reduced = reduce;
  vi.spyOn(window, "matchMedia").mockImplementation((query) => {
    const list = real(query);
    if (!query.includes("prefers-reduced-motion")) return list;
    return {
      ...list,
      get matches() {
        return reduced;
      },
      addEventListener: (_: string, f: () => void) => listeners.add(f),
      removeEventListener: (_: string, f: () => void) => listeners.delete(f),
    } as unknown as MediaQueryList;
  });
  return (next: boolean) => {
    reduced = next;
    for (const f of listeners) f();
  };
}

afterEach(() => vi.restoreAllMocks());

describe("the pill's border pause (#5719)", () => {
  it("sits just before Close and leaves the closed pill alone", () => {
    mount();
    expect(control("Pause border")).toBeNull();
    openPanel();
    expect(control("Pause border")?.nextElementSibling).toBe(
      screen.getByRole("button", { name: "Close" }),
    );
  });

  it("pauses, resumes and keeps the choice on this device", () => {
    mount();
    openPanel();
    fireEvent.click(control("Pause border") as HTMLElement);
    expect(localStorage.getItem(KEY)).toBe("1");
    close();
    expect(pill().hasAttribute("data-rim-paused")).toBe(true);

    // A fresh page reads it back.
    cleanup();
    mount();
    expect(pill().hasAttribute("data-rim-paused")).toBe(true);
    openPanel();
    fireEvent.click(control("Resume border") as HTMLElement);
    expect(localStorage.getItem(KEY)).toBeNull();
    expect(control("Pause border")).not.toBeNull();
    close();
    expect(pill().hasAttribute("data-rim-paused")).toBe(false);
  });

  it("is omitted under reduced motion, keeping the choice", () => {
    localStorage.setItem(KEY, "1");
    const setReduced = motionSetting(true);
    mount();
    openPanel();
    expect(control("Resume border")).toBeNull();
    expect(control("Pause border")).toBeNull();
    expect(localStorage.getItem(KEY)).toBe("1");
    // The setting goes off: the member's own pause still holds.
    act(() => setReduced(false));
    expect(control("Resume border")).not.toBeNull();
  });

  it("still pauses when storage is blocked", () => {
    const blocked = () => {
      throw new Error("blocked");
    };
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(blocked);
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(blocked);
    mount();
    openPanel();
    fireEvent.click(control("Pause border") as HTMLElement);
    close();
    expect(pill().hasAttribute("data-rim-paused")).toBe(true);
  });
});
