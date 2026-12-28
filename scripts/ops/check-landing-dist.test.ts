import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  downloadLinksInDist,
  probeMain,
  probeSignup,
  signupUrlInDist,
} from "./check-landing-dist";

const root = join(dirname(fileURLToPath(import.meta.url)), "../..");
const script = join(root, "scripts/ops/check-landing-dist.ts");
let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "landing-dist-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const put = (rel: string, body: string | Buffer) => {
  mkdirSync(dirname(join(dir, rel)), { recursive: true });
  writeFileSync(join(dir, rel), body);
};
const run = (d = dir, extra: string[] = []) => {
  const r = spawnSync("node", [script, d, ...extra], {
    encoding: "utf8",
    env: { ...process.env, HOSTED_SIGNUP_URL: "" },
  });
  return { code: r.status, out: r.stdout, err: r.stderr };
};
const SIGNUP = '<a class="btn p" href="https://app.example.com/sign-up">';
const LOGIN =
  '<a class="login" href="https://app.example.com/sign-up">Log in</a>';

// A stubbed fetch that records how it was called. With redirect "follow" the
// real fetch hands back the final response, so the stub does too.
const stub = (status: number) => {
  const calls: { url: string; redirect?: string }[] = [];
  const fn = (async (url: string, init?: RequestInit) => {
    calls.push({ url, redirect: init?.redirect });
    return { status };
  }) as unknown as typeof fetch;
  return Object.assign(fn, { calls });
};

describe("probeSignup (release mode)", () => {
  const URL_ = "https://signup.example.com/";
  const detail = async (...a: Parameters<typeof probeSignup>) => {
    const r = await probeSignup(...a);
    return r.live ? null : r.detail;
  };
  it("is live on a final 2xx, and asks fetch to follow redirects", async () => {
    for (const status of [200, 204]) {
      const f = stub(status);
      expect(await probeSignup(URL_, f)).toEqual({ live: true });
      expect(f.calls).toEqual([{ url: URL_, redirect: "follow" }]);
    }
  });
  it("is not live on anything but a final 2xx, and says 'answers <status>'", async () => {
    expect(await detail(URL_, stub(404))).toBe(
      `sign-up URL ${URL_} answers 404`,
    );
    expect(await detail(URL_, stub(503))).toBe(
      `sign-up URL ${URL_} answers 503`,
    );
    // a redirect that was not followed to a 2xx is not good enough
    expect(await detail(URL_, stub(302))).toBe(
      `sign-up URL ${URL_} answers 302`,
    );
  });
  it("is not live when there is no URL or the request throws", async () => {
    expect(await detail(undefined, stub(200))).toContain(
      "no sign-up URL was found in the built home page",
    );
    expect(await detail("  ", stub(200))).toContain("no sign-up URL");
    const boom = (async () => {
      throw new Error("ENOTFOUND");
    }) as unknown as typeof fetch;
    expect(await detail(URL_, boom)).toContain("ENOTFOUND");
  });
  describe("probe mode fails the job when sign-ups are closed", () => {
    const page = `<html><head><meta charset="utf-8"></head>${LOGIN}${SIGNUP}Sign up</a>`;
    const probeWith = async (f: typeof fetch) => {
      put("index.html", page);
      const logs: string[] = [];
      const spy = vi.spyOn(console, "log").mockImplementation((m) => {
        logs.push(String(m));
      });
      try {
        return { code: await probeMain(dir, f), logs };
      } finally {
        spy.mockRestore();
      }
    };
    it("live: exit 0, no error", async () => {
      const r = await probeWith(stub(200));
      expect(r.code).toBe(0);
      expect(r.logs.some((l) => l.startsWith("::error"))).toBe(false);
    });
    it("closed: exit 1 with an annotation naming the URL and the status", async () => {
      const r = await probeWith(stub(404));
      expect(r.code).toBe(1);
      expect(r.logs).toContain(
        "::error::Landing not deployed: sign-up URL https://app.example.com/sign-up answers 404",
      );
    });
    it("unreachable: exit 1", async () => {
      const boom = (async () => {
        throw new Error("ENOTFOUND");
      }) as unknown as typeof fetch;
      const r = await probeWith(boom);
      expect(r.code).toBe(1);
      expect(r.logs.join("\n")).toContain("ENOTFOUND");
    });
  });
  it("probes the URL the built page links to, not the environment", () => {
    put(
      "index.html",
      `<html><head><meta charset="utf-8"></head>${LOGIN}${SIGNUP}Sign up</a>`,
    );
    expect(signupUrlInDist(dir)).toBe("https://app.example.com/sign-up");
    // a dead (#pricing) link is not a sign-up URL
    put(
      "index.html",
      '<a href="#pricing">Sign up</a><a href="https://app.example.com/b">Sign up</a>',
    );
    expect(signupUrlInDist(dir)).toBe("https://app.example.com/b");
    put("index.html", '<a href="#pricing">Sign up</a>');
    expect(signupUrlInDist(dir)).toBeUndefined();
    expect(signupUrlInDist(join(dir, "nope"))).toBeUndefined();
  });
  it("the CLI only probes with --probe-signup, and then fails red with an annotation", () => {
    // no sign-up URL in the page, whatever the environment says
    put("index.html", '<html><head><meta charset="utf-8"></head><p>x</p>');
    const r = run(dir, ["--probe-signup"]);
    expect(r.code).toBe(1);
    expect(r.out).toContain(
      "::error::Landing not deployed: no sign-up URL was found in the built home page",
    );
    // without the flag it is the dist check alone (no probe output)
    const plain = run();
    expect(plain.code).toBe(1);
    expect(plain.out).not.toContain("Landing not deployed");
  });
  it("probe mode still exits 2 when the dist is missing", () => {
    expect(run(join(dir, "nope"), ["--probe-signup"]).code).toBe(2);
  });
});

