import { DEFAULT_RUNTIME_FLAGS } from "@oa/shared";
import { fixtures } from "@oa/shared/mocks";
import { fireEvent, screen, waitFor } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { afterEach, describe, expect, it, vi } from "vitest";
import { frameChord, listenForNavigation } from "../src/layout/shortcuts";
import { navItems } from "../src/palette/groups";
import { installHarness, mount, server } from "./harness";

installHarness();

const routes = {
  l: "/",
  i: "/inbox",
  d: "/inbox?q=is%3Adecided",
  a: "/agents",
  s: "/settings/profile",
};

describe("G navigation", () => {
  let stop: () => void;
  afterEach(() => {
    stop?.();
    vi.useRealTimers();
  });

  it("uses the same five routes as the palette", () => {
    const access = {
      guest: false,
      canUseBus: true,
      decisionsEnabled: true,
      memoryEnabled: true,
    };
    const items = navItems(access);
    const go = vi.fn();
    stop = listenForNavigation(go, true, true);
    for (const [key, href] of Object.entries(routes)) {
      expect(items.find((i) => i.href === href)?.shortcut).toEqual([
        "G",
        key.toUpperCase(),
      ]);
      fireEvent.keyDown(window, { key: "g" });
      fireEvent.keyDown(window, { key });
      expect(go).toHaveBeenLastCalledWith(href);
    }
    expect(go).toHaveBeenCalledTimes(5);
  });

  it("accepts Shift held throughout or pressed between the keys", () => {
    const go = vi.fn();
    stop = listenForNavigation(go, false, false);
    fireEvent.keyDown(window, { key: "G", shiftKey: true });
    fireEvent.keyDown(window, { key: "I", shiftKey: true });
    fireEvent.keyDown(window, { key: "g" });
    fireEvent.keyDown(window, { key: "Shift", shiftKey: true });
    fireEvent.keyDown(window, { key: "L", shiftKey: true });
    expect(go.mock.calls).toEqual([["/inbox"], ["/"]]);
  });

  it("routes focused frame chords through the same overlay and access checks", () => {
    const go = vi.fn();
    stop = listenForNavigation(go, false, false);
    const frame = document.createElement("iframe");
    document.body.append(frame);
    try {
      frameChord(frame, "I");
      frame.focus();
      frameChord(frame, "A");
      frameChord(frame, "D");
      frame.setAttribute("role", "dialog");
      frameChord(frame, "L");
      expect(go).not.toHaveBeenCalled();
      frame.removeAttribute("role");
      frameChord(frame, "L");
      expect(go.mock.calls).toEqual([["/"]]);
    } finally {
      frame.remove();
    }
  });

  it("expires at 800 ms and cancels on intervening keys, modifiers, IME or loss of focus", () => {
    vi.useFakeTimers({ toFake: ["performance"] });
    const go = vi.fn();
    stop = listenForNavigation(go, true, true);
    const g = () => fireEvent.keyDown(window, { key: "g" });
    const l = () => fireEvent.keyDown(window, { key: "l" });
    g();
    vi.advanceTimersByTime(799);
    l();
    expect(go).toHaveBeenCalledWith("/");
    go.mockClear();
    g();
    vi.advanceTimersByTime(800);
    l();
    g();
    fireEvent.keyDown(window, { key: "Escape" });
    l();
    g();
    fireEvent.blur(window);
    l();
    for (const prop of [
      "ctrlKey",
      "altKey",
      "metaKey",
      "repeat",
      "isComposing",
    ]) {
      fireEvent.keyDown(window, { key: "g", [prop]: true });
      l();
      g();
      fireEvent.keyDown(window, { key: "l", [prop]: true });
      l();
    }
    expect(go).not.toHaveBeenCalled();
  });

  it("ignores unavailable destinations, editable targets and open overlays on either key", () => {
    const go = vi.fn();
    stop = listenForNavigation(go, false, false);
    for (const key of ["a", "d"]) {
      fireEvent.keyDown(window, { key: "g" });
      fireEvent.keyDown(window, { key });
    }
    const host = document.createElement("div");
    document.body.append(host);
    try {
      for (const html of [
        "<input>",
        "<textarea></textarea>",
        "<select></select>",
        '<div contenteditable="plaintext-only"></div>',
        '<div class="tiptap"></div>',
        '<div class="ProseMirror"></div>',
        '<div class="cm-editor"></div>',
      ]) {
        host.innerHTML = html;
        const el = host.firstElementChild as HTMLElement;
        fireEvent.keyDown(el, { key: "g" });
        fireEvent.keyDown(window, { key: "l" });
        fireEvent.keyDown(window, { key: "g" });
        fireEvent.keyDown(el, { key: "l" });
      }
      for (const role of ["dialog", "alertdialog", "menu", "listbox"]) {
        fireEvent.keyDown(window, { key: "g" });
        host.setAttribute("role", role);
        fireEvent.keyDown(window, { key: "l" });
        fireEvent.keyDown(window, { key: "g" });
        host.removeAttribute("role");
        fireEvent.keyDown(window, { key: "l" });
      }
      expect(go).not.toHaveBeenCalled();
    } finally {
      host.remove();
    }
  });
});

