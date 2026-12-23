import { describe, expect, it } from "vitest";
import {
  computerNames,
  type DownloadRelease,
  downloadView,
  guideHtml,
  statusHtml,
} from "../src/lib/download-view";

const file = (name: string, signed: boolean) => ({
  url: `https://example.test/${name}`,
  sha256: "a".repeat(64),
  signed,
});
const release = (
  mac: boolean | null,
  win: boolean | null,
): DownloadRelease => ({
  version: "1.2.3",
  notes: "https://example.test/notes",
  downloads: {
    ...(mac === null
      ? {}
      : {
          "mac-arm64": file("arm.dmg", mac),
          "mac-x64": file("intel.dmg", mac),
        }),
    ...(win === null ? {} : { "win-x64": file("setup.exe", win) }),
  },
});

const unsignedBoth = release(false, false);
const signedBoth = release(true, true);

describe("download view: computer selection", () => {
  it.each([
    ["mac-arm64", "mac-arm64"],
    ["mac-x64", "mac-x64"],
    ["win-x64", "win-x64"],
  ] as const)("selects the detected %s installer", (detected, expected) => {
    const view = downloadView(signedBoth, detected, "");
    expect(view.selected).toBe(expected);
    expect(view.download?.href).toContain("https://example.test/");
    expect(view.platformLabel).toBe(computerNames[expected]);
  });

  it("asks which Mac chip when the browser withholds it, and never guesses Intel", () => {
    const view = downloadView(signedBoth, "mac", "");
    expect(view.selected).toBe("");
    expect(view.download).toBeNull();
    expect(view.platformLabel).toBe("Choose your Mac chip");
    expect(view.status).toEqual({
      kind: "text",
      text: "Apple menu → About This Mac",
    });
    expect(view.guide.title).toBe("Using another device?");
  });

  it("keeps unsupported computers on the picker", () => {
    const view = downloadView(signedBoth, "unknown", "");
    expect(view.selected).toBe("");
    expect(view.platformLabel).toBe("Choose your computer");
    expect(view.status).toEqual({
      kind: "text",
      text: "Choose an installer for another computer.",
    });
  });

  it("lets a manual choice win over the detected computer", () => {
    expect(downloadView(signedBoth, "mac-arm64", "win-x64").selected).toBe(
      "win-x64",
    );
    expect(downloadView(signedBoth, "unknown", "mac-x64").selected).toBe(
      "mac-x64",
    );
  });

  it("validates the choice against the release and ignores anything else", () => {
    const macOnly = release(false, null);
    expect(downloadView(macOnly, "mac-arm64", "win-x64").selected).toBe(
      "mac-arm64",
    );
    for (const bad of ["", "linux", "__proto__", "mac-arm64 ", "MAC-ARM64"])
      expect(downloadView(macOnly, "unknown", bad).selected).toBe("");
    expect(downloadView(macOnly, "unknown", "win-x64").available).toEqual([
      "mac-arm64",
      "mac-x64",
    ]);
  });

  it("says so when the detected computer has no installer in this release", () => {
    const view = downloadView(release(true, null), "win-x64", "");
    expect(view.selected).toBe("");
    expect(view.status).toEqual({
      kind: "text",
      text: "Windows is unavailable in this release.",
    });
    expect(view.requirements).toBe("macOS 13 or later");
  });

  it("falls back to the browser when nothing is published", () => {
    for (const none of [null, release(null, null)]) {
      const view = downloadView(none, "mac-arm64", "mac-arm64");
      expect(view.none).toBe(true);
      expect(view.download).toBeNull();
      expect(view.status).toEqual({
        kind: "text",
        text: "Desktop downloads are not available yet.",
      });
      expect(view.requirements).toBe("Use Open Artifacts in your browser.");
      expect(view.guide).toEqual({
        title: "Using another device?",
        paragraphs: ["Your workspace is available on the web."],
      });
    }
  });
});

