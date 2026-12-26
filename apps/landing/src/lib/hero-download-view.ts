// The subpath, not the package index: this module runs in the browser, and the
// index pulls in zod, which the site's script policy blocks (it probes eval).
import { type InstallerId, installers } from "@oa/shared/desktop-release";
import type { DetectedComputer } from "./download-view";
import type { LandingDownloads } from "./landing";

export const DEFAULT_HERO_NOTE = "Open source. Works with any agent.";

const COPY: Record<
  InstallerId,
  {
    buttonLabel: string;
    chipLabel: string;
    closerChip: string;
    pickerAriaLabel: string;
    unsignedGuidance: string;
  }
> = {
  "mac-arm64": {
    buttonLabel: "Download for Mac",
    chipLabel: "Apple silicon",
    closerChip: "Apple silicon",
    pickerAriaLabel: "Choose your computer. Selected: Mac, Apple silicon",
    unsignedGuidance:
      "If your Mac blocks it, open System Settings → Privacy & Security → Open Anyway.",
  },
  "mac-x64": {
    buttonLabel: "Download for Mac",
    chipLabel: "Intel",
    closerChip: "Intel",
    pickerAriaLabel: "Choose your computer. Selected: Mac, Intel",
    unsignedGuidance:
      "If your Mac blocks it, open System Settings → Privacy & Security → Open Anyway.",
  },
  "win-x64": {
    buttonLabel: "Download for Windows",
    chipLabel: "x64",
    closerChip: "Windows x64",
    pickerAriaLabel: "Choose your computer. Selected: Windows x64",
    unsignedGuidance: "If Windows blocks it, choose More info → Run anyway.",
  },
};

export type HeroDownloadView =
  | {
      active: false;
      available: InstallerId[];
      heroDefaultNote: string;
    }
  | {
      active: true;
      available: InstallerId[];
      selected: InstallerId;
      href: string;
      buttonLabel: string;
      chipLabel: string;
      pickerAriaLabel: string;
      unsigned: boolean;
      helpHref: string;
      unsignedGuidance: string;
      showIntelLink: boolean;
      closerChip: string;
      heroDefaultNote: string;
    };

/**
 * Pure view model for the landing page's hero split download button and closer
 * download CTA (design of record U4ZEWQENDoKtB8th v1).
 *
 * - Phones, Linux, unsupported desktops, and computers whose platform has no
 *   matching installer in the release return `active: false` (fallback buttons).
 * - When a Mac's browser withholds its chip (`detected === "mac"`), defaults
 *   to `mac-arm64` with `showIntelLink: true` when `mac-x64` is also available.
 * - A manual `choice` overrides the detected installer only if present in the
 *   release.
 */
export function resolveHeroDownload(
  downloads: LandingDownloads,
  preview: readonly string[],
  detected: DetectedComputer,
  choice: InstallerId | "" = "",
): HeroDownloadView {
  const available = installers
    .map(({ id }) => id)
    .filter((id) => Boolean(downloads[id]));

  let initial: InstallerId | null = null;
  let macChipHidden = false;
  if (detected === "mac") {
    if (downloads["mac-arm64"]) {
      initial = "mac-arm64";
      macChipHidden = true;
    } else if (downloads["mac-x64"]) {
      initial = "mac-x64";
    }
  } else if (detected !== "unknown" && downloads[detected]) {
    initial = detected;
  }

  if (!initial) {
    return {
      active: false,
      available,
      heroDefaultNote: DEFAULT_HERO_NOTE,
    };
  }

  const selected = choice && downloads[choice] ? choice : initial;
  const href = downloads[selected];
  if (!href) {
    return {
      active: false,
      available,
      heroDefaultNote: DEFAULT_HERO_NOTE,
    };
  }

  const meta = COPY[selected];
  const unsigned = preview.includes(selected);
  const showIntelLink =
    macChipHidden && selected === "mac-arm64" && Boolean(downloads["mac-x64"]);

  return {
    active: true,
    available,
    selected,
    href,
    buttonLabel: meta.buttonLabel,
    chipLabel: meta.chipLabel,
    pickerAriaLabel: meta.pickerAriaLabel,
    unsigned,
    helpHref: `/download/?installer=${selected}#info`,
    unsignedGuidance: meta.unsignedGuidance,
    showIntelLink,
    closerChip: meta.closerChip,
    heroDefaultNote: DEFAULT_HERO_NOTE,
  };
}
