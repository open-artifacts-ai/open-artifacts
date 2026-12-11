import { act, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { DocEditor } from "../src/viewer/doc/DocEditor";
import {
  LOAD_TIMEOUT_MS,
  LOADER_DELAY_MS,
  SKELETON_GRACE_MS,
} from "../src/viewer/doc/DocLoadingSkeleton";
import { installClock, settle } from "./clock";
import { fakeProviders } from "./doc-fake-provider";

globalThis.ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
};

const noRects = () => Object.assign([], { item: () => null });
Range.prototype.getClientRects ??= noRects as never;
Range.prototype.getBoundingClientRect ??= (() =>
  new DOMRect(0, 0, 0, 0)) as never;

installClock();

const base = {
  artifactId: "A1",
  title: "Plan",
  viewer: { name: "Leo" },
  outsider: false,
};

describe("Docs loading state (#4276)", () => {
  describe("grace window (0–150ms)", () => {
    it("shows an empty grace area and hides the editor before 150ms", async () => {
      const p = fakeProviders();
      render(<DocEditor {...base} canEdit makeProvider={p.make} />);
      await settle(10);

      expect(document.querySelector(".oa-doc-loading-grace")).toBeTruthy();
      expect(document.querySelector(".oa-doc-skel")).toBeNull();
      expect(
        document.querySelector("[data-doc-editor-wrap]")?.getAttribute("style"),
      ).toContain("display: none");
    });

    it("does not show Connecting... status or hairline during grace", async () => {
      const p = fakeProviders();
      const onStatus = vi.fn();
      render(
        <DocEditor
          {...base}
          canEdit
          makeProvider={p.make}
          onStatus={onStatus}
        />,
      );
      await settle(10);

      expect(document.querySelector(".oa-doc-hairline")).toBeNull();
      expect(onStatus).not.toHaveBeenCalledWith("connecting");
    });

    it("fast sync (<150ms) paints real content with zero skeleton flash", async () => {
      const p = fakeProviders();
      render(<DocEditor {...base} canEdit makeProvider={p.make} />);
      await settle(10);

      expect(document.querySelector(".oa-doc-loading-grace")).toBeTruthy();

      act(() => p.made.last?.connect());
      await settle(10);

      expect(document.querySelector(".oa-doc-loading-grace")).toBeNull();
      expect(document.querySelector(".oa-doc-skel")).toBeNull();
      const wrap = document.querySelector("[data-doc-editor-wrap]");
      expect(wrap?.getAttribute("style")).not.toContain("display: none");
    });
  });

  describe("skeleton (150ms–10s)", () => {
    it("fades in skeleton after the grace window", async () => {
      const p = fakeProviders();
      render(<DocEditor {...base} canEdit makeProvider={p.make} />);

      await settle(SKELETON_GRACE_MS + 10);

      expect(document.querySelector(".oa-doc-skel")).toBeTruthy();
      expect(document.querySelector(".oa-doc-loading-grace")).toBeNull();
    });

    it("shows hairline after LOADER_DELAY_MS when not yet synced", async () => {
      const p = fakeProviders();
      render(<DocEditor {...base} canEdit makeProvider={p.make} />);
      // Phase becomes "skeleton" at 150ms; "connecting" indicator shows after
      // another LOADER_DELAY_MS - SKELETON_GRACE_MS = 150ms. Two settles ensure
      // the React re-render between timers flushes.
      await settle(SKELETON_GRACE_MS + 10);
      await settle(LOADER_DELAY_MS - SKELETON_GRACE_MS + 10);

      expect(document.querySelector(".oa-doc-hairline")).toBeTruthy();
    });

    it("reports connecting status after LOADER_DELAY_MS", async () => {
      const p = fakeProviders();
      const onStatus = vi.fn();
      render(
        <DocEditor
          {...base}
          canEdit
          makeProvider={p.make}
          onStatus={onStatus}
        />,
      );
      await settle(LOADER_DELAY_MS + 10);

      expect(onStatus).toHaveBeenCalledWith("connecting");
    });

    it("dims the toolbar during loading", async () => {
      const p = fakeProviders();
      render(<DocEditor {...base} canEdit makeProvider={p.make} />);
      await settle(SKELETON_GRACE_MS + 10);

      expect(document.querySelector(".oa-doc[data-loading]")).toBeTruthy();
    });

    it("editor content is hidden while loading", async () => {
      const p = fakeProviders();
      render(<DocEditor {...base} canEdit makeProvider={p.make} />);
      await settle(SKELETON_GRACE_MS + 10);

      expect(
        document.querySelector("[data-doc-editor-wrap]")?.getAttribute("style"),
      ).toContain("display: none");
    });
  });

  describe("timeout (>10s)", () => {
    it("shows the timeout card with retry after LOAD_TIMEOUT_MS", async () => {
      const p = fakeProviders();
      render(<DocEditor {...base} canEdit makeProvider={p.make} />);

      await settle(LOAD_TIMEOUT_MS + 10);

      expect(document.querySelector(".oa-doc-timeout")).toBeTruthy();
      expect(screen.getByRole("alert")).toHaveTextContent(
        "Taking longer than usual",
      );
      expect(screen.getByRole("alert")).toHaveTextContent(
        "This document hasn't finished syncing yet.",
      );
    });

    it("retry returns to skeleton and clears timeout even before reconnect syncs", async () => {
      const p = fakeProviders();
      render(<DocEditor {...base} canEdit makeProvider={p.make} />);

      await settle(LOAD_TIMEOUT_MS + 10);
      expect(document.querySelector(".oa-doc-hairline")).toBeNull();

      const retry = document.querySelector("[data-doc-retry]") as HTMLElement;
      expect(retry).toBeTruthy();

      const last = p.made.last;
      expect(last).toBeTruthy();
      const reconnectSpy = vi
        .spyOn(last as NonNullable<typeof last>, "connect")
        .mockImplementation(() => {});

      act(() => retry.click());
      await settle(10);

      expect(document.querySelector(".oa-doc-timeout")).toBeNull();
      expect(document.querySelector(".oa-doc-skel")).toBeTruthy();

      await settle(LOAD_TIMEOUT_MS + 10);
      expect(document.querySelector(".oa-doc-timeout")).toBeTruthy();
      reconnectSpy.mockRestore();
    });
  });

  describe("synced transition", () => {
    it("removes skeleton and shows editor on sync", async () => {
      const p = fakeProviders();
      render(<DocEditor {...base} canEdit makeProvider={p.make} />);

      await settle(SKELETON_GRACE_MS + 10);
      expect(document.querySelector(".oa-doc-skel")).toBeTruthy();

      act(() => p.made.last?.connect());
      await settle(10);

      expect(document.querySelector(".oa-doc-skel")).toBeNull();
      expect(document.querySelector("[data-loading]")).toBeNull();
      const wrap = document.querySelector("[data-doc-editor-wrap]");
      expect(wrap?.getAttribute("style")).not.toContain("display: none");
    });

    it("unlocks toolbar after sync", async () => {
      const p = fakeProviders();
      render(<DocEditor {...base} canEdit makeProvider={p.make} />);

      await settle(SKELETON_GRACE_MS + 10);
      expect(document.querySelector(".oa-doc[data-loading]")).toBeTruthy();

      act(() => p.made.last?.connect());
      await settle(10);

      expect(document.querySelector(".oa-doc[data-loading]")).toBeNull();
    });
  });

  describe("mid-session reconnect", () => {
    it("never re-shows skeleton after first sync", async () => {
      const p = fakeProviders();
      render(<DocEditor {...base} canEdit makeProvider={p.make} />);

      act(() => p.made.last?.connect());
      await settle(10);

      expect(document.querySelector(".oa-doc-skel")).toBeNull();
      expect(document.querySelector("[data-loading]")).toBeNull();

      act(() => p.made.last?.disconnect());
      await settle(500);

      expect(document.querySelector(".oa-doc-skel")).toBeNull();
      expect(document.querySelector("[data-loading]")).toBeNull();
    });
  });

  describe("accessibility", () => {
    it("skeleton has role=status and aria-busy", async () => {
      const p = fakeProviders();
      render(<DocEditor {...base} canEdit makeProvider={p.make} />);

      await settle(SKELETON_GRACE_MS + 10);

      const skel = document.querySelector(".oa-doc-skel");
      expect(skel?.getAttribute("role")).toBe("status");
      expect(skel?.getAttribute("aria-busy")).toBe("true");
      expect(skel?.getAttribute("aria-label")).toBe("Loading document");
    });

    it("timeout has role=alert", async () => {
      const p = fakeProviders();
      render(<DocEditor {...base} canEdit makeProvider={p.make} />);

      await settle(LOAD_TIMEOUT_MS + 10);

      expect(screen.getByRole("alert")).toBeTruthy();
    });

    it("grace has role=status and aria-busy", async () => {
      const p = fakeProviders();
      render(<DocEditor {...base} canEdit makeProvider={p.make} />);
      await settle(10);

      const grace = document.querySelector(".oa-doc-loading-grace");
      expect(grace?.getAttribute("role")).toBe("status");
      expect(grace?.getAttribute("aria-busy")).toBe("true");
    });
  });
});
