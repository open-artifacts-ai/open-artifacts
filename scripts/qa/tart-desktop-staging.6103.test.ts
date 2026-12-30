import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const REPO_ROOT = resolve(import.meta.dirname, "../..");
const TART_SCRIPT = join(REPO_ROOT, "scripts/qa/tart-desktop-staging.sh");

function runBash(
  script: string,
  args: string[],
  env?: NodeJS.ProcessEnv,
): { status: number | null; stdout: string; stderr: string } {
  const res = spawnSync("bash", [script, ...args], {
    encoding: "utf8",
    env: env ?? process.env,
  });
  return {
    status: res.status,
    stdout: res.stdout ?? "",
    stderr: res.stderr ?? "",
  };
}

function hasBinary(name: string): boolean {
  const res = spawnSync(name, ["--version"], { encoding: "utf8" });
  return res.status === 0;
}

function sha256Hex(content: string): string {
  return createHash("sha256").update(content).digest("hex");
}

function writeMacTartStubs(stubBin: string): void {
  mkdirSync(stubBin, { recursive: true });
  writeFileSync(
    join(stubBin, "uname"),
    `#!/usr/bin/env bash
case "\${1:-}" in
  -s) echo Darwin ;;
  -m) echo arm64 ;;
  *) echo Darwin ;;
esac
`,
  );
  writeFileSync(
    join(stubBin, "tart"),
    `#!/usr/bin/env bash
case "$1" in
  list) echo "oa-qa-golden" ;;
  clone|delete) exit 0 ;;
  run)
    for a in "$@"; do
      if [[ "$a" == --dir=oa-qa:* ]]; then
        shared="\${a#--dir=oa-qa:}"
        if [[ -n "\${OA_TEST_STAGE_LIST_OUT:-}" ]]; then
          ls -1 "$shared" > "$OA_TEST_STAGE_LIST_OUT"
        fi
      fi
    done
    exit 0
    ;;
esac
`,
  );
  chmodSync(join(stubBin, "uname"), 0o755);
  chmodSync(join(stubBin, "tart"), 0o755);
}

function makeServerReleases(start: number, count: number) {
  return Array.from({ length: count }, (_, idx) => {
    const n = start - idx;
    return {
      tag_name: `v0.${n}.0`,
      draft: false,
      assets: [],
    };
  });
}

