// #4250: TitleBar inline title rename drops truncate on <h1>, sizes <Input>
// responsively, and collapses secondary inline pills on phones (<= 600px)
// while editing so the rename input never clips or overflows.
import { DEFAULT_RUNTIME_FLAGS, R, viewerPath } from "@oa/shared";
import { createHandlers } from "@oa/shared/mocks";
import { fireEvent, screen, waitFor } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PHONE_QUERY } from "../src/viewer/comments/surfaces";
import { arts, installHarness, mount, server } from "./harness";

installHarness();

const origMatchMedia = window.matchMedia;

function mockPhone(isPhone: boolean) {
  window.matchMedia = vi.fn().mockImplementation((query: string) => ({
    matches: query === PHONE_QUERY ? isPhone : false,
    media: query,
    onchange: null,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    addListener: vi.fn(),
    removeListener: vi.fn(),
    dispatchEvent: vi.fn(),
  })) as typeof window.matchMedia;
}

afterEach(() => {
  window.matchMedia = origMatchMedia;
});

function serveEditableArtifactWithPills() {
  const handlers = createHandlers({
    hosted: false,
    flags: { ...DEFAULT_RUNTIME_FLAGS, "folders.enabled": true },
  });
  server.use(...handlers);
  const a = arts[0];
  if (!a) throw new Error("expected fixture artifact");
  const patched: unknown[] = [];
  const enriched = {
    ...a,
    access: "editor" as const,
    folder: {
      id: "FldQ4Launch00001",
      name: "Q4 Launch",
      parentId: null,
    },
  };
  server.use(
    http.get(`*${R.artifact(a.id)}`, () => HttpResponse.json(enriched)),
    http.patch(`*${R.artifact(a.id)}`, async ({ request }) => {
      const body = (await request.json()) as { title?: string };
      patched.push(body);
      return HttpResponse.json({
        ...enriched,
        title: body.title ?? enriched.title,
      });
    }),
  );
  return { artifact: enriched, patched };
}