describe("check-landing-dist", () => {
  it("fails on TODO in html", () => {
    put("index.html", "<p>ok</p>\n<p>TODO fix</p>");
    const r = run();
    expect(r.code).toBe(1);
    expect(r.out).toContain(
      `::error file=${join(dir, "index.html")}::landing not release-ready: found "TODO" in ${join(dir, "index.html")}:2`,
    );
    expect(r.out).toContain("::error::Landing deploy skipped:");
  });
  it("fails on TODO in llms.txt", () => {
    put("llms.txt", "# setup\nTODO: instructions");
    const r = run();
    expect(r.code).toBe(1);
    expect(r.out).toContain("llms.txt:2");
  });
  it("fails on {{ placeholder", () => {
    put("a/b.json", '{"x":"{{ name }}"}');
    const r = run();
    expect(r.code).toBe(1);
    expect(r.out).toContain('found "{{"');
  });
  it("fails on OA-UNRELEASED marker and names it", () => {
    put("docs/setup.html", "<p>OA-UNRELEASED</p>");
    const r = run();
    expect(r.code).toBe(1);
    expect(r.out).toContain('found "OA-UNRELEASED"');
    expect(r.out).toContain("OA-UNRELEASED");
    expect(r.out).toMatch(/::error::Landing deploy skipped:.*OA-UNRELEASED/);
  });
  it("passes on a clean dir", () => {
    put(
      "index.html",
      `<html><head><meta charset="utf-8"></head><p>hi</p>${LOGIN}${SIGNUP}Sign up</a>`,
    );
    put("llms.txt", "setup");
    const r = run();
    expect(r.code).toBe(0);
    expect(r.out).toContain("ok: landing dist clean");
  });
  const page = (links: string) =>
    `<html><head><meta charset="utf-8"></head><body>\n${links}\n</body></html>`;
  it("fails when a Sign up link goes to #pricing", () => {
    put(
      "index.html",
      page(
        '<a class="btn p" href="https://app.example.com/sign-up">Sign up</a>\n<a class="btn p" href="#pricing">Sign up</a>',
      ),
    );
    const r = run();
    expect(r.code).toBe(1);
    expect(r.out).toContain("Sign up link without a sign-up URL");
    expect(r.out).toContain("HOSTED_SIGNUP_URL");
    expect(r.out).toContain(`${join(dir, "index.html")}:3`);
    expect(r.out).not.toContain(`${join(dir, "index.html")}:2`);
  });
  it("fails when the home page has no Sign up link at all", () => {
    put("index.html", page('<a href="#self-host">Self-host it</a>'));
    const r = run();
    expect(r.code).toBe(1);
    expect(r.out).toContain('no "Sign up" link on the home page');
  });
  it("finds the label inside inner tags, and checks that link too", () => {
    put(
      "index.html",
      page('<a class="btn" href="#pricing"><span>Sign\n up</span></a>'),
    );
    const r = run();
    expect(r.code).toBe(1);
    expect(r.out).toContain("Sign up link without a sign-up URL");
    expect(r.out).not.toContain('no "Sign up" link');
    put("index.html", page(`${LOGIN}${SIGNUP}<span>Sign up</span></a>`));
    expect(run().code).toBe(0);
  });
  it("a Log in link must point at the same sign-up URL as the buttons", () => {
    const buttons = `${SIGNUP}Sign up</a>`;
    put("index.html", page(`<a href="#pricing">Log in</a>${buttons}`));
    let r = run();
    expect(r.code).toBe(1);
    expect(r.out).toContain(
      "Log in link that does not point at the sign-up URL",
    );
    put(
      "index.html",
      page(`<a href="https://elsewhere.example.com/">Log in</a>${buttons}`),
    );
    r = run();
    expect(r.code).toBe(1);
    expect(r.out).toContain(
      "Log in link that does not point at the sign-up URL",
    );
    put("index.html", page(`<a>Log in</a>${buttons}`));
    expect(run().code).toBe(1);
    put("index.html", page(`${LOGIN}${buttons}`));
    expect(run().code).toBe(0);
  });
  it("fails when the buttons have a sign-up URL but the header has no Log in", () => {
    put("index.html", page(`${SIGNUP}Sign up</a>`));
    const r = run();
    expect(r.code).toBe(1);
    expect(r.out).toContain('no "Log in" link in the home page header');
  });
  it("fails when a Sign up link has no href", () => {
    put("index.html", page("<a>Sign up</a>"));
    const r = run();
    expect(r.code).toBe(1);
    expect(r.out).toContain("Sign up link without a sign-up URL");
  });
  it("passes when every Sign up link goes to the sign-up URL", () => {
    put(
      "index.html",
      page(
        `${LOGIN}<a class="btn" href="https://app.example.com/sign-up">Sign up</a>\n<a href="#pricing">Pricing</a>`,
      ),
    );
    expect(run().code).toBe(0);
  });
  it("fails on a page without a leading utf-8 charset meta", () => {
    put("ok.html", '<head>\n  <meta charset="UTF-8" />\n<title>x</title>');
    put("none.html", "<head><title>x</title></head>");
    put("late.html", '<head><title>x</title><meta charset="utf-8"></head>');
    const r = run();
    expect(r.code).toBe(1);
    expect(r.out).toContain(`missing charset`);
    expect(r.out).toContain(`${join(dir, "none.html")}:1`);
    expect(r.out).toContain(`${join(dir, "late.html")}:1`);
    expect(r.out).not.toContain("ok.html");
  });
  it("exits 2 when dist is missing", () => {
    expect(run(join(dir, "nope")).code).toBe(2);
  });
  it("ignores binary files", () => {
    put("img.png", Buffer.from("TODO {{ \0\x01"));
    put("font.woff2", Buffer.from("TODO"));
    expect(run().code).toBe(0);
  });
  it("caps output lines", () => {
    put("x.txt", Array.from({ length: 100 }, () => "TODO").join("\n"));
    const lines = run()
      .out.split("\n")
      .filter((l) => l.startsWith("::error"));
    expect(lines.length).toBeLessThanOrEqual(22);
  });
});

