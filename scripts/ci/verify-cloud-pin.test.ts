import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { releaseCommits } from "./release-fixtures.ts";
import { root, sandbox } from "./stubs.ts";
import { observePin } from "./verify-cloud-pin.ts";

const target = { tag: "v0.416.0", sha: releaseCommits["0.416.0"] };
const newer = {
  tag: "v0.522.2",
  sha: releaseCommits["0.522.2"],
};
const pin = (p: typeof target) =>
  `# public release\ntag=${p.tag}\nsha=${p.sha}\n`;
const old = pin({ tag: "v0.415.0", sha: "b".repeat(40) });
const stagedSha = "c".repeat(40);
const bot = "open-artifacts-release[bot]";

function dispatch(error: string) {
  const jobs = parse(
    readFileSync(join(root, ".github/workflows/release-please.yml"), "utf8"),
  ).jobs;
  const sb = sandbox({
    gh: 'if [[ -n "$FAIL" ]]; then echo "$FAIL" >&2; exit 1; fi',
  });
  const result = sb.run(
    ["bash", "-e", "-c", jobs["cloud-pin-bump"].steps[1].run],
    {
      env: { FAIL: error, RUNNER_TEMP: sb.dir },
    },
  );
  expect(sb.log()).toEqual([
    "gh workflow run pin-bump.yml --repo open-artifacts-ai/open-artifacts-cloud --ref main",
  ]);
  return result.code;
}

function world(
  o: {
    main?: string[];
    status?: number;
    staged?: string;
    verified?: boolean;
    ref?: string;
    head?: string;
    author?: string;
    ahead?: boolean;
    resolved?: string;
    /** Version of a staged pin-land branch other than the target's. */
    newerStaged?: string;
    listed?: unknown;
  } = {},
) {
  let now = 0;
  let index = 0;
  const hits: string[] = [];
  return {
    hits,
    timeoutMs: 45_000,
    now: () => now,
    sleep: async (ms: number) => {
      now += ms;
    },
    publicToken: "read-public",
    cloudToken: "read-cloud",
    fetch: async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      hits.push(url);
      const cloud = url.includes("/open-artifacts-cloud/");
      expect(new Headers(init?.headers).get("authorization")).toBe(
        cloud ? "Bearer read-cloud" : "Bearer read-public",
      );
      expect(init?.redirect).toBe("error");
      expect(init?.method ?? "GET").toBe("GET");
      if (cloud) {
        if (url.endsWith("PUBLIC_PIN?ref=main"))
          return new Response(o.main?.[index++] ?? old, {
            status: o.status ?? 200,
          });
        if (url.endsWith("git/ref/heads/pin-land/v0.416.0"))
          return o.staged
            ? Response.json({
                ref: o.ref ?? "refs/heads/pin-land/v0.416.0",
                object: { type: "commit", sha: stagedSha },
              })
            : new Response(null, { status: 404 });
        if (url.endsWith("git/matching-refs/heads/pin-land/v"))
          return Response.json(
            o.listed ??
              (o.newerStaged
                ? [
                    {
                      ref: `refs/heads/pin-land/${newer.tag}`,
                      object: { type: "commit", sha: stagedSha },
                    },
                  ]
                : []),
          );
        if (url.endsWith(`commits/${stagedSha}`))
          return Response.json({
            sha: o.head ?? stagedSha,
            author: { login: o.author ?? bot },
            committer: { login: bot },
            commit: { verification: { verified: o.verified ?? true } },
          });
        if (url.endsWith(`PUBLIC_PIN?ref=${stagedSha}`))
          return new Response(o.newerStaged ?? o.staged);
      } else {
        if (url.endsWith(`commits/${target.tag}`))
          return Response.json({ sha: target.sha });
        if (url.endsWith(`commits/${newer.tag}`))
          return Response.json({ sha: o.resolved ?? newer.sha });
        if (url.endsWith(`compare/${target.sha}...${newer.sha}`))
          return Response.json({
            status: o.ahead ? "ahead" : "diverged",
            merge_base_commit: { sha: target.sha },
          });
      }
      throw new Error("unexpected request");
    },
  };
}

