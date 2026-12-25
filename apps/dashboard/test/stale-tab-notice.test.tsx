import { DASHBOARD_AUTO_RELOAD_FLAG } from "@oa/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AUTO_RELOAD_ATTEMPTED,
  dashboardBuild,
} from "../src/api/dashboardBuild";
import { qk } from "../src/api/queries";
import { reloadState } from "../src/layout/reloadSafety";
import { StaleTabNotice } from "../src/layout/StaleTabNotice";
import { saveCommentDraft } from "../src/viewer/comments/draftStorage";
import { dropLost, putLost } from "../src/viewer/comments/lostPosts";

afterEach(() => {
  sessionStorage.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("stale tab notice (#4951)", () => {
  it("keeps the rollout passive and announces only when the user has left the editor", async () => {
    const request = vi.spyOn(globalThis, "fetch");
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe() {}
        disconnect() {}
      },
    );
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(
      new DOMRect(100, 300, 255, 46),
    );
    const client = new QueryClient();
    const flags = (on: boolean) =>
      client.setQueryData(qk.me, {
        user: { id: "reader" },
        flags: { [DASHBOARD_AUTO_RELOAD_FLAG]: on },
      });
    flags(false);
    const { container } = render(
      <QueryClientProvider client={client}>
        <textarea aria-label="Note" />
        <StaleTabNotice />
      </QueryClientProvider>,
    );
    const input = screen.getByRole("textbox") as HTMLTextAreaElement;
    input.value = "Selected text";
    input.focus();
    input.setSelectionRange(0, 8);
    // Trigger the fallback notice (loop-guard hit for this build).
    sessionStorage.setItem(AUTO_RELOAD_ATTEMPTED, "995.0.0");
    act(() => dashboardBuild.report("995.0.0"));
    expect(container.querySelector(".oa-reload-notice")).toBeNull();
    act(() => {
      flags(true);
    });
    const status = await screen.findByRole("status");
    expect(status).toBeEmptyDOMElement();
    expect(input).toHaveFocus();
    expect(input.selectionEnd).toBe(8);
    act(() => input.blur());
    await waitFor(() => expect(status).toHaveTextContent("Update available"));
    const reload = screen.getByRole("button", { name: "Reload" });
    expect(reload).toBeEnabled();

    // Insert pending work and tap in the very same task, before the DOM
    // observer has a chance to disable the button.
    const editor = document.createElement("div");
    editor.dataset.reloadGuard = "saving";
    container.append(editor);
    fireEvent.click(reload);
    expect(reload).toBeDisabled();
    expect(reload).toHaveAccessibleDescription("Waiting for changes to save.");
    editor.remove();
    await waitFor(() => expect(reload).toBeEnabled());
    act(() => putLost("lost", { text: "unsent", error: new Error("offline") }));
    try {
      expect(reload).toHaveAccessibleDescription(
        "Finish your edits before reloading.",
      );
    } finally {
      act(() => dropLost("lost"));
    }
    expect(reload).toBeEnabled();
    fireEvent.click(screen.getByRole("button", { name: "Dismiss update" }));
    expect(screen.queryByRole("region")).toBeNull();
    expect(request).not.toHaveBeenCalled();
  });

  it("blocks active editing, Ask undo, uploads and only the current viewer's stored drafts", () => {
    const client = new QueryClient();
    const { container, rerender } = render(<div data-oa-inline-editing="" />);
    const bar = document.createElement("section");
    vi.spyOn(bar, "getBoundingClientRect").mockReturnValue(
      new DOMRect(100, 300, 255, 46),
    );
    const check = () => reloadState(client, bar, "reader");
    expect(check().blocked).toBe("draft");
    rerender(
      <div className="ask-undo">
        <div className="snack" />
      </div>,
    );
    expect(check().blocked).toBe("saving");
    rerender(<div data-state="uploading" />);
    expect(check().blocked).toBe("saving");
    rerender(
      <div className="oa-vlayer">
        <div className="oa-viewer" data-viewer-artifact="active" />
      </div>,
    );
    saveCommentDraft("active", null, "other user", "elsewhere");
    saveCommentDraft("other", null, "other page", "reader");
    expect(check().blocked).toBeNull();
    saveCommentDraft("active", "thread", "reply", "reader");
    expect(check().blocked).toBe("draft");
    saveCommentDraft("active", "thread", "", "reader");
    expect(check().blocked).toBeNull();
    container.dataset.dragging = "true";
    expect(check().hidden).toBe(true);
    delete container.dataset.dragging;
    rerender(<div role="dialog" aria-label="Upload" />);
    expect(check().hidden).toBe(true);
    rerender(<div />);
    expect(check().hidden).toBe(false);
  });

  it.each(["draft", "saving"])(
    "ignores a %s guard left in an inactive viewer layer (#5685)",
    (guard) => {
      const client = new QueryClient();
      const bar = document.createElement("section");
      vi.spyOn(bar, "getBoundingClientRect").mockReturnValue(
        new DOMRect(100, 300, 255, 46),
      );
      const { rerender } = render(
        <div className="oa-vlayer" inert>
          <div className="oa-viewer" data-reload-guard={guard} />
        </div>,
      );
      expect(reloadState(client, bar, "reader").blocked).toBeNull();
      rerender(
        <div className="oa-vlayer">
          <div className="oa-viewer" data-reload-guard={guard} />
        </div>,
      );
      expect(reloadState(client, bar, "reader").blocked).toBe(guard);
      // An Ask note scrolled out of view is inert but still unsent.
      rerender(
        <div inert data-ask="">
          <textarea />
        </div>,
      );
      expect(reloadState(client, bar, "reader").blocked).toBe("draft");
    },
  );

  it.each(["editing dock", "navigation"])(
    "clears the Slides %s and waits if space is too short",
    (control) => {
      const { container } = render(
        control === "navigation" ? (
          <nav className="oa-slide-controls" aria-label="Slides" />
        ) : (
          <div data-slides-bottom-dock="" />
        ),
      );
      const client = new QueryClient();
      const bar = document.createElement("section");
      const box = vi
        .spyOn(bar, "getBoundingClientRect")
        .mockReturnValue(new DOMRect(100, 300, 255, 46));
      vi.spyOn(
        container.firstElementChild as Element,
        "getBoundingClientRect",
      ).mockReturnValue(new DOMRect(0, innerHeight - 115, innerWidth, 115));
      expect(reloadState(client, bar, "reader").hidden).toBe(false);
      expect(bar.style.getPropertyValue("--controls")).toBe("127px");
      box.mockReturnValue(new DOMRect(100, 12, 255, 46));
      expect(reloadState(client, bar, "reader").hidden).toBe(true);
    },
  );
});