describe("v10 landing dist checks", () => {
  const url = "https://app.example.com/sign-up";
  const page = (closer: string) =>
    `<html data-landing="v10"><head><meta charset="utf-8"></head><body>
      <a href="#get">Get started</a><a href="${url}">Get started</a>
      <a href="${url}">Open in your browser</a>${closer}</body></html>`;
  const pricingPage = `<html data-landing="v10"><head><meta charset="utf-8"></head><body>
    <a href="${url}">Get started</a>
    <a href="${url}">Sign up</a>
    <a href="${url}">Sign up</a>
    <a href="${url}">Open in your browser</a>
  </body></html>`;
  const downloadLive = `<html><head><meta charset="utf-8"></head><body>
    <a class="dl-button" href="https://downloads.open-artifacts.com/desktop/v1.2.3-desktop/Open-Artifacts-1.2.3-mac-arm64.dmg">Download .dmg (arm64)</a>
    <a class="dl-button" href="https://downloads.open-artifacts.com/desktop/v1.2.3-desktop/Open-Artifacts-1.2.3-mac-x64.dmg">Download .dmg (x64)</a>
  </body></html>`;
  const downloadOffline = `<html><head><meta charset="utf-8"></head><body>
    <button type="button" class="dl-button" disabled>Not available yet</button>
    <a href="https://github.com/open-artifacts-ai/open-artifacts/releases">Check GitHub Releases</a>
  </body></html>`;

  it("checks both v10 browser links, requires pricing and download pages, and probes Get started", () => {
    put("index.html", page(`<a href="${url}">Open in your browser</a>`));
    // Missing pricing/index.html and download/index.html fails on v10
    const missingBoth = run(dir);
    expect(missingBoth.code).toBe(1);
    expect(missingBoth.out).toContain("missing pricing/index.html");
    expect(missingBoth.out).toContain("missing download/index.html");

    put("pricing/index.html", pricingPage);
    const missingDownload = run(dir);
    expect(missingDownload.code).toBe(1);
    expect(missingDownload.out).toContain("missing download/index.html");

    put("download/index.html", downloadLive);
    expect(run(dir).code).toBe(0);
    expect(run(dir, ["--require-downloads"]).code).toBe(0);
    expect(signupUrlInDist(dir)).toBe(url);
    expect(downloadLinksInDist(dir)).toEqual([
      "https://downloads.open-artifacts.com/desktop/v1.2.3-desktop/Open-Artifacts-1.2.3-mac-arm64.dmg",
      "https://downloads.open-artifacts.com/desktop/v1.2.3-desktop/Open-Artifacts-1.2.3-mac-x64.dmg",
    ]);

    for (const bad of [
      "",
      '<a href="/pricing">Open in your browser</a>',
      '<a href="https://elsewhere.example/">Open in your browser</a>',
    ]) {
      put("index.html", page(bad));
      expect(run(dir).code).toBe(1);
    }
  });

  it("fails on broken download button links and enforces live links under --require-downloads", () => {
    put("index.html", page(`<a href="${url}">Open in your browser</a>`));
    put("pricing/index.html", pricingPage);
    put("download/index.html", downloadOffline);

    expect(downloadLinksInDist(dir)).toEqual([]);
    // Offline / pre-release build passes without --require-downloads (with warning)
    const offline = run(dir);
    expect(offline.code).toBe(0);
    expect(offline.out).toContain("::warning::");
    // Strict mode fails when no live download links are present
    const strict = run(dir, ["--require-downloads"]);
    expect(strict.code).toBe(1);
    expect(strict.out).toContain("no live desktop download links");

    // Broken anchor download button or non-R2 / spoofed / entity-encoded download URL always fails, even without --require-downloads
    for (const [label, anchor] of [
      ["hash", '<a class="dl-button" href="#">Download</a>'],
      [
        "github-legacy",
        '<a class="dl-button" href="https://github.com/open-artifacts-ai/open-artifacts/releases/download/v1.2.3-desktop/Open-Artifacts-1.2.3-mac-arm64.dmg">Download</a>',
      ],
      [
        "mutable-tag",
        '<a class="dl-button" href="https://downloads.open-artifacts.com/desktop/desktop-stable/Open-Artifacts-1.2.3-mac-arm64.dmg">Download</a>',
      ],
      [
        "data-href-spoof",
        '<a class="dl-button" data-href="https://downloads.open-artifacts.com/desktop/v0.648.0-desktop/Open-Artifacts-0.648.0-mac-arm64.dmg" href="https://downloads.open-artifacts.com.example.org/desktop/v0.648.0-desktop/Open-Artifacts-0.648.0-mac-arm64.dmg">Download</a>',
      ],
      [
        "entity-quest-query",
        '<a class="dl-button" href="https://downloads.open-artifacts.com/desktop/v0.648.0-desktop/Open-Artifacts-0.648.0-win-x64-setup.exe&quest;x=1">Download</a>',
      ],
      [
        "hex-entity-query",
        '<a class="dl-button" href="https://downloads.open-artifacts.com/desktop/v0.648.0-desktop/Open-Artifacts-0.648.0-win-x64-setup.exe&#x3f;x=1">Download</a>',
      ],
      [
        "single-dot-filename",
        '<a class="dl-button" href="https://downloads.open-artifacts.com/desktop/v0.648.0-desktop/.">Download</a>',
      ],
      [
        "non-installer-filename",
        '<a class="dl-button" href="https://downloads.open-artifacts.com/desktop/v0.648.0-desktop/file.exe">Download</a>',
      ],
      [
        "version-mismatch",
        '<a class="dl-button" href="https://downloads.open-artifacts.com/desktop/v0.648.0-desktop/Open-Artifacts-9.9.9-mac-arm64.dmg">Download</a>',
      ],
      [
        "uppercase-colon-entity",
        '<a class="dl-button" href="https&COLON;//downloads.open-artifacts.com/desktop/v0.648.0-desktop/Open-Artifacts-0.648.0-mac-arm64.dmg">Download</a>',
      ],
      [
        "mixedcase-colon-entity",
        '<a class="dl-button" href="https&CoLoN;//downloads.open-artifacts.com/desktop/v0.648.0-desktop/Open-Artifacts-0.648.0-mac-arm64.dmg">Download</a>',
      ],
    ] as const) {
      put(
        "download/index.html",
        `<html><head><meta charset="utf-8"></head><body>${anchor}</body></html>`,
      );
      expect(downloadLinksInDist(dir), label).toEqual([]);
      const broken = run(dir);
      expect(broken.code, label).toBe(1);
      expect(broken.out, label).toContain(
        "download link without a live https://downloads.open-artifacts.com/desktop/ URL",
      );
      const strictBroken = run(dir, ["--require-downloads"]);
      expect(strictBroken.code, label).toBe(1);
      expect(strictBroken.out, label).toContain(
        "no live desktop download links",
      );
    }

    // Valid case-sensitive HTML5 &colon; decodes cleanly to a live R2 URL, matching literal ':'.
    put(
      "download/index.html",
      '<html><head><meta charset="utf-8"></head><body><a class="dl-button" href="https&colon;//downloads.open-artifacts.com/desktop/v0.648.0-desktop/Open-Artifacts-0.648.0-mac-arm64.dmg">Download</a></body></html>',
    );
    expect(downloadLinksInDist(dir)).toEqual([
      "https://downloads.open-artifacts.com/desktop/v0.648.0-desktop/Open-Artifacts-0.648.0-mac-arm64.dmg",
    ]);
    expect(run(dir).code).toBe(0);
    expect(run(dir, ["--require-downloads"]).code).toBe(0);
  });

  it("fails when pricing/index.html is missing or mismatches Sign up, Get started, or Open in your browser links", () => {
    put("index.html", page(`<a href="${url}">Open in your browser</a>`));
    put("download/index.html", downloadLive);

    const makePricing = (links: string) =>
      `<html data-landing="v10"><head><meta charset="utf-8"></head><body>${links}</body></html>`;
    const other = "https://elsewhere.example.com/sign-up";

    for (const badPricing of [
      // Missing Sign up
      makePricing(
        `<a href="${url}">Get started</a><a href="${url}">Open in your browser</a>`,
      ),
      // Missing Get started
      makePricing(
        `<a href="${url}">Sign up</a><a href="${url}">Open in your browser</a>`,
      ),
      // Missing Open in your browser
      makePricing(
        `<a href="${url}">Get started</a><a href="${url}">Sign up</a>`,
      ),
      // Non-https / dead href on Get started
      makePricing(
        `<a href="/pricing">Get started</a><a href="${url}">Sign up</a><a href="${url}">Open in your browser</a>`,
      ),
      // Non-https / dead href on Open in your browser
      makePricing(
        `<a href="${url}">Get started</a><a href="${url}">Sign up</a><a href="http://app.example.com/sign-up">Open in your browser</a>`,
      ),
      // Mismatched Sign up URL vs index.html hosted signup URL
      makePricing(
        `<a href="${url}">Get started</a><a href="${other}">Sign up</a><a href="${url}">Open in your browser</a>`,
      ),
      // Mismatched Get started URL vs index.html hosted signup URL
      makePricing(
        `<a href="${other}">Get started</a><a href="${url}">Sign up</a><a href="${url}">Open in your browser</a>`,
      ),
      // Mismatched Open in your browser URL vs index.html hosted signup URL
      makePricing(
        `<a href="${url}">Get started</a><a href="${url}">Sign up</a><a href="${other}">Open in your browser</a>`,
      ),
    ]) {
      put("pricing/index.html", badPricing);
      const r = run(dir);
      expect(r.code).toBe(1);
      expect(r.out).toContain(
        "pricing/index.html Sign up, Get started, and Open in your browser links",
      );
    }

    // Valid pricing page passes cleanly
    put("pricing/index.html", pricingPage);
    expect(run(dir).code).toBe(0);
  });
});
