import { describe, expect, it } from "vitest";
import {
  DEFAULT_HERO_NOTE,
  resolveHeroDownload,
} from "../src/lib/hero-download-view";

const all = {
  "mac-arm64": "https://example.test/Open-Artifacts-1.2.3-mac-arm64.dmg",
  "mac-x64": "https://example.test/Open-Artifacts-1.2.3-mac-x64.dmg",
  "win-x64": "https://example.test/Open-Artifacts-1.2.3-win-x64-setup.exe",
};

describe("hero download view", () => {
  it.each([
    [
      "mac-arm64",
      "Download for Mac",
      "Apple silicon",
      "Apple silicon",
      "Choose your computer. Selected: Mac, Apple silicon",
      "System Settings → Privacy & Security → Open Anyway.",
    ],
    [
      "mac-x64",
      "Download for Mac",
      "Intel",
      "Intel",
      "Choose your computer. Selected: Mac, Intel",
      "System Settings → Privacy & Security → Open Anyway.",
    ],
    [
      "win-x64",
      "Download for Windows",
      "x64",
      "Windows x64",
      "Choose your computer. Selected: Windows x64",
      "choose More info → Run anyway.",
    ],
  ] as const)(
    "resolves detected %s with unsigned preview guidance",
    (detected, buttonLabel, chipLabel, closerChip, pickerAriaLabel, guidance) => {
      const view = resolveHeroDownload(
        all,
        ["mac-arm64", "mac-x64", "win-x64"],
        detected,
      );
      expect(view).toMatchObject({
        active: true,
        available: ["mac-arm64", "mac-x64", "win-x64"],
        selected: detected,
        href: all[detected],
        buttonLabel,
        chipLabel,
        closerChip,
        pickerAriaLabel,
        unsigned: true,
        helpHref: `/download/?installer=${detected}#info`,
        showIntelLink: false,
        heroDefaultNote: DEFAULT_HERO_NOTE,
      });
      if (view.active) expect(view.unsignedGuidance).toContain(guidance);
    },
  );

  it("defaults hidden-chip Macs to Apple silicon with an Intel switcher link", () => {
    const unsigned = resolveHeroDownload(
      all,
      ["mac-arm64", "mac-x64", "win-x64"],
      "mac",
    );
    expect(unsigned).toMatchObject({
      active: true,
      selected: "mac-arm64",
      href: all["mac-arm64"],
      buttonLabel: "Download for Mac",
      chipLabel: "Apple silicon",
      unsigned: true,
      showIntelLink: true,
    });

    const signed = resolveHeroDownload(all, [], "mac");
    expect(signed).toMatchObject({
      active: true,
      selected: "mac-arm64",
      unsigned: false,
      showIntelLink: true,
    });

    const switched = resolveHeroDownload(all, [], "mac", "mac-x64");
    expect(switched).toMatchObject({
      active: true,
      selected: "mac-x64",
      href: all["mac-x64"],
      chipLabel: "Intel",
      showIntelLink: false,
    });

    const armOnly = resolveHeroDownload(
      { "mac-arm64": all["mac-arm64"] },
      [],
      "mac",
    );
    expect(armOnly).toMatchObject({
      active: true,
      selected: "mac-arm64",
      showIntelLink: false,
    });

    const intelOnly = resolveHeroDownload(
      { "mac-x64": all["mac-x64"] },
      [],
      "mac",
    );
    expect(intelOnly).toMatchObject({
      active: true,
      selected: "mac-x64",
      showIntelLink: false,
    });
  });

  it("keeps phones, Linux and unsupported computers on fallback buttons", () => {
    expect(resolveHeroDownload(all, [], "unknown")).toEqual({
      active: false,
      available: ["mac-arm64", "mac-x64", "win-x64"],
      heroDefaultNote: DEFAULT_HERO_NOTE,
    });
    expect(
      resolveHeroDownload(
        { "mac-arm64": all["mac-arm64"], "mac-x64": all["mac-x64"] },
        [],
        "win-x64",
      ),
    ).toMatchObject({ active: false, available: ["mac-arm64", "mac-x64"] });
    expect(resolveHeroDownload({}, [], "mac-arm64")).toMatchObject({
      active: false,
      available: [],
    });
  });

  it("tracks signed vs unsigned per installer when switching in a mixed release", () => {
    const macUnsigned = resolveHeroDownload(
      all,
      ["mac-arm64", "mac-x64"],
      "mac-arm64",
    );
    expect(macUnsigned).toMatchObject({ active: true, unsigned: true });

    const switchedToSignedWin = resolveHeroDownload(
      all,
      ["mac-arm64", "mac-x64"],
      "mac-arm64",
      "win-x64",
    );
    expect(switchedToSignedWin).toMatchObject({
      active: true,
      selected: "win-x64",
      unsigned: false,
    });
  });

  it("never contains em dashes or infrastructure vendor names", () => {
    for (const detected of [
      "mac-arm64",
      "mac-x64",
      "win-x64",
      "mac",
      "unknown",
    ] as const) {
      const view = resolveHeroDownload(
        all,
        ["mac-arm64", "mac-x64", "win-x64"],
        detected,
      );
      const copy = view.active
        ? [
            view.buttonLabel,
            view.chipLabel,
            view.closerChip,
            view.pickerAriaLabel,
            view.unsignedGuidance,
            view.heroDefaultNote,
          ].join(" ")
        : view.heroDefaultNote;
      expect(copy).not.toContain("—");
      expect(copy).not.toMatch(/cloudflare|wrangler|github|r2\b|d1\b/i);
    }
  });
});
