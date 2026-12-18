// The one root package configured in release-please-config.json. Check the
// *first* section only. A matching version or citation lower down is old news.
export const SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
export const RELEASE_BRANCH =
  "release-please--branches--main--components--open-artifacts";

export function cmpSemver(a: string, b: string): number {
  const x = a.split(".").map(Number);
  const y = b.split(".").map(Number);
  for (let k = 0; k < 3; k++) if (x[k] !== y[k]) return x[k] - y[k];
  return 0;
}

export function titleVersion(title: string): string {
  return /^chore\(main\): release (\S+)$/.exec(title.trim())?.[1] ?? "";
}

export function section(changelog: string): string {
  return changelog.replaceAll("\r\n", "\n").split(/^## /m)[1]?.trim() ?? "";
}

export function headingVersion(changelog: string): string {
  const heading = section(changelog);
  const match = /^(?:\[v?([^\]\s]+)\]|v?([^\s]+))(?=\s|\(|$)/.exec(heading);
  return match?.[1] ?? match?.[2] ?? "";
}

export function jsonField(text: string, key: "." | "version"): string {
  try {
    const v = JSON.parse(text)?.[key];
    return typeof v === "string" ? v : "";
  } catch {
    return "";
  }
}

export type ReleaseFiles = {
  manifest: string;
  pkg: string;
  changelog: string;
};

export function fileProblems(title: string, files: ReleaseFiles): string[] {
  const found: [string, string][] = [
    ["title", titleVersion(title)],
    [".release-please-manifest.json", jsonField(files.manifest, ".")],
    ["package.json", jsonField(files.pkg, "version")],
    ["CHANGELOG.md", headingVersion(files.changelog)],
  ];
  const out: string[] = [];
  for (const [where, v] of found)
    if (!SEMVER.test(v)) out.push(`no version readable from ${where}`);
  if (!out.length && new Set(found.map(([, v]) => v)).size > 1)
    out.push(
      `versions disagree: ${found.map(([w, v]) => `${w} ${v}`).join(", ")}`,
    );
  return out;
}

export type Change = { sha: string; message: string };

/** A later fix or feature can leave all three versions consistent and still
 * be absent from the release. Look for its hash or squash PR in the new notes. */
export function missingChanges(changelog: string, changes: Change[]): string[] {
  const notes = section(changelog);
  const version = headingVersion(changelog);
  return changes.flatMap(({ sha, message }) => {
    const subject = message.split("\n")[0];
    const force = /^Release-As:\s*(\d+\.\d+\.\d+)\s*$/im.exec(message)?.[1];
    if (force && force !== version)
      return [`commit ${sha} requests Release-As: ${force}, found ${version}`];
    if (
      !force &&
      !/^(?:fix|feat|feature|perf|revert)(?:\([^)]+\))?!?:\s|^[a-z]+(?:\([^)]+\))?!:\s/.test(
        subject,
      ) &&
      !/^BREAKING[ -]CHANGE:\s/m.test(message)
    )
      return [];
    const pr = /\(#(\d+)\)$/.exec(subject)?.[1];
    if (
      new RegExp(`\\b(?:${sha}|${sha.slice(0, 7)})\\b`).test(notes) ||
      (pr && new RegExp(`#${pr}\\b`).test(notes))
    )
      return [];
    return [`CHANGELOG.md is missing ${sha}${pr ? ` (#${pr})` : ""}`];
  });
}