describe("QA harness fixes (#6103): --fetch-latest pagination & init-golden CLT diagnostics", () => {
  const tempDirs: string[] = [];

  function makeTmp(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  describe("--fetch-latest R2 primary & GitHub Releases pagination", () => {
    it.each(["node", "python3"] as const)(
      "paginates GitHub Releases via per_page=100 + Link rel=next when R2 returns 404, skips draft/incomplete desktop releases, stops on first complete match, and verifies SHA-256 (%s)",
      (jsonTool) => {
        if (!hasBinary(jsonTool)) return;

        const work = makeTmp(`oa-qa-6103-paginate-${jsonTool}-`);
        const stubBin = join(work, "bin");
        const runTmp = join(work, "tmp");
        const fixturesDir = join(work, "fixtures");
        const urlsLog = join(work, "curl-urls.log");
        const stagedList = join(work, "staged-files.txt");
        mkdirSync(runTmp);
        mkdirSync(fixturesDir);
        writeMacTartStubs(stubBin);

        const dmgBody = "MOCK_DMG_PAYLOAD_0_648_0_ARM64\n";
        const dmgSha = sha256Hex(dmgBody);
        const dmgName = "Open-Artifacts-0.648.0-mac-arm64.dmg";
        const dmgUrl = `https://github.com/open-artifacts-ai/open-artifacts/releases/download/v0.648.0-desktop/${dmgName}`;
        const shaUrl = `${dmgUrl}.sha256`;

        // Page 1: 98 server releases + 1 draft desktop release + 1 incomplete desktop release missing .sha256.
        const page1 = [
          {
            tag_name: "v0.699.0-desktop",
            draft: true,
            assets: [
              {
                name: "Open-Artifacts-0.699.0-mac-arm64.dmg",
                browser_download_url:
                  "https://github.com/open-artifacts-ai/open-artifacts/releases/download/v0.699.0-desktop/Open-Artifacts-0.699.0-mac-arm64.dmg",
              },
              {
                name: "Open-Artifacts-0.699.0-mac-arm64.dmg.sha256",
                browser_download_url:
                  "https://github.com/open-artifacts-ai/open-artifacts/releases/download/v0.699.0-desktop/Open-Artifacts-0.699.0-mac-arm64.dmg.sha256",
              },
            ],
          },
          {
            tag_name: "v0.698.0-desktop",
            draft: false,
            assets: [
              {
                name: "Open-Artifacts-0.698.0-mac-arm64.dmg",
                browser_download_url:
                  "https://github.com/open-artifacts-ai/open-artifacts/releases/download/v0.698.0-desktop/Open-Artifacts-0.698.0-mac-arm64.dmg",
              },
            ],
          },
          ...makeServerReleases(697, 98),
        ];

        // Page 2: server releases + real v0.648.0-desktop with BOTH .dmg and .sha256 (even though page 3 exists).
        const page2 = [
          ...makeServerReleases(599, 10),
          {
            tag_name: "v0.648.0-desktop",
            draft: false,
            assets: [
              { name: dmgName, browser_download_url: dmgUrl },
              { name: `${dmgName}.sha256`, browser_download_url: shaUrl },
            ],
          },
        ];

        writeFileSync(join(fixturesDir, "p1.json"), JSON.stringify(page1));
        writeFileSync(join(fixturesDir, "p2.json"), JSON.stringify(page2));
        writeFileSync(join(fixturesDir, "dmg.bin"), dmgBody);
        writeFileSync(
          join(fixturesDir, "dmg.sha256"),
          `${dmgSha}  ${dmgName}\n`,
        );

        writeFileSync(
          join(stubBin, "curl"),
          `#!/usr/bin/env bash
set -euo pipefail
hdr=""
out=""
url=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    -D) hdr="$2"; shift 2 ;;
    -o) out="$2"; shift 2 ;;
    -H|-w|--proto|--max-redirs|--connect-timeout|--max-time) shift 2 ;;
    https://*) url="$1"; shift ;;
    *) shift ;;
  esac
done
printf '%s\\n' "$url" >> "${urlsLog}"
case "$url" in
  "https://downloads.open-artifacts.com/desktop/desktop-release.json")
    printf 'HTTP/2 404\\r\\n\\r\\n' > "$hdr"
    : > "$out"
    printf '404'
    ;;
  "https://api.github.com/repos/open-artifacts-ai/open-artifacts/releases?per_page=100")
    printf 'HTTP/2 200\\r\\nlink: <https://api.github.com/repositories/1424382782/releases?per_page=100&page=2>; rel="next", <https://api.github.com/repositories/1424382782/releases?per_page=100&page=5>; rel="last"\\r\\n\\r\\n' > "$hdr"
    cp "${fixturesDir}/p1.json" "$out"
    printf '200'
    ;;
  "https://api.github.com/repositories/1424382782/releases?per_page=100&page=2")
    printf 'HTTP/2 200\\r\\nLink: <https://api.github.com/repositories/1424382782/releases?per_page=100&page=1>; rel="prev", <https://api.github.com/repositories/1424382782/releases?per_page=100&page=3>; rel="next"\\r\\n\\r\\n' > "$hdr"
    cp "${fixturesDir}/p2.json" "$out"
    printf '200'
    ;;
  "${shaUrl}")
    printf 'HTTP/2 200\\r\\n\\r\\n' > "$hdr"
    cp "${fixturesDir}/dmg.sha256" "$out"
    printf '200'
    ;;
  "${dmgUrl}")
    printf 'HTTP/2 302\\r\\nLocation: https://objects.githubusercontent.com/github-production-release-asset/0648?sig=ok\\r\\n\\r\\n' > "$hdr"
    : > "$out"
    printf '302'
    ;;
  "https://objects.githubusercontent.com/github-production-release-asset/0648?sig=ok")
    printf 'HTTP/2 200\\r\\n\\r\\n' > "$hdr"
    cp "${fixturesDir}/dmg.bin" "$out"
    printf '200'
    ;;
  *)
    printf 'HTTP/2 404\\r\\n\\r\\n' > "$hdr"
    : > "$out"
    printf '404'
    ;;
esac
`,
        );
        chmodSync(join(stubBin, "curl"), 0o755);

        const res = runBash(TART_SCRIPT, ["run", "--fetch-latest"], {
          ...process.env,
          PATH: `${stubBin}:${process.env.PATH ?? ""}`,
          TMPDIR: runTmp,
          OA_QA_JSON_TOOL: jsonTool,
          OA_TEST_STAGE_LIST_OUT: stagedList,
        });

        expect(res.status, `${res.stdout}\n${res.stderr}`).toBe(0);
        expect(res.stdout).toContain(
          `Verified SHA-256 for ${dmgName}: ${dmgSha}`,
        );

        const urls = readFileSync(urlsLog, "utf8").trim().split("\n");
        expect(urls).toEqual([
          "https://downloads.open-artifacts.com/desktop/desktop-release.json",
          "https://api.github.com/repos/open-artifacts-ai/open-artifacts/releases?per_page=100",
          "https://api.github.com/repositories/1424382782/releases?per_page=100&page=2",
          shaUrl,
          dmgUrl,
          "https://objects.githubusercontent.com/github-production-release-asset/0648?sig=ok",
        ]);
        // Stopped as soon as match was found on page 2 (never fetched page 3!).
        expect(urls.some((u) => u.includes("page=3"))).toBe(false);
        expect(readFileSync(stagedList, "utf8")).toContain(dmgName);
        // Temp staging dirs cleaned up on exit.
        expect(readdirSync(runTmp)).toEqual([]);
      },
    );

    it("falls back to &page=N pagination when Link header is absent on a full 100-item page", () => {
      const work = makeTmp("oa-qa-6103-no-link-");
      const stubBin = join(work, "bin");
      const runTmp = join(work, "tmp");
      const fixturesDir = join(work, "fixtures");
      const urlsLog = join(work, "curl-urls.log");
      mkdirSync(runTmp);
      mkdirSync(fixturesDir);
      writeMacTartStubs(stubBin);

      const dmgBody = "DMG_NO_LINK_HEADER_FALLBACK\n";
      const dmgSha = sha256Hex(dmgBody);
      const dmgName = "Open-Artifacts-0.648.0-mac-arm64.dmg";
      const dmgUrl = `https://github.com/open-artifacts-ai/open-artifacts/releases/download/v0.648.0-desktop/${dmgName}`;
      const shaUrl = `${dmgUrl}.sha256`;

      writeFileSync(
        join(fixturesDir, "p1.json"),
        JSON.stringify(makeServerReleases(700, 100)),
      );
      writeFileSync(
        join(fixturesDir, "p2.json"),
        JSON.stringify([
          {
            tag_name: "v0.648.0-desktop",
            draft: false,
            assets: [
              { name: dmgName, browser_download_url: dmgUrl },
              { name: `${dmgName}.sha256`, browser_download_url: shaUrl },
            ],
          },
        ]),
      );
      writeFileSync(join(fixturesDir, "dmg.bin"), dmgBody);
      writeFileSync(join(fixturesDir, "dmg.sha256"), `${dmgSha}  ${dmgName}\n`);

      writeFileSync(
        join(stubBin, "curl"),
        `#!/usr/bin/env bash
set -euo pipefail
hdr=""
out=""
url=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    -D) hdr="$2"; shift 2 ;;
    -o) out="$2"; shift 2 ;;
    -H|-w|--proto|--max-redirs|--connect-timeout|--max-time) shift 2 ;;
    https://*) url="$1"; shift ;;
    *) shift ;;
  esac
done
printf '%s\\n' "$url" >> "${urlsLog}"
case "$url" in
  "https://downloads.open-artifacts.com/desktop/desktop-release.json")
    printf 'HTTP/2 404\\r\\n\\r\\n' > "$hdr"; : > "$out"; printf '404' ;;
  "https://api.github.com/repos/open-artifacts-ai/open-artifacts/releases?per_page=100")
    printf 'HTTP/2 200\\r\\n\\r\\n' > "$hdr"; cp "${fixturesDir}/p1.json" "$out"; printf '200' ;;
  "https://api.github.com/repos/open-artifacts-ai/open-artifacts/releases?per_page=100&page=2")
    printf 'HTTP/2 200\\r\\n\\r\\n' > "$hdr"; cp "${fixturesDir}/p2.json" "$out"; printf '200' ;;
  "${shaUrl}")
    printf 'HTTP/2 200\\r\\n\\r\\n' > "$hdr"; cp "${fixturesDir}/dmg.sha256" "$out"; printf '200' ;;
  "${dmgUrl}")
    printf 'HTTP/2 200\\r\\n\\r\\n' > "$hdr"; cp "${fixturesDir}/dmg.bin" "$out"; printf '200' ;;
  *)
    printf 'HTTP/2 404\\r\\n\\r\\n' > "$hdr"; : > "$out"; printf '404' ;;
esac
`,
      );
      chmodSync(join(stubBin, "curl"), 0o755);

      const res = runBash(TART_SCRIPT, ["run", "--fetch-latest"], {
        ...process.env,
        PATH: `${stubBin}:${process.env.PATH ?? ""}`,
        TMPDIR: runTmp,
      });
      expect(res.status, `${res.stdout}\n${res.stderr}`).toBe(0);
      const urls = readFileSync(urlsLog, "utf8").trim().split("\n");
      expect(urls).toContain(
        "https://api.github.com/repos/open-artifacts-ai/open-artifacts/releases?per_page=100&page=2",
      );
      expect(readdirSync(runTmp)).toEqual([]);
    });

    it("fails cleanly after max 5 pages when no desktop release exists and stops early when Link header lacks rel=next", () => {
      // 1. Exhausts max 5 pages and never fetches page 6.
      const work1 = makeTmp("oa-qa-6103-maxpages-");
      const stubBin1 = join(work1, "bin");
      const runTmp1 = join(work1, "tmp");
      const urlsLog1 = join(work1, "urls.log");
      const serverPageJson = join(work1, "server-only.json");
      mkdirSync(runTmp1);
      writeMacTartStubs(stubBin1);
      writeFileSync(
        serverPageJson,
        JSON.stringify(makeServerReleases(700, 100)),
      );

      writeFileSync(
        join(stubBin1, "curl"),
        `#!/usr/bin/env bash
set -euo pipefail
hdr=""
out=""
url=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    -D) hdr="$2"; shift 2 ;;
    -o) out="$2"; shift 2 ;;
    -H|-w|--proto|--max-redirs|--connect-timeout|--max-time) shift 2 ;;
    https://*) url="$1"; shift ;;
    *) shift ;;
  esac
done
printf '%s\\n' "$url" >> "${urlsLog1}"
if [[ "$url" == *desktop-release.json ]]; then
  printf 'HTTP/2 404\\r\\n\\r\\n' > "$hdr"; : > "$out"; printf '404'
  exit 0
fi
page=1
if [[ "$url" =~ page=([0-9]+) ]]; then
  page="\${BASH_REMATCH[1]}"
fi
next_page=$((page + 1))
printf 'HTTP/2 200\\r\\nLink: <https://api.github.com/repositories/1424382782/releases?per_page=100&page=%d>; rel="next"\\r\\n\\r\\n' "$next_page" > "$hdr"
cp "${serverPageJson}" "$out"
printf '200'
`,
      );
      chmodSync(join(stubBin1, "curl"), 0o755);

      const maxRes = runBash(TART_SCRIPT, ["run", "--fetch-latest"], {
        ...process.env,
        PATH: `${stubBin1}:${process.env.PATH ?? ""}`,
        TMPDIR: runTmp1,
      });
      expect(maxRes.status).not.toBe(0);
      expect(maxRes.stderr).toContain(
        "after checking R2 and 5 GitHub Releases page(s) (max 5)",
      );
      const urls1 = readFileSync(urlsLog1, "utf8").trim().split("\n");
      // 1 R2 request + exactly 5 GitHub Releases pages.
      expect(urls1).toHaveLength(6);
      expect(urls1.some((u) => u.includes("page=6"))).toBe(false);
      expect(readdirSync(runTmp1)).toEqual([]);

      // 2. Stops after page 2 when page 2 Link header only has rel="prev" (no rel="next").
      const work2 = makeTmp("oa-qa-6103-lastpage-");
      const stubBin2 = join(work2, "bin");
      const runTmp2 = join(work2, "tmp");
      const urlsLog2 = join(work2, "urls.log");
      mkdirSync(runTmp2);
      writeMacTartStubs(stubBin2);

      writeFileSync(
        join(stubBin2, "curl"),
        `#!/usr/bin/env bash
set -euo pipefail
hdr=""
out=""
url=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    -D) hdr="$2"; shift 2 ;;
    -o) out="$2"; shift 2 ;;
    -H|-w|--proto|--max-redirs|--connect-timeout|--max-time) shift 2 ;;
    https://*) url="$1"; shift ;;
    *) shift ;;
  esac
done
printf '%s\\n' "$url" >> "${urlsLog2}"
case "$url" in
  *desktop-release.json)
    printf 'HTTP/2 404\\r\\n\\r\\n' > "$hdr"; : > "$out"; printf '404' ;;
  *page=2*)
    printf 'HTTP/2 200\\r\\nLink: <https://api.github.com/repositories/1424382782/releases?per_page=100&page=1>; rel="prev"\\r\\n\\r\\n' > "$hdr"
    cp "${serverPageJson}" "$out"; printf '200' ;;
  *)
    printf 'HTTP/2 200\\r\\nLink: <https://api.github.com/repositories/1424382782/releases?per_page=100&page=2>; rel="next"\\r\\n\\r\\n' > "$hdr"
    cp "${serverPageJson}" "$out"; printf '200' ;;
esac
`,
      );
      chmodSync(join(stubBin2, "curl"), 0o755);

      const lastRes = runBash(TART_SCRIPT, ["run", "--fetch-latest"], {
        ...process.env,
        PATH: `${stubBin2}:${process.env.PATH ?? ""}`,
        TMPDIR: runTmp2,
      });
      expect(lastRes.status).not.toBe(0);
      expect(lastRes.stderr).toContain(
        "after checking R2 and 2 GitHub Releases page(s) (max 5)",
      );
      const urls2 = readFileSync(urlsLog2, "utf8").trim().split("\n");
      expect(urls2).toHaveLength(3);
      expect(readdirSync(runTmp2)).toEqual([]);
    });

    it("preserves R2 primary lookup without touching GitHub API, rejects untrusted Link pagination URLs, and rejects non-array GitHub JSON", () => {
      // 1. R2 primary succeeds -> GitHub API never called.
      const workR2 = makeTmp("oa-qa-6103-r2-primary-");
      const stubBinR2 = join(workR2, "bin");
      const runTmpR2 = join(workR2, "tmp");
      const urlsLogR2 = join(workR2, "urls.log");
      mkdirSync(runTmpR2);
      writeMacTartStubs(stubBinR2);

      const dmgBody = "R2_PRIMARY_DMG_BYTES\n";
      const dmgSha = sha256Hex(dmgBody);
      const dmgName = "Open-Artifacts-0.690.0-mac-arm64.dmg";
      const dmgUrl = `https://downloads.open-artifacts.com/desktop/${dmgName}`;
      const r2Meta = JSON.stringify({
        installers: {
          "mac-arm64": {
            url: dmgUrl,
            filename: dmgName,
            sha256: dmgSha,
          },
        },
      });
      writeFileSync(join(workR2, "meta.json"), r2Meta);
      writeFileSync(join(workR2, "dmg.bin"), dmgBody);
      writeFileSync(join(workR2, "dmg.sha256"), `${dmgSha}  ${dmgName}\n`);

      writeFileSync(
        join(stubBinR2, "curl"),
        `#!/usr/bin/env bash
set -euo pipefail
hdr=""
out=""
url=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    -D) hdr="$2"; shift 2 ;;
    -o) out="$2"; shift 2 ;;
    -H|-w|--proto|--max-redirs|--connect-timeout|--max-time) shift 2 ;;
    https://*) url="$1"; shift ;;
    *) shift ;;
  esac
done
printf '%s\\n' "$url" >> "${urlsLogR2}"
case "$url" in
  "https://downloads.open-artifacts.com/desktop/desktop-release.json")
    printf 'HTTP/2 200\\r\\n\\r\\n' > "$hdr"; cp "${workR2}/meta.json" "$out"; printf '200' ;;
  "${dmgUrl}.sha256")
    printf 'HTTP/2 200\\r\\n\\r\\n' > "$hdr"; cp "${workR2}/dmg.sha256" "$out"; printf '200' ;;
  "${dmgUrl}")
    printf 'HTTP/2 200\\r\\n\\r\\n' > "$hdr"; cp "${workR2}/dmg.bin" "$out"; printf '200' ;;
  *)
    printf 'HTTP/2 500\\r\\n\\r\\n' > "$hdr"; : > "$out"; printf '500' ;;
esac
`,
      );
      chmodSync(join(stubBinR2, "curl"), 0o755);

      const r2Res = runBash(TART_SCRIPT, ["run", "--fetch-latest"], {
        ...process.env,
        PATH: `${stubBinR2}:${process.env.PATH ?? ""}`,
        TMPDIR: runTmpR2,
      });
      expect(r2Res.status, `${r2Res.stdout}\n${r2Res.stderr}`).toBe(0);
      const r2Urls = readFileSync(urlsLogR2, "utf8").trim().split("\n");
      expect(r2Urls.some((u) => u.includes("api.github.com"))).toBe(false);
      expect(readdirSync(runTmpR2)).toEqual([]);

      // 2. Untrusted Link rel="next" URL fails closed.
      for (const evilNext of [
        "https://evil.example/releases?page=2",
        "https://api.github.com/repos/attacker/other/releases?page=2",
      ]) {
        const workEvil = makeTmp("oa-qa-6103-evil-link-");
        const stubBinEvil = join(workEvil, "bin");
        const runTmpEvil = join(workEvil, "tmp");
        mkdirSync(runTmpEvil);
        writeMacTartStubs(stubBinEvil);
        writeFileSync(
          join(stubBinEvil, "curl"),
          `#!/usr/bin/env bash
set -euo pipefail
hdr=""
out=""
url=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    -D) hdr="$2"; shift 2 ;;
    -o) out="$2"; shift 2 ;;
    -H|-w|--proto|--max-redirs|--connect-timeout|--max-time) shift 2 ;;
    https://*) url="$1"; shift ;;
    *) shift ;;
  esac
done
if [[ "$url" == *desktop-release.json ]]; then
  printf 'HTTP/2 404\\r\\n\\r\\n' > "$hdr"; : > "$out"; printf '404'
else
  printf 'HTTP/2 200\\r\\nLink: <%s>; rel="next"\\r\\n\\r\\n' "${evilNext}" > "$hdr"
  printf '[]' > "$out"
  printf '200'
fi
`,
        );
        chmodSync(join(stubBinEvil, "curl"), 0o755);

        const evilRes = runBash(TART_SCRIPT, ["run", "--fetch-latest"], {
          ...process.env,
          PATH: `${stubBinEvil}:${process.env.PATH ?? ""}`,
          TMPDIR: runTmpEvil,
        });
        expect(evilRes.status).not.toBe(0);
        expect(evilRes.stderr).toMatch(
          /Refusing untrusted (release host|GitHub Releases pagination URL)/,
        );
        expect(readdirSync(runTmpEvil)).toEqual([]);
      }

      // 3. Non-array GitHub JSON fails closed.
      const workBadJson = makeTmp("oa-qa-6103-bad-json-");
      const stubBinBad = join(workBadJson, "bin");
      const runTmpBad = join(workBadJson, "tmp");
      mkdirSync(runTmpBad);
      writeMacTartStubs(stubBinBad);
      writeFileSync(
        join(stubBinBad, "curl"),
        `#!/usr/bin/env bash
set -euo pipefail
hdr=""
out=""
url=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    -D) hdr="$2"; shift 2 ;;
    -o) out="$2"; shift 2 ;;
    -H|-w|--proto|--max-redirs|--connect-timeout|--max-time) shift 2 ;;
    https://*) url="$1"; shift ;;
    *) shift ;;
  esac
done
if [[ "$url" == *desktop-release.json ]]; then
  printf 'HTTP/2 404\\r\\n\\r\\n' > "$hdr"; : > "$out"; printf '404'
else
  printf 'HTTP/2 200\\r\\n\\r\\n' > "$hdr"
  printf '{"message":"API rate limit exceeded"}' > "$out"
  printf '200'
fi
`,
      );
      chmodSync(join(stubBinBad, "curl"), 0o755);

      const badJsonRes = runBash(TART_SCRIPT, ["run", "--fetch-latest"], {
        ...process.env,
        PATH: `${stubBinBad}:${process.env.PATH ?? ""}`,
        TMPDIR: runTmpBad,
      });
      expect(badJsonRes.status).not.toBe(0);
      expect(badJsonRes.stderr).toContain(
        "Invalid GitHub Releases API JSON response on page 1",
      );
      expect(readdirSync(runTmpBad)).toEqual([]);
    });

    it("parses Link rel=next headers with POSIX-portable awk (including mawk)", () => {
      const work = makeTmp("oa-qa-6103-link-awk-");
      const scriptSrc = readFileSync(TART_SCRIPT, "utf8");
      const cutIdx = scriptSrc.indexOf("\nif [[ $# -eq 0 ]]; then\n");
      expect(cutIdx).toBeGreaterThan(0);
      const funcsFile = join(work, "tart-funcs.sh");
      writeFileSync(funcsFile, scriptSrc.slice(0, cutIdx));

      const hdrFile = join(work, "headers.txt");
      const expectedNext =
        "https://api.github.com/repositories/1424382782/releases?per_page=100&page=2";
      writeFileSync(
        hdrFile,
        `HTTP/2 200\r\ncontent-type: application/json\r\nlink: <https://api.github.com/repositories/1424382782/releases?per_page=100&page=1>; rel="prev", <${expectedNext}>; rel="next", <https://api.github.com/repositories/1424382782/releases?per_page=100&page=9>; rel="last"\r\n\r\n`,
      );

      for (const awkBin of ["awk", "mawk"]) {
        if (awkBin !== "awk" && !hasBinary(awkBin)) continue;
        const binDir = join(work, `bin-${awkBin}`);
        mkdirSync(binDir, { recursive: true });
        if (awkBin === "mawk") {
          const mawkPath = spawnSync("which", ["mawk"], {
            encoding: "utf8",
          }).stdout.trim();
          writeFileSync(
            join(binDir, "awk"),
            `#!/usr/bin/env bash\nexec "${mawkPath}" "$@"\n`,
          );
          chmodSync(join(binDir, "awk"), 0o755);
        }

        const out = spawnSync(
          "bash",
          [
            "-c",
            `set -euo pipefail
source "${funcsFile}"
has_http_link_header "${hdrFile}"
extract_next_link_url "${hdrFile}"`,
          ],
          {
            encoding: "utf8",
            env: {
              ...process.env,
              PATH: `${binDir}:${process.env.PATH ?? ""}`,
            },
          },
        );
        expect(out.status, `${awkBin}: ${out.stderr}`).toBe(0);
        expect(out.stdout.trim()).toBe(expectedNext);
      }
    });
  });

  describe("init-golden CLT diagnostics (verify-golden-clean.sh & provision-golden-apps.sh)", () => {
    // Shipped scripts MUST keep canonical CLT paths fixed (no env-var bypasses);
    // tests substitute fixture paths only in disposable copies of the rendered scripts.
    function writeTestCopyWithCltPaths(
      srcScript: string,
      destScript: string,
      cltDir: string,
      xcodeSelectLink: string,
    ): void {
      const src = readFileSync(srcScript, "utf8");
      const cltNeedle =
        'readonly CLT_DIR="/Library/Developer/CommandLineTools"';
      const linkNeedle =
        'readonly XCODE_SELECT_LINK="/var/db/xcode_select_link"';
      expect(src).toContain(cltNeedle);
      expect(src).toContain(linkNeedle);
      expect(src).not.toContain("OA_QA_CLT_DIR");
      expect(src).not.toContain("OA_QA_XCODE_SELECT_LINK");
      const patched = src
        .replace(cltNeedle, `readonly CLT_DIR="${cltDir}"`)
        .replace(linkNeedle, `readonly XCODE_SELECT_LINK="${xcodeSelectLink}"`);
      writeFileSync(destScript, patched);
      chmodSync(destScript, 0o755);
    }

    it("verify-golden-clean.sh keeps canonical CLT paths mandatory, passes on clean VM, and fails without writing marker on full CLT, empty stub, populated non-git dir, and dangling xcode_select_link", () => {
      const work = makeTmp("oa-qa-6103-verify-clt-");
      const outDir = join(work, "golden-scripts");
      expect(
        runBash(TART_SCRIPT, ["render-scripts", "golden", "--out-dir", outDir])
          .status,
      ).toBe(0);
      const renderedVerifyScript = join(outDir, "verify-golden-clean.sh");
      const fakeHome = join(work, "clean-home");
      mkdirSync(fakeHome);

      const binAbsent = join(work, "bin-xs-absent");
      mkdirSync(binAbsent);
      writeFileSync(
        join(binAbsent, "xcode-select"),
        `#!/usr/bin/env bash\nexit 2\n`,
      );
      chmodSync(join(binAbsent, "xcode-select"), 0o755);

      const binActive = join(work, "bin-xs-active");
      mkdirSync(binActive);
      writeFileSync(
        join(binActive, "xcode-select"),
        `#!/usr/bin/env bash\necho "/Library/Developer/CommandLineTools"\nexit 0\n`,
      );
      chmodSync(join(binActive, "xcode-select"), 0o755);

      function runVerifyCase(
        caseName: string,
        cltDir: string,
        linkPath: string,
        xsBinDir: string,
      ) {
        const caseDir = join(work, `case-${caseName}`);
        mkdirSync(caseDir, { recursive: true });
        const scriptCopy = join(caseDir, "verify-golden-clean.sh");
        writeTestCopyWithCltPaths(
          renderedVerifyScript,
          scriptCopy,
          cltDir,
          linkPath,
        );
        const res = runBash(scriptCopy, [], {
          ...process.env,
          HOME: fakeHome,
          PATH: `${xsBinDir}:${process.env.PATH ?? ""}`,
        });
        return {
          ...res,
          markerFile: join(caseDir, "golden-verified.ok"),
        };
      }

      // 1. Clean VM (no CLT dir, no link, xcode-select -p fails) -> PASS + marker written.
      const cleanRes = runVerifyCase(
        "clean",
        join(work, "clt-absent"),
        join(work, "link-absent"),
        binAbsent,
      );
      expect(cleanRes.status, cleanRes.stderr).toBe(0);
      expect(existsSync(cleanRes.markerFile)).toBe(true);
      expect(readFileSync(cleanRes.markerFile, "utf8")).toMatch(/^PASSED /);

      // 2. Full CLT (like Cirrus macos-sequoia-vanilla) -> FAIL + full-clt diagnostic + strip command, no marker.
      const fullCltDir = join(work, "clt-full");
      mkdirSync(join(fullCltDir, "usr/bin"), { recursive: true });
      writeFileSync(join(fullCltDir, "usr/bin/git"), "#!/bin/sh\n");
      chmodSync(join(fullCltDir, "usr/bin/git"), 0o755);

      const fullRes = runVerifyCase(
        "full-clt",
        fullCltDir,
        join(work, "link-absent"),
        binActive,
      );
      expect(fullRes.status).not.toBe(0);
      expect(existsSync(fullRes.markerFile)).toBe(false);
      expect(fullRes.stderr).toContain("xcode-select -p succeeded");
      expect(fullRes.stderr).toContain("full-clt (clt git binary present)");
      expect(fullRes.stderr).toContain("macos-sequoia-vanilla");
      expect(fullRes.stderr).toContain(
        "sudo rm -rf /Library/Developer/CommandLineTools /var/db/xcode_select_link && sudo xcode-select --reset",
      );

      // 3. Empty stub CLT dir with failing xcode-select -p -> STILL FAILS, no marker.
      const emptyCltDir = join(work, "clt-empty");
      mkdirSync(emptyCltDir);
      const emptyRes = runVerifyCase(
        "empty-stub",
        emptyCltDir,
        join(work, "link-absent"),
        binAbsent,
      );
      expect(emptyRes.status).not.toBe(0);
      expect(existsSync(emptyRes.markerFile)).toBe(false);
      expect(emptyRes.stderr).toContain(
        "empty-stub (0 entries, no clt git binary)",
      );

      // 4. Populated directory without git -> STILL FAILS and reports entry count, no marker.
      const populatedCltDir = join(work, "clt-populated");
      mkdirSync(join(populatedCltDir, "SDKs"), { recursive: true });
      const popRes = runVerifyCase(
        "populated",
        populatedCltDir,
        join(work, "link-absent"),
        binAbsent,
      );
      expect(popRes.status).not.toBe(0);
      expect(existsSync(popRes.markerFile)).toBe(false);
      expect(popRes.stderr).toContain(
        "populated (1 entries, no clt git binary)",
      );

      // 5. Dangling xcode_select_link symlink with failing xcode-select -p -> STILL FAILS, no marker.
      const danglingLinkPath = join(work, "dangling_xcode_select_link");
      symlinkSync(join(work, "nonexistent-dev-dir"), danglingLinkPath);
      const linkRes = runVerifyCase(
        "dangling-link",
        join(work, "clt-absent"),
        danglingLinkPath,
        binAbsent,
      );
      expect(linkRes.status).not.toBe(0);
      expect(existsSync(linkRes.markerFile)).toBe(false);
      expect(linkRes.stderr).toContain(`${danglingLinkPath} exists`);

      // 6. Both empty CLT dir AND dangling selector link with failing xcode-select -p -> FAILS both, no marker.
      const bothRes = runVerifyCase(
        "empty-and-dangling",
        emptyCltDir,
        danglingLinkPath,
        binAbsent,
      );
      expect(bothRes.status).not.toBe(0);
      expect(existsSync(bothRes.markerFile)).toBe(false);
      expect(bothRes.stderr).toContain(
        "empty-stub (0 entries, no clt git binary)",
      );
      expect(bothRes.stderr).toContain(`${danglingLinkPath} exists`);
    });

    it("provision-golden-apps.sh logs baseline + per-step CLT status, distinguishes base-image CLT from step-introduced CLT, and captures CLT changes on failed --strict installs", () => {
      const work = makeTmp("oa-qa-6103-provision-clt-");

      // Render non-strict and strict scripts for 3 apps (antigravity, claude-code, codex).
      const outNormal = join(work, "scripts-normal");
      const outStrict = join(work, "scripts-strict");
      expect(
        runBash(TART_SCRIPT, [
          "render-scripts",
          "golden",
          "--apps",
          "antigravity,claude-code,codex",
          "--out-dir",
          outNormal,
        ]).status,
      ).toBe(0);
      expect(
        runBash(TART_SCRIPT, [
          "render-scripts",
          "golden",
          "--apps",
          "antigravity,claude-code,codex",
          "--strict",
          "--out-dir",
          outStrict,
        ]).status,
      ).toBe(0);

      const renderedNormal = join(outNormal, "provision-golden-apps.sh");
      const renderedStrict = join(outStrict, "provision-golden-apps.sh");
      expect(existsSync(renderedStrict)).toBe(true);

      function setupMockHome(
        name: string,
        opts?: {
          triggerCltOnPkg?: string;
          createEmptyStubOnly?: boolean;
          npmExitCode?: number;
        },
      ) {
        const fakeHome = join(work, `home-${name}`);
        const nodeBinDir = join(fakeHome, ".local/node/bin");
        const stubBin = join(work, `bin-${name}`);
        const npmLog = join(work, `npm-${name}.log`);
        const cltDir = join(work, `clt-${name}`);
        const linkPath = join(work, `link-${name}`);
        mkdirSync(nodeBinDir, { recursive: true });
        mkdirSync(stubBin, { recursive: true });

        const triggerPkg = opts?.triggerCltOnPkg ?? "";
        const emptyOnly = opts?.createEmptyStubOnly ? "1" : "0";
        const exitCode = opts?.npmExitCode ?? 0;

        // Pre-seed standalone node/npm so install_npm_cli runs our stub npm without network access.
        writeFileSync(
          join(nodeBinDir, "node"),
          `#!/usr/bin/env bash\nexit 0\n`,
        );
        writeFileSync(
          join(nodeBinDir, "npm"),
          `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "${npmLog}"
if [[ -n "${triggerPkg}" && "$*" == *"${triggerPkg}"* ]]; then
  if [[ "${emptyOnly}" == "1" ]]; then
    mkdir -p "${cltDir}"
  else
    mkdir -p "${cltDir}/usr/bin"
    printf '#!/bin/sh\\n' > "${cltDir}/usr/bin/git"
    chmod +x "${cltDir}/usr/bin/git"
  fi
fi
exit ${exitCode}
`,
        );
        chmodSync(join(nodeBinDir, "node"), 0o755);
        chmodSync(join(nodeBinDir, "npm"), 0o755);

        // Stub curl to fail quickly for antigravity (non-strict records manual fallback, continues cleanly).
        writeFileSync(join(stubBin, "curl"), `#!/usr/bin/env bash\nexit 22\n`);
        // Stub xcode-select: succeeds iff cltDir/usr/bin/git exists!
        writeFileSync(
          join(stubBin, "xcode-select"),
          `#!/usr/bin/env bash
if [[ -x "${cltDir}/usr/bin/git" ]]; then
  echo "${cltDir}"
  exit 0
fi
exit 2
`,
        );
        chmodSync(join(stubBin, "curl"), 0o755);
        chmodSync(join(stubBin, "xcode-select"), 0o755);

        return { fakeHome, stubBin, npmLog, cltDir, linkPath };
      }

      function runProvisionCase(
        srcScript: string,
        name: string,
        mock: ReturnType<typeof setupMockHome>,
      ) {
        const scriptCopy = join(work, `provision-${name}.sh`);
        writeTestCopyWithCltPaths(
          srcScript,
          scriptCopy,
          mock.cltDir,
          mock.linkPath,
        );
        return runBash(scriptCopy, [], {
          ...process.env,
          HOME: mock.fakeHome,
          PATH: `${mock.stubBin}:${process.env.PATH ?? ""}`,
        });
      }

      // Case 1: Clean baseline and no step introduces CLT -> logs per-step ABSENT and PASSES.
      const c1 = setupMockHome("clean");
      const r1 = runProvisionCase(renderedNormal, "clean", c1);
      expect(r1.status, `${r1.stdout}\n${r1.stderr}`).toBe(0);
      expect(r1.stdout).toContain("CLT check [baseline]: ABSENT");
      expect(r1.stdout).toContain("CLT check [after antigravity]: ABSENT");
      expect(r1.stdout).toContain("CLT check [after claude-code]: ABSENT");
      expect(r1.stdout).toContain("CLT check [after codex]: ABSENT");
      expect(r1.stdout).toContain("CLT check: PASSED");

      // Case 2: Base VM ALREADY has full CLT before provisioning (Cirrus macos-sequoia-vanilla) ->
      // logs baseline PRESENT + Cirrus note, logs per-step unchanged, and fails blaming base VM (NOT an app step).
      const c2 = setupMockHome("base-clt");
      mkdirSync(join(c2.cltDir, "usr/bin"), { recursive: true });
      writeFileSync(join(c2.cltDir, "usr/bin/git"), "#!/bin/sh\n");
      chmodSync(join(c2.cltDir, "usr/bin/git"), 0o755);
      const r2 = runProvisionCase(renderedNormal, "base-clt", c2);
      expect(r2.status).not.toBe(0);
      expect(r2.stdout).toContain("CLT check [baseline]: PRESENT(");
      expect(r2.stdout).toContain("CLT check [after claude-code]: unchanged");
      expect(r2.stderr).toContain(
        "Xcode Command Line Tools were already present in the base VM before provisioning",
      );
      expect(r2.stderr).not.toContain("introduced during golden provisioning");
      expect(r2.stderr).toContain(
        "sudo rm -rf /Library/Developer/CommandLineTools /var/db/xcode_select_link && sudo xcode-select --reset",
      );

      // Case 3: Clean baseline, then claude-code introduces CLT -> pinpoints 'claude-code' as offending step!
      const c3 = setupMockHome("step-introduces", {
        triggerCltOnPkg: "@anthropic-ai/claude-code",
      });
      const r3 = runProvisionCase(renderedNormal, "step-introduces", c3);
      expect(r3.status).not.toBe(0);
      expect(r3.stdout).toContain("CLT check [baseline]: ABSENT");
      expect(r3.stdout).toContain("CLT check [after antigravity]: ABSENT");
      expect(r3.stderr).toContain(
        "ERROR: Step 'claude-code' introduced Xcode Command Line Tools!",
      );
      expect(r3.stdout).toContain("CLT state changes (1):");
      expect(r3.stdout).toContain("claude-code: ABSENT -> PRESENT(");
      expect(r3.stderr).toContain(
        "Xcode Command Line Tools were introduced during golden provisioning by step 'claude-code'",
      );

      // Case 4: Strict mode with only npm steps (claude-code,codex) aborts immediately on offending step
      // without running subsequent app (codex).
      const outStrictNpm = join(work, "scripts-strict-npm");
      expect(
        runBash(TART_SCRIPT, [
          "render-scripts",
          "golden",
          "--apps",
          "claude-code,codex",
          "--strict",
          "--out-dir",
          outStrictNpm,
        ]).status,
      ).toBe(0);
      const c4 = setupMockHome("strict-introduces", {
        triggerCltOnPkg: "@anthropic-ai/claude-code",
      });
      const r4 = runProvisionCase(
        join(outStrictNpm, "provision-golden-apps.sh"),
        "strict-introduces",
        c4,
      );
      expect(r4.status).not.toBe(0);
      expect(r4.stderr).toContain(
        "ERROR: Step 'claude-code' introduced Xcode Command Line Tools!",
      );
      const npmCalls4 = readFileSync(c4.npmLog, "utf8");
      expect(npmCalls4).toContain("@anthropic-ai/claude-code");
      expect(npmCalls4).not.toContain("@openai/codex");

      // Case 5: Strict mode failed install (--strict --apps codex where mock npm creates a CLT stub
      // and exits 1) MUST attribute 'codex' in the CLT log BEFORE exiting non-zero!
      const outStrictCodex = join(work, "scripts-strict-codex");
      expect(
        runBash(TART_SCRIPT, [
          "render-scripts",
          "golden",
          "--apps",
          "codex",
          "--strict",
          "--out-dir",
          outStrictCodex,
        ]).status,
      ).toBe(0);
      const c5 = setupMockHome("strict-codex-fail-clt", {
        triggerCltOnPkg: "@openai/codex",
        createEmptyStubOnly: true,
        npmExitCode: 1,
      });
      const r5 = runProvisionCase(
        join(outStrictCodex, "provision-golden-apps.sh"),
        "strict-codex-fail-clt",
        c5,
      );
      expect(r5.status).not.toBe(0);
      expect(r5.stdout).toContain("CLT check [baseline]: ABSENT");
      expect(r5.stderr).toContain("[MANUAL FALLBACK] codex:");
      expect(r5.stderr).toContain(
        "ERROR: Step 'codex' introduced Xcode Command Line Tools!",
      );
      expect(r5.stderr).toContain("empty-stub(0)");
    });
  });
});
