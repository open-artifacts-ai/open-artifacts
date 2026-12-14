import { viewerPath } from "@oa/shared";
import { createHandlers } from "@oa/shared/mocks";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { toggleTheme } from "../src/palette/actions";
import { Appearance } from "../src/settings/Appearance";
import {
  effectiveTheme,
  installThemeSync,
  saveTheme,
  themePreference,
} from "../src/theme";
import { arts, installHarness, mount, server } from "./harness";
import { FIRST_LOAD_MS } from "./timeouts";

installHarness();

afterEach(() => {
  vi.restoreAllMocks();
  localStorage.removeItem("oa:theme");
  delete document.documentElement.dataset.theme;
});

const radio = (name: string) => screen.getByRole("radio", { name });

it("keeps Profile and the session-only shortcut unchanged when the flag is off", async () => {
  mount("/settings/profile");
  await screen.findByLabelText("Display name", {}, { timeout: FIRST_LOAD_MS });
  expect(screen.queryByRole("radiogroup", { name: "Appearance" })).toBeNull();
  toggleTheme(false);
  expect(themePreference()).toBe("dark");
  expect(localStorage.getItem("oa:theme")).toBeNull();
});

it("keeps a Profile draft and the previous selection through a failed write and retry", async () => {
  server.use(...createHandlers({ flags: { "settings.theme_picker": true } }));
  mount("/settings/profile");
  const name = await screen.findByLabelText(
    "Display name",
    {},
    { timeout: FIRST_LOAD_MS },
  );
  fireEvent.change(name, { target: { value: "Unsubmitted name" } });
  fireEvent.click(radio("Dark"));
  await waitFor(() => expect(radio("Dark")).toBeChecked());
  vi.spyOn(Storage.prototype, "setItem").mockImplementationOnce(() => {
    throw new DOMException("Full", "QuotaExceededError");
  });
  fireEvent.click(radio("Light"));
  expect(screen.getByRole("alert")).toHaveTextContent(
    "Couldn’t save appearance. Your last choice is still active.",
  );
  expect(radio("Dark")).toBeChecked();
  expect(radio("Dark")).toHaveFocus();
  expect(effectiveTheme()).toBe("dark");
  expect(localStorage.getItem("oa:theme")).toBe("dark");
  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  await waitFor(() => expect(radio("Light")).toBeChecked());
  expect(screen.queryByRole("alert")).toBeNull();
  expect(localStorage.getItem("oa:theme")).toBe("light");
  expect(name).toHaveValue("Unsubmitted name");
});

it("tracks the palette and local storage changes including reset, invalid data and clear", async () => {
  localStorage.setItem("oa:theme", "dark");
  const stop = installThemeSync();
  try {
    render(<Appearance />);
    expect(radio("Dark")).toBeChecked();
    toggleTheme();
    await waitFor(() => expect(radio("Light")).toBeChecked());
    expect(localStorage.getItem("oa:theme")).toBe("light");
    fireEvent.click(radio("System"));
    await waitFor(() => expect(radio("System")).toBeChecked());
    expect(localStorage.getItem("oa:theme")).toBe("system");
    expect(document.documentElement).not.toHaveAttribute("data-theme");
    for (const value of ["dark", "invalid", "light", null]) {
      if (value) localStorage.setItem("oa:theme", value);
      else localStorage.removeItem("oa:theme");
      window.dispatchEvent(
        new StorageEvent("storage", {
          key: value ? "oa:theme" : null,
          newValue: value,
          storageArea: localStorage,
        }),
      );
      const expected =
        value === "light" ? "Light" : value === "dark" ? "Dark" : "System";
      await waitFor(() => expect(radio(expected)).toBeChecked());
    }
  } finally {
    stop();
  }
});

it("forwards the effective theme to a mounted viewer frame", async () => {
  const page = arts.find((a) => a.title === "Landing page");
  if (!page) throw new Error("Missing Landing page fixture");
  mount(viewerPath(page.id));
  const frame = await waitFor(
    () => {
      const f = document.querySelector<HTMLIFrameElement>("iframe[src]");
      if (!f?.contentWindow) throw new Error("No viewer frame");
      return f;
    },
    { timeout: FIRST_LOAD_MS },
  );
  fireEvent.load(frame);
  const target = frame.contentWindow as Window;
  const post = vi.spyOn(target, "postMessage").mockImplementation(() => {});
  window.dispatchEvent(
    new MessageEvent("message", {
      source: target,
      origin: "null",
      data: {
        oa: 1,
        type: "hello",
        protocol: 1,
        kind: "html",
        nonce: /#oa=([\w-]{22})$/.exec(frame.src)?.[1],
      },
    }),
  );
  for (const choice of ["dark", "system"] as const) {
    saveTheme(choice);
    await waitFor(() =>
      expect(post).toHaveBeenCalledWith(
        { oa: 1, type: "theme", theme: choice === "system" ? "light" : "dark" },
        "*",
      ),
    );
    post.mockClear();
  }
});