describe("download view: honest signing labels", () => {
  it("labels an unsigned macOS preview and never claims signing or notarization", () => {
    const view = downloadView(unsignedBoth, "mac-arm64", "");
    expect(view.preview).toBe(true);
    expect(view.status).toEqual({
      kind: "version",
      version: "1.2.3",
      trust: "preview",
    });
    expect(view.heading).toBe("First open");
    expect(view.requirements).toBe("macOS 13 or later · Apple silicon");
    const html = statusHtml(view.status) + guideHtml(view.guide);
    expect(html).toContain("Unsigned preview");
    expect(html).toContain("Privacy &amp; Security → Open Anyway");
    expect(html).toContain("Install the first signed release manually");
    expect(html).not.toMatch(/notarized|Signed/);
  });

  it("gives Windows its own SmartScreen steps", () => {
    const view = downloadView(unsignedBoth, "win-x64", "");
    expect(view.preview).toBe(true);
    expect(view.requirements).toBe("Windows 10 or 11 · x64");
    expect(view.guide.paragraphs.join(" ")).toContain(
      "choose More info → Run anyway",
    );
    expect(view.guide.paragraphs.join(" ")).not.toContain("Open Anyway");
    expect(statusHtml(view.status)).not.toMatch(/Signed/);
  });

  it("renders the signed state automatically when the release declares signing", () => {
    const mac = downloadView(signedBoth, "mac-x64", "");
    expect(mac.preview).toBe(false);
    expect(statusHtml(mac.status)).toBe(
      "Version 1.2.3 · Signed &amp; notarized",
    );
    expect(mac.heading).toBe("System requirements");
    expect(mac.guide).toEqual({
      title: "Ready to install",
      paragraphs: ["Open the downloaded file to install Open Artifacts."],
    });
    const win = downloadView(signedBoth, "win-x64", "");
    expect(statusHtml(win.status)).toBe("Version 1.2.3 · Signed");
  });

  it("decides each platform on its own", () => {
    const mixed = release(false, true);
    expect(downloadView(mixed, "mac-arm64", "").preview).toBe(true);
    expect(downloadView(mixed, "win-x64", "").preview).toBe(false);
    const other = release(true, false);
    expect(downloadView(other, "mac-arm64", "").preview).toBe(false);
    expect(downloadView(other, "win-x64", "").preview).toBe(true);
    // Switching computers switches the label with it.
    expect(downloadView(other, "mac-arm64", "win-x64").status).toMatchObject({
      trust: "preview",
    });
  });

  it("describes the systems in the release before one is picked", () => {
    expect(downloadView(signedBoth, "unknown", "").requirements).toBe(
      "macOS 13 or later or Windows 10/11 x64",
    );
    expect(downloadView(release(true, null), "unknown", "").requirements).toBe(
      "macOS 13 or later",
    );
    expect(downloadView(release(null, true), "unknown", "").requirements).toBe(
      "Windows 10/11 x64",
    );
  });

  it("exposes the verified digest of the offered installer only", () => {
    const view = downloadView(signedBoth, "win-x64", "");
    expect(view.download?.sha256).toBe("a".repeat(64));
    expect(downloadView(signedBoth, "unknown", "").download).toBeNull();
  });
});

describe("download view: copy rules", () => {
  it("never uses em dashes or infrastructure vendor names", () => {
    const every = [
      unsignedBoth,
      signedBoth,
      release(false, true),
      release(true, false),
      release(true, null),
      null,
    ].flatMap((r) =>
      (["mac-arm64", "mac-x64", "win-x64", "mac", "unknown"] as const).map(
        (detected) => downloadView(r, detected, ""),
      ),
    );
    for (const view of every) {
      const text = [
        view.platformLabel,
        view.heading,
        view.requirements,
        statusHtml(view.status),
        guideHtml(view.guide),
      ].join(" ");
      expect(text).not.toContain("—");
      expect(text).not.toMatch(/cloudflare|wrangler|github|r2\b|d1\b/i);
    }
  });

  it("escapes anything it renders as HTML", () => {
    expect(statusHtml({ kind: "text", text: "<img src=x onerror=1>" })).toBe(
      "&lt;img src=x onerror=1&gt;",
    );
    expect(guideHtml({ title: "<b>", paragraphs: ['"quoted" & more'] })).toBe(
      "<b>&lt;b&gt;</b><p>&quot;quoted&quot; &amp; more</p>",
    );
  });
});
