import { describe, expect, it, vi } from "vitest";
import {
  buildQuickCaptureMarkdown,
  createQuickCaptureShortcutController,
  DEFAULT_QUICK_CAPTURE_ACCELERATOR,
  formatQuickCaptureAccelerator,
  QuickCapturePayloadSchema,
  readClipboardCapture,
  sanitizeCaptureUrl,
} from "../src/quick-capture.ts";

const SAMPLE_PNG_DATA_URL = `data:image/png;base64,${Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
]).toString("base64")}`;

describe("quick-capture core", () => {
  it("formats platform accelerators cleanly", () => {
    expect(DEFAULT_QUICK_CAPTURE_ACCELERATOR).toBe("CommandOrControl+Shift+O");
    expect(formatQuickCaptureAccelerator("darwin")).toBe("Cmd+Shift+O");
    expect(formatQuickCaptureAccelerator("win32")).toBe("Ctrl+Shift+O");
    expect(formatQuickCaptureAccelerator("linux")).toBe("Ctrl+Shift+O");
  });

  it("sanitizes capture URLs and rejects unsafe schemes/credentials", () => {
    expect(
      sanitizeCaptureUrl(
        "https://docs.example.com/page?id=7&utm_source=email&token=secret",
      ),
    ).toBe("https://docs.example.com/page?id=7");
    expect(() => sanitizeCaptureUrl("javascript:alert(1)")).toThrow();
    expect(() => sanitizeCaptureUrl("file:///etc/passwd")).toThrow();
    expect(() =>
      sanitizeCaptureUrl("https://user:pass@docs.example.com"),
    ).toThrow();
  });

  it("validates QuickCapturePayloadSchema strictly", () => {
    expect(
      QuickCapturePayloadSchema.parse({
        kind: "url",
        content: "https://example.com/a?utm_medium=social",
      }),
    ).toEqual({
      kind: "url",
      content: "https://example.com/a",
    });

    expect(() =>
      QuickCapturePayloadSchema.parse({
        kind: "url",
        content: "javascript:alert(1)",
      }),
    ).toThrow();

    expect(() =>
      QuickCapturePayloadSchema.parse({
        kind: "image",
        imageDataUrl: "data:image/svg+xml;base64,PHN2Zz4=",
      }),
    ).toThrow();

    expect(() =>
      QuickCapturePayloadSchema.parse({
        kind: "text",
        content: "hi",
        extra: true,
      }),
    ).toThrow();
  });

  it("builds private-by-default Markdown with frontmatter and note", () => {
    const out = buildQuickCaptureMarkdown(
      {
        kind: "note",
        title: "Idea",
        content: "Ship Slice 1",
        sourceUrl: "https://example.com/spec?api_key=leak",
        note: "Remember tests",
      },
      "2026-12-24T04:00:00.000Z",
    );
    expect(out.title).toBe("Idea");
    expect(out.sourceUrl).toBe("https://example.com/spec");
    expect(out.markdown).toContain("visibility: private");
    expect(out.markdown).toContain('source_url: "https://example.com/spec"');
    expect(out.markdown).toContain("> **Note:** Remember tests");
    expect(out.markdown).toContain("Ship Slice 1");
    expect(out.markdown).not.toContain("api_key=leak");
  });

  it("reads PNG image, URL, plain text, and empty clipboard cleanly", () => {
    expect(
      readClipboardCapture({
        readImage: () => ({
          isEmpty: () => false,
          toDataURL: () => SAMPLE_PNG_DATA_URL,
        }),
        readText: () => "ignored",
      }),
    ).toEqual({ kind: "image", imageDataUrl: SAMPLE_PNG_DATA_URL });

    expect(
      readClipboardCapture({
        readText: () => "  https://example.com/post?token=abc  ",
      }),
    ).toEqual({ kind: "url", content: "https://example.com/post" });

    expect(readClipboardCapture({ readText: () => "Quick snippet" })).toEqual({
      kind: "text",
      content: "Quick snippet",
    });

    expect(readClipboardCapture({ readText: () => "   " })).toBeNull();
    expect(
      readClipboardCapture({
        readText: () => {
          throw new Error("denied");
        },
      }),
    ).toBeNull();

    // Enforces UTF-8 byte cap (multi-byte emoji exceeds byte cap before UTF-16 length)
    const multiByte = "😀".repeat(300_000); // 600k UTF-16 code units, 1.2 MB UTF-8
    const clipped = readClipboardCapture({ readText: () => multiByte });
    expect(clipped?.kind).toBe("text");
    if (clipped?.kind === "text") {
      expect(Buffer.byteLength(clipped.content, "utf8")).toBeLessThanOrEqual(
        1024 * 1024,
      );
    }
  });

  it("escapes Markdown note HTML, percent-encodes URL destinations, and strips token fragments", () => {
    expect(sanitizeCaptureUrl("https://example.com/a#api_key=leak")).toBe(
      "https://example.com/a",
    );
    const out = buildQuickCaptureMarkdown(
      {
        kind: "url",
        content: "https://example.com/p(1)?x=1",
        title: "A\u2028B",
        note: "<img onerror=alert(1)>",
      },
      "2026-12-24T04:00:00.000Z",
    );
    expect(out.markdown).not.toContain("\u2028");
    expect(out.markdown).toContain("\\<img onerror=alert(1)\\>");
    expect(out.markdown).toContain("(https://example.com/p%281%29?x=1)");
  });

  it("registers, triggers, reconfigures, handles conflicts non-fatally, and unregisters on dispose", () => {
    const callbacks = new Map<string, () => void>();
    const unregister = vi.fn((accel: string) => callbacks.delete(accel));
    const register = vi.fn((accel: string, cb: () => void) => {
      if (accel === "CommandOrControl+Shift+B") return false;
      if (accel === "CommandOrControl+Shift+X") throw new Error("OS error");
      callbacks.set(accel, cb);
      return true;
    });
    const onTrigger = vi.fn();
    const onError = vi.fn();

    const ctrl = createQuickCaptureShortcutController(
      { register, unregister },
      onTrigger,
      { onError },
    );

    expect(ctrl.register()).toEqual({
      registered: true,
      accelerator: "CommandOrControl+Shift+O",
    });
    callbacks.get("CommandOrControl+Shift+O")?.();
    expect(onTrigger).toHaveBeenCalledTimes(1);

    // Reconfiguring unregisters the previous shortcut and handles conflicts non-fatally.
    expect(
      ctrl.reconfigure({ accelerator: "CommandOrControl+Shift+B" }),
    ).toEqual({
      registered: false,
      accelerator: "CommandOrControl+Shift+B",
      reason: "already-in-use",
    });
    expect(unregister).toHaveBeenCalledWith("CommandOrControl+Shift+O");
    expect(onError).toHaveBeenCalledWith(
      "already-in-use",
      "CommandOrControl+Shift+B",
    );

    // Thrown registration errors are non-fatal.
    expect(
      ctrl.reconfigure({ accelerator: "CommandOrControl+Shift+X" }),
    ).toEqual({
      registered: false,
      accelerator: "CommandOrControl+Shift+X",
      reason: "error",
    });

    // Re-registering valid shortcut and disposing unregisters cleanly once.
    expect(
      ctrl.reconfigure({ accelerator: "CommandOrControl+Shift+O" }),
    ).toEqual({
      registered: true,
      accelerator: "CommandOrControl+Shift+O",
    });
    ctrl.dispose();
    ctrl.dispose();
    expect(unregister).toHaveBeenCalledTimes(2);
    expect(ctrl.status().registered).toBe(false);
  });
});