describe("cloud dispatch readback", () => {
  it("#4303: HTTP 500 followed by a matching cloud main pin is recovered without redispatch", async () => {
    expect(
      dispatch("gh: could not create workflow dispatch event: HTTP 500"),
    ).toBe(0);
    const w = world({ main: [old, pin(target)] });
    expect(await observePin(target, w)).toEqual({
      status: "landed",
      ...target,
    });
    expect(w.now()).toBe(15000);
  });
  it("an HTTP success with no progress fails, even though the POST was accepted", async () => {
    expect(dispatch("")).toBe(0);
    const w = world();
    await expect(observePin(target, w)).rejects.toThrow(
      /no cloud pin progress/,
    );
    expect(w.now()).toBe(30000);
  });
  it.each(["HTTP 403", "HTTP 422", "unknown"])(
    "does not forgive a permanent dispatch refusal: %s",
    (error) => {
      expect(dispatch(error)).toBe(1);
    },
  );
  it("distinguishes a verified pending pin from a landing", async () => {
    expect(await observePin(target, world({ staged: pin(target) }))).toEqual({
      status: "staged",
      ...target,
    });
  });
  it("accepts a later pin only after resolving the tag and proving ancestry", async () => {
    const main = [pin(newer)];
    expect(await observePin(target, world({ main, ahead: true }))).toEqual({
      status: "landed",
      ...newer,
    });
    await expect(
      observePin(target, world({ main, ahead: false })),
    ).rejects.toThrow(/descendant/);
    await expect(
      observePin(target, world({ main, ahead: true, resolved: target.sha })),
    ).rejects.toThrow(/disagree/);
  });
  it("#5490: a newer release staged in place of this one counts, after ancestry proof", async () => {
    const newerStaged = pin(newer);
    expect(
      await observePin(target, world({ newerStaged, ahead: true })),
    ).toEqual({ status: "staged", ...newer });
    await expect(
      observePin(target, world({ newerStaged, ahead: false })),
    ).rejects.toThrow(/descendant/);
    await expect(
      observePin(
        target,
        world({ newerStaged, ahead: true, resolved: target.sha }),
      ),
    ).rejects.toThrow(/disagree/);
    for (const bad of [{ verified: false }, { author: "untrusted" }])
      await expect(
        observePin(target, world({ newerStaged, ahead: true, ...bad })),
      ).rejects.toThrow(/unverified/);
    // The branch name and the pin it holds must agree.
    await expect(
      observePin(target, world({ newerStaged: pin(target), ahead: true })),
    ).rejects.toThrow(/conflicts/);
  });
  it("ignores older and unrelated land branches, and holds an unreadable list", async () => {
    const listed = [
      "refs/heads/pin-land/v0.415.0",
      "refs/heads/pin-land/v0.9",
      "refs/heads/pin-land/vnext",
    ].map((ref) => ({ ref, object: { type: "commit", sha: stagedSha } }));
    await expect(observePin(target, world({ listed }))).rejects.toThrow(
      /no cloud pin progress/,
    );
    await expect(
      observePin(target, world({ listed: { message: "no" } })),
    ).rejects.toThrow(/invalid cloud pin list/);
  });
  it.each([
    { main: [pin({ ...target, sha: newer.sha })] },
    { main: [`${pin(target)}sha=${target.sha}`] },
    { main: ["tag=v0.416.0"] },
    { staged: old },
    { staged: pin(target), verified: false },
    { staged: pin(target), ref: "refs/heads/main" },
    { staged: pin(target), head: newer.sha },
    { staged: pin(target), author: "untrusted" },
    { status: 403 },
    { status: 500 },
  ])("holds a conflicting, partial or unreadable pin %o", async (opts) => {
    await expect(observePin(target, world(opts))).rejects.toThrow();
  });
});