describe("Profile shortcut preference", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    localStorage.removeItem("oa:shortcuts");
  });
  const profile = (on: boolean) => {
    server.use(
      http.get("*/api/v1/me", () =>
        HttpResponse.json({
          ...fixtures.me,
          flags: { ...DEFAULT_RUNTIME_FLAGS, "app.command_palette": on },
        }),
      ),
    );
    return mount("/settings/profile");
  };
  it("leaves the existing UI and navigation in place before rollout", async () => {
    const router = profile(false);
    await screen.findByLabelText("Display name");
    expect(
      screen.queryByRole("switch", { name: "Keyboard shortcuts" }),
    ).toBeNull();
    fireEvent.keyDown(window, { key: "g" });
    expect(fireEvent.keyDown(window, { key: "i" })).toBe(true);
    expect(router.state.location.pathname).toBe("/settings/profile");
  });
  it.each([null, "off", "true"])(
    "keeps global shortcuts off for %s until explicit opt-in",
    async (stored) => {
      if (stored) localStorage.setItem("oa:shortcuts", stored);
      const router = profile(true);
      const toggle = await screen.findByRole("switch", {
        name: "Keyboard shortcuts",
      });
      expect(toggle).not.toBeChecked();
      for (const mod of ["ctrlKey", "metaKey"])
        expect(fireEvent.keyDown(window, { key: "k", [mod]: true })).toBe(true);
      fireEvent.keyDown(window, { key: "g" });
      expect(fireEvent.keyDown(window, { key: "i" })).toBe(true);
      expect(router.state.location.pathname).toBe("/settings/profile");
      fireEvent.click(toggle);
      expect(toggle).toBeChecked();
      expect(fireEvent.keyDown(window, { key: "k", metaKey: true })).toBe(
        false,
      );
      expect(
        await screen.findByRole("dialog", { name: "Command palette" }),
      ).toBeVisible();
    },
  );
  it("fails closed when the saved preference is unreadable", async () => {
    const get = Storage.prototype.getItem;
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(function (
      this: Storage,
      key,
    ) {
      if (key === "oa:shortcuts") throw new Error("blocked");
      return get.call(this, key);
    });
    profile(true);
    expect(
      await screen.findByRole("switch", { name: "Keyboard shortcuts" }),
    ).not.toBeChecked();
    expect(fireEvent.keyDown(window, { key: "k", ctrlKey: true })).toBe(true);
  });

  it("retains the previous preference on write failure and retries immediately", async () => {
    localStorage.setItem("oa:shortcuts", "on");
    profile(true);
    const toggle = await screen.findByRole("switch", {
      name: "Keyboard shortcuts",
    });
    expect(toggle).toBeChecked();
    vi.spyOn(Storage.prototype, "setItem").mockImplementationOnce(() => {
      throw new Error("blocked");
    });
    fireEvent.click(toggle);
    expect(toggle).toBeChecked();
    expect(await screen.findByText(/Couldn’t save shortcuts/)).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(toggle).not.toBeChecked());
    expect(localStorage.getItem("oa:shortcuts")).toBe("off");
    expect(screen.queryByText(/Couldn’t save shortcuts/)).toBeNull();
    fireEvent.click(toggle);
    expect(localStorage.getItem("oa:shortcuts")).toBe("on");
  });
});
