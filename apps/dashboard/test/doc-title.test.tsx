// Verifies that a doc artifact shows its title once in TitleBar (with inline
// rename for editors and visible h1 for viewers) and does NOT render a
// duplicate artifact title inside the doc canvas, while user-authored headings
// inside the Yjs doc body continue to render untouched.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { viewerPath } from "@oa/shared";
import { fixtures } from "@oa/shared/mocks";
import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { qk } from "../src/api/queries";
import { toast } from "../src/layout/toast";
import {
  clearFresh,
  isFresh,
  markFresh,
  NEW_DOC_TOAST,
} from "../src/viewer/doc/fresh";
import { installClock } from "./clock";
import { fakeProviders } from "./doc-fake-provider";
import { installHarness, lastClient, mount, server } from "./harness";

const roomFactory = {
  current: fakeProviders(),
};

vi.mock("../src/viewer/doc/useDocRoom", async (orig) => {
  const actual = await orig<typeof import("../src/viewer/doc/useDocRoom")>();
  return {
    ...actual,
    defaultProvider: (id: string, ydoc: Y.Doc) =>
      roomFactory.current.make(id, ydoc),
  };
});

// jsdom has no layout: ProseMirror's focus scroll asks ranges for rects.
const noRects = () => Object.assign([], { item: () => null });
Range.prototype.getClientRects ??= noRects as never;
Range.prototype.getBoundingClientRect ??= (() =>
  new DOMRect(0, 0, 0, 0)) as never;

installHarness();
installClock();

const OWNED = (
  fixtures.artifacts.find((a) => a.title === "Landing page") as { id: string }
).id;
const VIEWER = (
  fixtures.artifacts.find((a) => a.title === "Onboarding guide") as {
    id: string;
  }
).id;

function serveDoc(id: string, title: string, overrides: object = {}) {
  const base = fixtures.artifacts.find((a) => a.id === id);
  const docArtifact = {
    ...base,
    title,
    format: "doc" as const,
    ...overrides,
  };
  const versions = (fixtures.versions[id] ?? []).map((v) => ({
    ...v,
    format: "doc" as const,
  }));
  server.use(
    http.get(`*/api/v1/artifacts/${id}`, () => HttpResponse.json(docArtifact)),
    http.get(`*/api/v1/artifacts/${id}/versions`, () =>
      HttpResponse.json(versions),
    ),
  );
  return docArtifact;
}

beforeEach(() => {
  roomFactory.current = fakeProviders();
});

afterEach(() => {
  clearFresh(OWNED);
});

