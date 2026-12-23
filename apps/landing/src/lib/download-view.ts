// The subpath, not the package index: this module runs in the browser, and the
// index pulls in zod, which the site's script policy blocks (it probes eval).
import { type InstallerId, installers } from "@oa/shared/desktop-release";

/** What /download/ needs to know about the verified release, per installer. */
export type DownloadRelease = {
  version: string;
  notes: string;
  downloads: Partial<
    Record<InstallerId, { url: string; sha256: string; signed: boolean }>
  >;
};

/** The computer the browser reports. "mac" means a Mac with an unknown chip. */
export type DetectedComputer = InstallerId | "mac" | "unknown";

export const computerNames: Record<InstallerId, string> = {
  "mac-arm64": "macOS · Apple silicon",
  "mac-x64": "macOS · Intel",
  "win-x64": "Windows · x64",
};

export const chipHint =
  "On a Mac, check About This Mac for your chip or processor.";

export type DownloadStatus =
  | { kind: "text"; text: string }
  | {
      kind: "version";
      version: string;
      trust: "preview" | "Signed" | "Signed & notarized";
    };

export type DownloadView = {
  available: InstallerId[];
  /** The installer to offer, or "" when the visitor still has to choose. */
  selected: InstallerId | "";
  none: boolean;
  preview: boolean;
  platformLabel: string;
  download: { href: string; sha256: string } | null;
  status: DownloadStatus;
  heading: string;
  requirements: string;
  guide: { title: string; paragraphs: string[] };
};

function requirements(selected: InstallerId | "", available: InstallerId[]) {
  if (selected === "win-x64") return "Windows 10 or 11 · x64";
  if (selected)
    return `macOS 13 or later · ${computerNames[selected].split(" · ")[1]}`;
  if (!available.length) return "Use Open Artifacts in your browser.";
  const systems = [
    available.some((id) => id.startsWith("mac")) && "macOS 13 or later",
    available.includes("win-x64") && "Windows 10/11 x64",
  ].filter(Boolean);
  return systems.join(" or ");
}

/**
 * Everything /download/ shows for one visitor. Pure, so the server render and
 * the browser agree and every state is unit-tested. A manual `choice` wins
 * over the detected computer, and only installers in the release can be
 * selected. Signing is read per installer, so a signed release needs no
 * landing change.
 */
export function downloadView(
  release: DownloadRelease | null,
  detected: DetectedComputer,
  choice: string,
): DownloadView {
  const available = installers
    .map(({ id }) => id)
    .filter((id) => release?.downloads[id]);
  const picked = available.find((id) => id === choice);
  const selected = picked ?? (available.find((id) => id === detected) || "");
  const file = selected ? release?.downloads[selected] : undefined;
  const none = !release || !available.length;
  const win = selected === "win-x64";
  const preview = !!file && !file.signed;

  const status: DownloadStatus =
    release && file
      ? {
          kind: "version",
          version: release.version,
          trust: preview ? "preview" : win ? "Signed" : "Signed & notarized",
        }
      : {
          kind: "text",
          text: none
            ? "Desktop downloads are not available yet."
            : detected === "mac"
              ? "Apple menu → About This Mac"
              : detected === "win-x64"
                ? "Windows is unavailable in this release."
                : "Choose an installer for another computer.",
        };

  const guide = preview
    ? {
        title: "Unsigned preview",
        paragraphs: [
          "Verify the source and SHA-256 checksum first. Stop if you see a malware warning or your organization blocks the app.",
          win
            ? "If SmartScreen doesn’t recognize the app, choose More info → Run anyway if available."
            : "Try opening the app once. If macOS can’t verify the developer, open System Settings → Privacy & Security → Open Anyway.",
          "Install the first signed release manually to start automatic updates.",
        ],
      }
    : {
        title: selected ? "Ready to install" : "Using another device?",
        paragraphs: [
          selected
            ? "Open the downloaded file to install Open Artifacts."
            : none
              ? "Your workspace is available on the web."
              : "Select your computer above. On a Mac, check About This Mac for the chip or processor.",
        ],
      };

  return {
    available,
    selected,
    none,
    preview,
    platformLabel: selected
      ? computerNames[selected]
      : detected === "mac"
        ? "Choose your Mac chip"
        : "Choose your computer",
    download: file ? { href: file.url, sha256: file.sha256 } : null,
    status,
    heading: preview ? "First open" : "System requirements",
    requirements: requirements(selected, available),
    guide,
  };
}

const escapes: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
};
const escapeHtml = (text: string) =>
  text.replace(/[&<>"]/g, (c) => escapes[c] ?? c);

/** The line under the buttons. Only the unsigned label links, to the guide. */
export function statusHtml(status: DownloadStatus) {
  if (status.kind === "text") return escapeHtml(status.text);
  const trust =
    status.trust === "preview"
      ? '<a href="#info">Unsigned preview ↘</a>'
      : escapeHtml(status.trust);
  return `Version ${escapeHtml(status.version)} · ${trust}`;
}

export function guideHtml({ title, paragraphs }: DownloadView["guide"]) {
  return `<b>${escapeHtml(title)}</b>${paragraphs.map((p) => `<p>${escapeHtml(p)}</p>`).join("")}`;
}
