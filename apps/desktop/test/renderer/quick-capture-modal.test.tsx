// @vitest-environment happy-dom
import "@testing-library/jest-dom/vitest";
import { MAX_QUICK_CAPTURE_IMAGE_BYTES } from "@oa/desktop-core";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { QuickCaptureModal } from "../../src/renderer/components/QuickCaptureModal.tsx";
import { TrayPopover } from "../../src/renderer/components/TrayPopover.tsx";

const SAMPLE_PNG =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

afterEach(() => {
  cleanup();
});

describe("QuickCaptureModal (#5726 DoR v6)", () => {
  it("renders Quick capture controls, shortcut hint, private Captures default, and no em dashes", () => {
    render(
      <QuickCaptureModal
        os="mac"
        open={true}
        workspaceName="Studio"
        onSave={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    expect(screen.getByRole("dialog")).toBeInTheDocument();
    expect(screen.getByText("Quick capture")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "URL" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    expect(
      screen.getByRole("button", { name: "Clipboard" }),
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Note" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Screen" })).toBeInTheDocument();
    expect(screen.getByText("Only me")).toBeInTheDocument();
    expect(screen.getByText("Captures")).toBeInTheDocument();
    expect(screen.getByText("Saving uses no AI credits.")).toBeInTheDocument();
    expect(document.body.textContent).not.toContain("—");
  });

  it("shows Ctrl+Shift+O on Linux even when os is mac", () => {
    const orig = navigator.platform;
    Object.defineProperty(navigator, "platform", {
      value: "Linux x86_64",
      configurable: true,
    });
    try {
      render(
        <QuickCaptureModal
          os="mac"
          open={true}
          workspaceName="Studio"
          onSave={vi.fn()}
          onClose={vi.fn()}
        />,
      );
      expect(screen.getByText("Ctrl+Shift+O")).toBeInTheDocument();
    } finally {
      Object.defineProperty(navigator, "platform", {
        value: orig,
        configurable: true,
      });
    }
  });

  it("saves a URL on Enter and ignores IME composing Enter", async () => {
    const onSave = vi.fn(async () => ({
      id: "art_qc_1",
      version: 1,
      url: "https://hq.open-artifacts.app/a/art_qc_1",
      title: "example.org",
    }));
    const onOpenArtifact = vi.fn();
    const onClose = vi.fn();

    render(
      <QuickCaptureModal
        os="mac"
        open={true}
        workspaceName="Studio"
        clipboardPreview={{
          kind: "url",
          content: "https://example.org/field-notes",
        }}
        onSave={onSave}
        onOpenArtifact={onOpenArtifact}
        onClose={onClose}
      />,
    );

    const input = screen.getByLabelText("Page URL") as HTMLInputElement;
    expect(input.value).toBe("https://example.org/field-notes");

    fireEvent.keyDown(input, { key: "Enter", isComposing: true });
    expect(onSave).not.toHaveBeenCalled();

    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => {
      expect(onSave).toHaveBeenCalledWith({
        kind: "url",
        content: "https://example.org/field-notes",
        folderId: undefined,
      });
    });

    await waitFor(() => {
      expect(screen.getByText("Saved to Captures")).toBeInTheDocument();
    });
    fireEvent.click(screen.getByRole("button", { name: "Open page" }));
    expect(onOpenArtifact).toHaveBeenCalledWith(
      "https://hq.open-artifacts.app/a/art_qc_1",
    );
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("allows Shift+Enter newline in Note textarea and saves on plain Enter", async () => {
    const onSave = vi.fn(async () => ({
      id: "art_note_1",
      url: "https://hq.open-artifacts.app/a/art_note_1",
    }));

    render(
      <QuickCaptureModal
        os="win"
        open={true}
        workspaceName="Studio"
        onSave={onSave}
        onClose={vi.fn()}
      />,
    );

    expect(screen.getByText("Ctrl+Shift+O")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Note" }));

    const textarea = screen.getByLabelText("Quick note");
    fireEvent.change(textarea, { target: { value: "Line 1" } });
    fireEvent.keyDown(textarea, { key: "Enter", shiftKey: true });
    expect(onSave).not.toHaveBeenCalled();

    fireEvent.keyDown(textarea, { key: "Enter", shiftKey: false });
    await waitFor(() => {
      expect(onSave).toHaveBeenCalledWith({
        kind: "note",
        content: "Line 1",
        folderId: undefined,
      });
    });
  });

  it("renders nested folders, loading/error states, and edits Capture defaults without losing draft", async () => {
    const onSaveDefaultFolder = vi.fn();
    render(
      <QuickCaptureModal
        os="mac"
        open={true}
        workspaceName="Studio"
        folders={[
          { id: "f_cap", name: "Captures", depth: 0, path: "Captures" },
          {
            id: "f_notes",
            name: "Research notes",
            depth: 1,
            path: "Captures / Research notes",
          },
        ]}
        onSaveDefaultFolder={onSaveDefaultFolder}
        onSave={vi.fn()}
        onClose={() => {}}
      />,
    );

    // Switch to Note tab and type a draft; inline onClose must NOT yank focus to Close
    fireEvent.click(screen.getByRole("button", { name: "Note" }));
    const noteInput = screen.getByLabelText("Quick note");
    fireEvent.change(noteInput, { target: { value: "Keep this draft" } });
    expect(document.activeElement).not.toBe(
      screen.getByRole("button", { name: "Close" }),
    );

    // Open Edit defaults, change default to nested folder, save changes
    fireEvent.click(screen.getByRole("button", { name: "Edit defaults" }));
    expect(screen.getByText("Capture destinations")).toBeInTheDocument();
    const defSelect = screen.getByLabelText("Default folder");
    fireEvent.change(defSelect, { target: { value: "f_notes" } });
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));

    expect(onSaveDefaultFolder).toHaveBeenCalledWith("f_notes");
    expect(screen.getByLabelText("Quick note")).toHaveValue("Keep this draft");
    expect(screen.getByRole("button", { name: /Folder/ })).toHaveTextContent(
      "Research notes",
    );
  });

  it("transitions to Sign in again on 401 save error", async () => {
    const onSave = vi.fn(async () => {
      throw new Error("Could not save capture: sign in again (HTTP 401).");
    });

    render(
      <QuickCaptureModal
        os="mac"
        open={true}
        workspaceName="Studio"
        clipboardPreview={{ kind: "text", content: "Copied paragraph" }}
        onSave={onSave}
        onClose={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Save ↵" }));
    await waitFor(() => {
      expect(screen.getByText("Sign in again")).toBeInTheDocument();
    });
  });

  it("rejects oversized PNG files (> 10 MB) before FileReader", async () => {
    const { container } = render(
      <QuickCaptureModal
        os="mac"
        open={true}
        workspaceName="Studio"
        onSave={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Screen" }));
    const fileInput = container.querySelector(
      'input[type="file"]',
    ) as HTMLInputElement;
    const huge = new File([new Uint8Array(16)], "huge.png", {
      type: "image/png",
    });
    Object.defineProperty(huge, "size", {
      value: MAX_QUICK_CAPTURE_IMAGE_BYTES + 1,
    });
    fireEvent.change(fileInput, { target: { files: [huge] } });
    await waitFor(() => {
      expect(screen.getByRole("alert")).toHaveTextContent(
        "Screenshot exceeds the 10 MB limit.",
      );
    });
  });

  it("prefills Screen tab with preview thumbnail when clipboardPreview is an image", async () => {
    const onSave = vi.fn(async () => ({
      id: "art_img_1",
      url: "https://hq.open-artifacts.app/a/art_img_1",
    }));

    render(
      <QuickCaptureModal
        os="mac"
        open={true}
        workspaceName="Studio"
        clipboardPreview={{ kind: "image", imageDataUrl: SAMPLE_PNG }}
        onSave={onSave}
        onClose={vi.fn()}
      />,
    );

    expect(screen.getByRole("button", { name: "Screen" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    const preview = screen.getByAltText(
      "Screenshot preview",
    ) as HTMLImageElement;
    expect(preview.src).toBe(SAMPLE_PNG);
    expect(screen.getByText("Review before saving")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Save ↵" }));
    await waitFor(() => {
      expect(onSave).toHaveBeenCalledWith({
        kind: "image",
        imageDataUrl: SAMPLE_PNG,
        folderId: undefined,
      });
    });
  });

  it("selects Library root folder (folderId=null), shows Library receipt, and opens listbox via ArrowDown", async () => {
    const onSave = vi.fn(async () => ({
      id: "art_root_1",
      url: "https://hq.open-artifacts.app/a/art_root_1",
    }));
    const onClose = vi.fn();

    render(
      <QuickCaptureModal
        os="mac"
        open={true}
        workspaceName="Studio"
        clipboardPreview={{ kind: "note", content: "Root note" }}
        onSave={onSave}
        onClose={onClose}
      />,
    );

    const folderBtn = screen.getByRole("button", { name: /Folder/ });
    fireEvent.keyDown(folderBtn, { key: "ArrowDown" });
    expect(screen.getByRole("listbox", { name: "Folder" })).toBeInTheDocument();

    fireEvent.keyDown(document, { key: "Escape" });
    expect(
      screen.queryByRole("listbox", { name: "Folder" }),
    ).not.toBeInTheDocument();
    expect(onClose).not.toHaveBeenCalled();

    fireEvent.click(folderBtn);
    fireEvent.click(
      screen.getByRole("option", { name: "None (Library root)" }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Save ↵" }));
    await waitFor(() => {
      expect(onSave).toHaveBeenCalledWith({
        kind: "note",
        content: "Root note",
        folderId: null,
      });
    });
    await waitFor(() => {
      expect(screen.getByText("Saved to Library")).toBeInTheDocument();
    });
    expect(screen.getByText("Studio · Library")).toBeInTheDocument();
  });

  it("renders Quick Capture item in TrayPopover and dispatches quick-capture", () => {
    const onAction = vi.fn();
    render(
      <TrayPopover
        os="mac"
        trayState={{
          platform: "darwin",
          syncStatus: "synced",
          pendingDecisions: 0,
          paused: false,
          folders: [],
        }}
        onAction={onAction}
      />,
    );

    const btn = screen.getByRole("button", { name: /Quick Capture/ });
    expect(btn).toHaveTextContent("⌘⇧O");
    fireEvent.click(btn);
    expect(onAction).toHaveBeenCalledWith("quick-capture");
  });

  it("syncs hydrated custom defaultFolderId and real Captures ID into listbox and Edit defaults", () => {
    const { rerender } = render(
      <QuickCaptureModal
        os="mac"
        open={true}
        workspaceName="Studio"
        folders={[]}
        defaultFolderId={undefined}
        onSave={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    // Folders finish loading with real Captures ID
    rerender(
      <QuickCaptureModal
        os="mac"
        open={true}
        workspaceName="Studio"
        folders={[
          { id: "fld_cap", name: "Captures", depth: 0, path: "Captures" },
        ]}
        defaultFolderId={undefined}
        onSave={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: /Folder/ }));
    expect(screen.getByRole("option", { name: "Captures" })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    fireEvent.keyDown(document, { key: "Escape" });

    fireEvent.click(screen.getByRole("button", { name: "Edit defaults" }));
    expect(screen.getByLabelText("Default folder")).toHaveValue("fld_cap");

    // Reopen with hydrated custom defaultFolderId
    rerender(
      <QuickCaptureModal
        os="mac"
        open={false}
        workspaceName="Studio"
        onSave={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    rerender(
      <QuickCaptureModal
        os="mac"
        open={true}
        workspaceName="Studio"
        folders={[
          { id: "fld_cap", name: "Captures", depth: 0, path: "Captures" },
          { id: "fld_q4", name: "Q4", depth: 0, path: "Q4" },
        ]}
        defaultFolderId="fld_q4"
        onSave={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    expect(screen.getByRole("button", { name: /Folder/ })).toHaveTextContent(
      "Q4",
    );
    expect(screen.getByText("Default folder")).toBeInTheDocument();
  });

  it("never submits stale defaultFolderId when missing or folder load fails, and exposes Retry", async () => {
    const onSave = vi.fn(async () => ({
      id: "art_safe",
      url: "https://hq.open-artifacts.app/a/art_safe",
    }));
    const onRetryFolders = vi.fn();

    render(
      <QuickCaptureModal
        os="mac"
        open={true}
        workspaceName="Studio"
        clipboardPreview={{ kind: "note", content: "Safe note" }}
        folders={[
          { id: "fld_cap", name: "Captures", depth: 0, path: "Captures" },
        ]}
        foldersError="Could not load folders."
        onRetryFolders={onRetryFolders}
        defaultFolderId="fld_deleted_or_stale"
        onSave={onSave}
        onClose={vi.fn()}
      />,
    );

    expect(screen.getByRole("alert")).toHaveTextContent(
      "Could not load folders.",
    );
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(onRetryFolders).toHaveBeenCalledTimes(1);

    // Label, submitted folderId, and saved receipt must match resolved Captures (never fld_deleted_or_stale)
    expect(screen.getByRole("button", { name: /Folder/ })).toHaveTextContent(
      "Captures",
    );
    fireEvent.click(screen.getByRole("button", { name: "Save ↵" }));
    await waitFor(() => {
      expect(onSave).toHaveBeenCalledWith({
        kind: "note",
        content: "Safe note",
        folderId: "fld_cap",
      });
    });
    await waitFor(() => {
      expect(screen.getByText("Saved to Captures")).toBeInTheDocument();
    });
  });

  it("disables Save and blocks Enter while foldersLoading is true, and transitions to Sign in again on 401 foldersError", () => {
    const onSave = vi.fn();
    const { rerender } = render(
      <QuickCaptureModal
        os="mac"
        open={true}
        workspaceName="Studio"
        clipboardPreview={{ kind: "url", content: "https://example.org/a" }}
        foldersLoading={true}
        onSave={onSave}
        onClose={vi.fn()}
      />,
    );

    expect(screen.getByRole("button", { name: "Save ↵" })).toBeDisabled();
    fireEvent.keyDown(screen.getByLabelText("Page URL"), { key: "Enter" });
    expect(onSave).not.toHaveBeenCalled();

    rerender(
      <QuickCaptureModal
        os="mac"
        open={true}
        workspaceName="Studio"
        foldersError="Could not list folders: sign in again (HTTP 401)."
        onSave={onSave}
        onClose={vi.fn()}
      />,
    );
    expect(screen.getByText("Sign in again")).toBeInTheDocument();
  });
});