describe("TitleBar mobile inline title rename (#4250)", () => {
  it("removes truncate from <h1>, sizes <Input> responsively, and collapses/restores mobile pills on Escape, Enter, and blur", async () => {
    mockPhone(true);
    const { artifact, patched } = serveEditableArtifactWithPills();

    mount(viewerPath(artifact.id));
    await screen.findByTitle("Rename");

    const titleBar = document.querySelector(".oa-vt") as HTMLElement;
    expect(titleBar).not.toBeNull();

    // Before editing: <h1> truncates and all secondary pills are visible.
    const h1Before = titleBar.querySelector("h1") as HTMLElement;
    expect(h1Before).toHaveClass("truncate");
    await waitFor(() => {
      expect(
        titleBar.querySelector("[data-viewer-folder-pill]"),
      ).toBeInTheDocument();
      expect(
        titleBar.querySelector("[data-chip-opens-sheet]"),
      ).toBeInTheDocument();
      expect(titleBar.querySelector("[data-access-label]")).toBeInTheDocument();
      expect(titleBar.querySelector("[data-publisher]")).toBeInTheDocument();
    });

    // Enter editing mode: <h1> drops truncate and becomes flex-1 min-w-0;
    // <Input> uses responsive w-full max-w-[480px] min-w-0; secondary pills hide.
    fireEvent.click(screen.getByTitle("Rename"));
    const input = screen.getByRole<HTMLInputElement>("textbox", {
      name: "Title",
    });
    const h1Editing = titleBar.querySelector("h1") as HTMLElement;
    expect(h1Editing).not.toHaveClass("truncate");
    expect(h1Editing).toHaveClass("min-w-0", "flex-1");
    expect(input).toHaveClass(
      "oa-vt-input",
      "w-full",
      "max-w-[480px]",
      "min-w-0",
    );
    expect(input.className).not.toContain("60vw");

    expect(titleBar.querySelector("[data-editing-title]")).toBeInTheDocument();
    expect(titleBar.querySelector("[data-back]")).toBeInTheDocument();
    expect(titleBar.querySelector("[data-viewer-folder-pill]")).toBeNull();
    expect(titleBar.querySelector("[data-chip-opens-sheet]")).toBeNull();
    expect(titleBar.querySelector("[data-access-label]")).toBeNull();
    expect(titleBar.querySelector("[data-publisher]")).toBeNull();

    // Escape restores secondary pills and truncate immediately.
    fireEvent.keyDown(input, { key: "Escape" });
    expect(screen.queryByRole("textbox", { name: "Title" })).toBeNull();
    expect(titleBar.querySelector("h1")).toHaveClass("truncate");
    expect(
      titleBar.querySelector("[data-viewer-folder-pill]"),
    ).toBeInTheDocument();
    expect(
      titleBar.querySelector("[data-chip-opens-sheet]"),
    ).toBeInTheDocument();
    expect(titleBar.querySelector("[data-access-label]")).toBeInTheDocument();
    expect(titleBar.querySelector("[data-publisher]")).toBeInTheDocument();

    // Blur restores secondary pills immediately.
    fireEvent.click(screen.getByTitle("Rename"));
    const inputBlur = screen.getByRole<HTMLInputElement>("textbox", {
      name: "Title",
    });
    expect(titleBar.querySelector("[data-viewer-folder-pill]")).toBeNull();
    fireEvent.blur(inputBlur);
    expect(screen.queryByRole("textbox", { name: "Title" })).toBeNull();
    expect(
      titleBar.querySelector("[data-viewer-folder-pill]"),
    ).toBeInTheDocument();
    expect(
      titleBar.querySelector("[data-chip-opens-sheet]"),
    ).toBeInTheDocument();
    expect(titleBar.querySelector("[data-access-label]")).toBeInTheDocument();
    expect(titleBar.querySelector("[data-publisher]")).toBeInTheDocument();

    // Enter saves and restores secondary pills immediately.
    fireEvent.click(screen.getByTitle("Rename"));
    const inputEnter = screen.getByRole<HTMLInputElement>("textbox", {
      name: "Title",
    });
    expect(titleBar.querySelector("[data-viewer-folder-pill]")).toBeNull();
    fireEvent.change(inputEnter, { target: { value: "Mobile Renamed Title" } });
    fireEvent.keyDown(inputEnter, { key: "Enter" });
    expect(screen.queryByRole("textbox", { name: "Title" })).toBeNull();
    expect(
      titleBar.querySelector("[data-viewer-folder-pill]"),
    ).toBeInTheDocument();
    expect(
      titleBar.querySelector("[data-chip-opens-sheet]"),
    ).toBeInTheDocument();
    expect(titleBar.querySelector("[data-access-label]")).toBeInTheDocument();
    expect(titleBar.querySelector("[data-publisher]")).toBeInTheDocument();
    await waitFor(() =>
      expect(patched).toEqual([{ title: "Mobile Renamed Title" }]),
    );
  });

  it("keeps secondary pills visible on desktop (> 600px) while still removing truncate and sizing <Input> responsively", async () => {
    mockPhone(false);
    const { artifact } = serveEditableArtifactWithPills();

    mount(viewerPath(artifact.id));
    await screen.findByTitle("Rename");

    const titleBar = document.querySelector(".oa-vt") as HTMLElement;
    await waitFor(() => {
      expect(
        titleBar.querySelector("[data-viewer-folder-pill]"),
      ).toBeInTheDocument();
      expect(titleBar.querySelector("[data-access-label]")).toBeInTheDocument();
      expect(titleBar.querySelector("[data-publisher]")).toBeInTheDocument();
    });

    fireEvent.click(screen.getByTitle("Rename"));
    const input = screen.getByRole<HTMLInputElement>("textbox", {
      name: "Title",
    });
    const h1 = titleBar.querySelector("h1") as HTMLElement;
    expect(h1).not.toHaveClass("truncate");
    expect(h1).toHaveClass("min-w-0", "flex-1");
    expect(input).toHaveClass(
      "oa-vt-input",
      "w-full",
      "max-w-[480px]",
      "min-w-0",
    );

    // Secondary pills remain visible on desktop.
    expect(
      titleBar.querySelector("[data-viewer-folder-pill]"),
    ).toBeInTheDocument();
    expect(titleBar.querySelector("[data-access-label]")).toBeInTheDocument();
    expect(titleBar.querySelector("[data-publisher]")).toBeInTheDocument();
  });
});