describe("doc viewer title", () => {
  it("renders the artifact title once in TitleBar with inline rename and not in the doc canvas", async () => {
    const docArtifact = serveDoc(OWNED, "Launch Plan");
    let patchedBody: unknown;
    server.use(
      http.patch(`*/api/v1/artifacts/${OWNED}`, async ({ request }) => {
        patchedBody = await request.json();
        return HttpResponse.json({ ...docArtifact, title: "Launch Plan v2" });
      }),
    );

    mount(viewerPath(OWNED));
    await waitFor(() => expect(roomFactory.current.made.last).not.toBeNull());
    act(() => roomFactory.current.made.last?.connect());

    // TopNavV2 renders a visible h1 (not sr-only / data-in-doc) with inline rename.
    const titleBar = document.querySelector(
      "[data-topnav-bar2]",
    ) as HTMLElement;
    expect(titleBar).not.toBeNull();
    const h1 = titleBar.querySelector("h1");
    expect(h1).not.toBeNull();
    expect(h1).not.toHaveClass("sr-only");
    expect(h1).not.toHaveAttribute("data-in-doc");
    expect(h1).toHaveTextContent("Launch Plan");

    // Doc canvas renders NO visible/interactive artifact title field; only a
    // print-only aria-hidden heading for Print / Save as PDF.
    const page = document.querySelector(".oa-doc-page") as HTMLElement;
    expect(page).not.toBeNull();
    expect(page.querySelector(".oa-doc-title")).toBeNull();
    expect(page.querySelector("input")).toBeNull();
    expect(page.querySelector(".ProseMirror")?.textContent).not.toContain(
      "Launch Plan",
    );
    const printTitle = page.querySelector(".oa-doc-print-title");
    expect(printTitle).not.toBeNull();
    expect(printTitle).toHaveAttribute("aria-hidden", "true");
    expect(printTitle).toHaveTextContent("Launch Plan");
    // Only one accessible h1 exists inside the desktop bar (mobile bar is CSS-hidden).
    expect(titleBar.querySelectorAll("h1")).toHaveLength(1);

    // User-authored H1 inside the Yjs doc body still renders normally.
    act(() => {
      const ydoc = (
        roomFactory.current.made.last as NonNullable<
          typeof roomFactory.current.made.last
        >
      ).doc;
      const frag = ydoc.getXmlFragment("default");
      const heading = new Y.XmlElement("heading");
      heading.setAttribute("level", 1 as unknown as string);
      heading.insert(0, [new Y.XmlText("Body Heading One")]);
      const para = new Y.XmlElement("paragraph");
      para.insert(0, [new Y.XmlText("Hello from the doc body.")]);
      ydoc.transact(() => {
        frag.insert(0, [heading, para]);
      });
    });
    await waitFor(() =>
      expect(page.querySelector(".ProseMirror h1")?.textContent).toBe(
        "Body Heading One",
      ),
    );
    expect(page.textContent).toContain("Hello from the doc body.");

    // Inline rename in TitleBar works and saves via PATCH.
    fireEvent.click(
      titleBar.querySelector("[data-rename-title]") as HTMLElement,
    );
    const input = screen.getByRole<HTMLInputElement>("textbox", {
      name: "Title",
    });
    expect(titleBar.contains(input)).toBe(true);
    expect(page.contains(input)).toBe(false);
    fireEvent.change(input, { target: { value: "Launch Plan v2" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() =>
      expect(patchedBody).toEqual({ title: "Launch Plan v2" }),
    );
  });

  it("read-only doc viewer shows visible h1 in TitleBar without Rename and no title inside the doc canvas", async () => {
    serveDoc(VIEWER, "Read Only Spec");
    mount(viewerPath(VIEWER));
    await waitFor(() => expect(roomFactory.current.made.last).not.toBeNull());
    act(() => roomFactory.current.made.last?.connect());

    const titleBar = document.querySelector(
      "[data-topnav-bar2]",
    ) as HTMLElement;
    const h1 = titleBar.querySelector("h1");
    expect(h1).not.toBeNull();
    expect(h1).not.toHaveClass("sr-only");
    expect(h1).toHaveTextContent("Read Only Spec");
    expect(titleBar.querySelector("[data-rename-title]")).toBeNull();

    const page = document.querySelector(".oa-doc-page") as HTMLElement;
    expect(page.querySelector(".oa-doc-title")).toBeNull();
    expect(page.querySelector("input")).toBeNull();
    expect(page.querySelector(".ProseMirror")?.textContent).not.toContain(
      "Read Only Spec",
    );
    expect(page.querySelector(".oa-doc-print-title")).toHaveAttribute(
      "aria-hidden",
      "true",
    );
    expect(page.querySelector(".oa-doc-print-title")).toHaveTextContent(
      "Read Only Spec",
    );
    expect(titleBar.querySelectorAll("h1")).toHaveLength(1);
  });

  it("hides .oa-doc-print-title on screen and displays it only in @media print", () => {
    const css = readFileSync(
      resolve(__dirname, "../src/viewer/viewer.css"),
      "utf8",
    );
    const printIdx = css.lastIndexOf("@media print");
    expect(printIdx).toBeGreaterThan(-1);
    const screenCss = css.slice(0, printIdx);
    const printCss = css.slice(printIdx);
    expect(screenCss).toMatch(/\.oa-doc-print-title\s*\{[^}]*display:\s*none/);
    expect(printCss).toMatch(/\.oa-doc-print-title\s*\{[^}]*display:\s*block/);
  });

  it("fresh doc opens with TitleBar title focused & selected; Enter saves, dismisses toast, and focuses doc body", async () => {
    const docArtifact = serveDoc(OWNED, "Untitled");
    let patchedBody: unknown;
    server.use(
      http.patch(`*/api/v1/artifacts/${OWNED}`, async ({ request }) => {
        patchedBody = await request.json();
        return HttpResponse.json({ ...docArtifact, title: "Brand New Doc" });
      }),
    );

    markFresh(OWNED);
    mount(viewerPath(OWNED));
    act(() => {
      toast({
        title: "Type a title, then press Enter to start writing.",
        tone: "neutral",
        id: NEW_DOC_TOAST,
      });
    });

    const input = await screen.findByRole<HTMLInputElement>("textbox", {
      name: "Title",
    });
    const titleBar = document.querySelector(
      "[data-topnav-bar2]",
    ) as HTMLElement;
    expect(titleBar.contains(input)).toBe(true);
    await waitFor(() => expect(input).toHaveFocus());
    expect([input.selectionStart, input.selectionEnd]).toEqual([
      0,
      "Untitled".length,
    ]);

    // Room syncing clears fresh without stealing focus away from TitleBar's title input.
    await waitFor(() => expect(roomFactory.current.made.last).not.toBeNull());
    act(() => roomFactory.current.made.last?.connect());
    await waitFor(() => expect(isFresh(OWNED)).toBe(false));
    expect(input).toHaveFocus();

    fireEvent.change(input, { target: { value: "Brand New Doc" } });
    fireEvent.keyDown(input, { key: "Enter" });

    await waitFor(() =>
      expect(patchedBody).toEqual({ title: "Brand New Doc" }),
    );
    await waitFor(() =>
      expect(document.querySelector(".ProseMirror")).toHaveFocus(),
    );
    await waitFor(() =>
      expect(
        screen.queryByText("Type a title, then press Enter to start writing."),
      ).toBeNull(),
    );
  });

  it("fresh doc Enter before room grants editing queues focus and focuses body once editable", async () => {
    const docArtifact = serveDoc(OWNED, "Untitled");
    let patchedBody: unknown;
    server.use(
      http.patch(`*/api/v1/artifacts/${OWNED}`, async ({ request }) => {
        patchedBody = await request.json();
        return HttpResponse.json({ ...docArtifact, title: "Fast Title" });
      }),
    );

    markFresh(OWNED);
    mount(viewerPath(OWNED));
    act(() => {
      toast({
        title: "Type a title, then press Enter to start writing.",
        tone: "neutral",
        id: NEW_DOC_TOAST,
      });
    });

    const input = await screen.findByRole<HTMLInputElement>("textbox", {
      name: "Title",
    });
    await waitFor(() => expect(roomFactory.current.made.last).not.toBeNull());

    // User types a title and presses Enter BEFORE the Yjs room sends hello(edit).
    fireEvent.change(input, { target: { value: "Fast Title" } });
    fireEvent.keyDown(input, { key: "Enter" });

    await waitFor(() => expect(patchedBody).toEqual({ title: "Fast Title" }));
    await waitFor(() =>
      expect(
        screen.queryByText("Type a title, then press Enter to start writing."),
      ).toBeNull(),
    );
    expect(document.querySelector(".ProseMirror")).not.toHaveFocus();

    // Once the room grants editing and completes initial sync, queued body focus is applied immediately.
    act(() => roomFactory.current.made.last?.connect(false));
    expect(document.querySelector(".ProseMirror")).not.toHaveFocus();
    act(() => roomFactory.current.made.last?.completeSync());
    await waitFor(() =>
      expect(document.querySelector(".ProseMirror")).toHaveFocus(),
    );
  });

  it("fresh doc Enter before room grants editing does not steal focus if the user focuses the Rename button", async () => {
    const docArtifact = serveDoc(OWNED, "Untitled");
    server.use(
      http.patch(`*/api/v1/artifacts/${OWNED}`, async ({ request }) => {
        const body = (await request.json()) as { title?: string };
        return HttpResponse.json({
          ...docArtifact,
          title: body.title ?? docArtifact.title,
        });
      }),
    );

    markFresh(OWNED);
    mount(viewerPath(OWNED));

    const input = await screen.findByRole<HTMLInputElement>("textbox", {
      name: "Title",
    });
    await waitFor(() => expect(roomFactory.current.made.last).not.toBeNull());

    // Queue body focus by pressing Enter BEFORE the Yjs room grants editing.
    fireEvent.change(input, { target: { value: "Renamed Early" } });
    fireEvent.keyDown(input, { key: "Enter" });

    // User focuses the TitleBar Rename button before the room grants editing,
    // then blurs it back to document.body so only the focus-capture cancellation
    // listener prevents .ProseMirror from stealing focus once editing is granted.
    const renameButton = await waitFor(() => {
      const btn = document.querySelector(
        "[data-rename-title]",
      ) as HTMLElement | null;
      expect(btn).not.toBeNull();
      return btn as HTMLElement;
    });
    act(() => renameButton.focus());
    expect(renameButton).toHaveFocus();
    act(() => renameButton.blur());
    expect(document.activeElement).toBe(document.body);

    // Once the room grants editing and syncs, .ProseMirror must never receive focus.
    act(() => roomFactory.current.made.last?.connect(false));
    await screen.findByRole("toolbar");
    await waitFor(() =>
      expect(document.querySelector(".ProseMirror")).toHaveAttribute(
        "contenteditable",
        "true",
      ),
    );
    expect(document.activeElement).toBe(document.body);
    expect(document.querySelector(".ProseMirror")).not.toHaveFocus();

    act(() => roomFactory.current.made.last?.connect());
    await waitFor(() => expect(isFresh(OWNED)).toBe(false));
    expect(document.activeElement).toBe(document.body);
    expect(document.querySelector(".ProseMirror")).not.toHaveFocus();
  });

  it("fresh doc Enter before room grants editing does not steal focus if the user focuses a focusable descendant inside .ProseMirror", async () => {
    const docArtifact = serveDoc(OWNED, "Untitled");
    server.use(
      http.patch(`*/api/v1/artifacts/${OWNED}`, async ({ request }) => {
        const body = (await request.json()) as { title?: string };
        return HttpResponse.json({
          ...docArtifact,
          title: body.title ?? docArtifact.title,
        });
      }),
    );

    markFresh(OWNED);
    mount(viewerPath(OWNED));

    const input = await screen.findByRole<HTMLInputElement>("textbox", {
      name: "Title",
    });
    await waitFor(() => expect(roomFactory.current.made.last).not.toBeNull());

    // Sync the doc (editor becomes visible) while editing is still not granted,
    // and render a real focusable link inside .ProseMirror before editing is granted.
    act(() => {
      const p = roomFactory.current.made.last as NonNullable<
        typeof roomFactory.current.made.last
      >;
      p.completeSync();
      const ydoc = p.doc;
      const frag = ydoc.getXmlFragment("default");
      const para = new Y.XmlElement("paragraph");
      const linkText = new Y.XmlText();
      linkText.insert(0, "Reference link", {
        link: { href: "https://example.com" },
      });
      para.insert(0, [linkText]);
      ydoc.transact(() => {
        frag.insert(0, [para]);
      });
    });
    const link = await waitFor(() => {
      const el = document.querySelector<HTMLAnchorElement>(".ProseMirror a");
      expect(el).not.toBeNull();
      return el as HTMLAnchorElement;
    });

    // Queue body focus by pressing Enter BEFORE the Yjs room grants editing.
    fireEvent.change(input, { target: { value: "Renamed Early" } });
    fireEvent.keyDown(input, { key: "Enter" });

    // Focus the link descendant inside .ProseMirror, then blur back to document.body.
    // Only the focus-capture cancellation listener (which must not exempt descendants
    // of .ProseMirror) prevents .ProseMirror from stealing focus once editing is granted.
    act(() => link.focus());
    expect(link).toHaveFocus();
    act(() => link.blur());
    expect(document.activeElement).toBe(document.body);

    // Once the room grants editing and syncs, .ProseMirror must never steal focus.
    act(() => roomFactory.current.made.last?.connect(false));
    await screen.findByRole("toolbar");
    await waitFor(() =>
      expect(document.querySelector(".ProseMirror")).toHaveAttribute(
        "contenteditable",
        "true",
      ),
    );
    expect(document.activeElement).toBe(document.body);
    expect(document.querySelector(".ProseMirror")).not.toHaveFocus();

    act(() => roomFactory.current.made.last?.connect());
    await waitFor(() => expect(isFresh(OWNED)).toBe(false));
    expect(document.activeElement).toBe(document.body);
    expect(document.querySelector(".ProseMirror")).not.toHaveFocus();
  });

  it("hides Rename in TitleBar for an artifact editor when the doc room reports View only", async () => {
    serveDoc(OWNED, "Full Room Spec");
    mount(viewerPath(OWNED));
    await waitFor(() => expect(roomFactory.current.made.last).not.toBeNull());

    // Server room reports read-only (e.g. room full or downgraded access).
    const provider = roomFactory.current.made.last as NonNullable<
      typeof roomFactory.current.made.last
    >;
    provider.autoHello = { role: "read", reason: "room_full" };
    act(() => provider.connect());

    await waitFor(() =>
      expect(screen.getByText("View only")).toBeInTheDocument(),
    );
    const titleBar = document.querySelector(
      "[data-topnav-bar2]",
    ) as HTMLElement;
    expect(titleBar.querySelector("h1")).toHaveTextContent("Full Room Spec");
    expect(titleBar.querySelector("[data-rename-title]")).toBeNull();
    expect(screen.queryByRole("textbox", { name: "Title" })).toBeNull();

    // If editing is later granted on reconnect, Rename returns.
    provider.autoHello = { role: "edit" };
    act(() => provider.connect());
    await waitFor(() =>
      expect(titleBar.querySelector("[data-rename-title]")).toBeInTheDocument(),
    );
  });

  it("does not overwrite a collaborator's rename when blurring or tabbing away without editing", async () => {
    const docArtifact = serveDoc(OWNED, "Original Title");
    const patches: unknown[] = [];
    server.use(
      http.patch(`*/api/v1/artifacts/${OWNED}`, async ({ request }) => {
        const body = (await request.json()) as { title?: string };
        patches.push(body);
        return HttpResponse.json({
          ...docArtifact,
          title: body.title ?? docArtifact.title,
        });
      }),
    );

    mount(viewerPath(OWNED));
    await waitFor(() => expect(roomFactory.current.made.last).not.toBeNull());
    act(() => roomFactory.current.made.last?.connect());

    // Open inline rename without typing.
    fireEvent.click(
      document.querySelector("[data-rename-title]") as HTMLElement,
    );
    const input = screen.getByRole<HTMLInputElement>("textbox", {
      name: "Title",
    });
    expect(input.value).toBe("Original Title");

    // Another collaborator renames the artifact while the input is open.
    act(() => {
      lastClient.setQueryData(qk.artifact(OWNED), {
        ...docArtifact,
        title: "Collaborator Title",
      });
    });

    // Blur / Tab away without editing: must NOT send stale "Original Title".
    fireEvent.blur(input);
    await waitFor(() =>
      expect(document.querySelector("[data-rename-title]")).toHaveTextContent(
        "Collaborator Title",
      ),
    );
    expect(patches).toEqual([]);

    // Open again, edit then revert back to opened-with title, collaborator renames again, blur: still no PATCH.
    fireEvent.click(
      document.querySelector("[data-rename-title]") as HTMLElement,
    );
    const input2 = screen.getByRole<HTMLInputElement>("textbox", {
      name: "Title",
    });
    fireEvent.change(input2, { target: { value: "Collaborator Title " } });
    fireEvent.change(input2, { target: { value: "Collaborator Title" } });
    act(() => {
      lastClient.setQueryData(qk.artifact(OWNED), {
        ...docArtifact,
        title: "Collaborator Title v2",
      });
    });
    fireEvent.blur(input2);
    await waitFor(() =>
      expect(document.querySelector("[data-rename-title]")).toHaveTextContent(
        "Collaborator Title v2",
      ),
    );
    expect(patches).toEqual([]);

    // An actual rename to a new title still saves normally.
    fireEvent.click(
      document.querySelector("[data-rename-title]") as HTMLElement,
    );
    const input3 = screen.getByRole<HTMLInputElement>("textbox", {
      name: "Title",
    });
    fireEvent.change(input3, { target: { value: "My New Title" } });
    fireEvent.blur(input3);
    await waitFor(() => expect(patches).toEqual([{ title: "My New Title" }]));
  });
});
