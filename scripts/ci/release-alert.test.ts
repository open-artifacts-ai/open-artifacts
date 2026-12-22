import { describe, expect, it } from "vitest";
import type { Exec } from "./gh-read.ts";
import { report } from "./release-alert.ts";
import { type Blocker, releaseBlockers } from "./release-blockers.ts";
import { releaseCommits } from "./release-fixtures.ts";

const old = releaseCommits["0.431.0"];
const sha = releaseCommits["0.431.1"];
const title = (s: string) => `release-please failed at ${s}`;
const issue = (number: number, name: string, commit = old): Blocker => ({
  number,
  title: `${title(commit)} (${name})`,
  body: "",
  author: { login: "app/github-actions" },
});
const legacy = (number: number, jobs: string, commit = old) => ({
  ...issue(number, ""),
  title: title(commit),
  body: `(a downstream job (${jobs}) failed). Run: https://github.com/o/r/actions/runs/1 Commit: ${commit} Conclusion: failure.`,
});
const job = (name: string, conclusion = "success", ...steps: string[]) => ({
  name,
  conclusion,
  head_sha: sha,
  run_id: 2,
  steps: steps.map((name) => ({ name, conclusion: "success" })),
});
const prod = job(
  "deploy-prod",
  "success",
  "Upgrade prod (deploy + selftest, CI token)",
  "Check prod serves the released version",
);
const npm = [
  job("pack-npm"),
  job("publish-npm"),
  job(
    "verify-npm",
    "success",
    "Verify exact npm bytes and Sigstore provenance",
  ),
];
const pin = job("cloud-pin-bump", "success", "Observe cloud pin progress");
const ok = (data: unknown) => ({
  code: 0,
  stderr: "",
  stdout: typeof data === "string" ? data : JSON.stringify(data),
});
const lost = { code: 1, stderr: "HTTP 502", stdout: "" };

function run(
  issues: Blocker[],
  downstream: ReturnType<typeof job>[],
  o: {
    before?: string;
    after?: string;
    base?: string;
    status?: string;
    tag?: string;
    comments?: string[];
    stable?: boolean;
  } = {},
) {
  const before = o.before ?? "0.431.0";
  const after = o.after ?? "0.431.1";
  const source = releaseCommits[before] ?? old;
  const head = releaseCommits[after] ?? sha;
  const jobs = [
    o.stable
      ? job("release-please", "success", "Record stable release destinations")
      : job("release-please"),
    ...downstream,
  ].map((j) => ({ ...j, head_sha: j.head_sha === sha ? head : j.head_sha }));
  const writes: string[] = [];
  report(
    {
      EVENT: "push",
      REPO: "o/r",
      RUN: "https://github.com/o/r/actions/runs/2",
      JOBS_URL: "https://api.github.com/repos/o/r/actions/runs/2/jobs",
      SHA: head,
      CONCLUSION: jobs.some((j) => j.conclusion === "failure")
        ? "failure"
        : "success",
    },
    (_cmd, args) => {
      const [command, path] = args;
      if (command === "issue") {
        if (path === "list") return ok(issues);
        writes.push(args.join(" "));
        return ok("");
      }
      if (path.endsWith("runs/2/jobs?per_page=100"))
        return ok({ jobs, total_count: jobs.length });
      if (path.includes("/comments?"))
        return ok(
          o.comments?.map((body) => ({
            body,
            user: { login: "github-actions[bot]" },
          })) ?? [],
        );
      if (path.endsWith(`package.json?ref=${source}`)) return ok(before);
      if (path.endsWith(`package.json?ref=${head}`)) return ok(after);
      if (path.endsWith(`commits/v${before}`)) return ok(source);
      if (path.endsWith(`commits/v${after}`)) return ok(o.tag ?? head);
      if (path.endsWith(`compare/${source}...${head}`))
        return ok({ status: o.status ?? "ahead", base: o.base ?? source });
      throw new Error("unexpected read");
    },
    () => {},
  );
  return writes;
}

describe("release alerts by destination", () => {
  it("#4406: later self-hosted prod proof supersedes only prod, even if npm is red", () => {
    const writes = run(
      [legacy(4406, "deploy-prod"), issue(8, "deploy-demo"), issue(9, "npm")],
      [prod, job("verify-npm", "failure")],
    );
    expect(writes).toHaveLength(2);
    expect(writes[0]).toContain(`${title(sha)} (npm)`);
    expect(writes[1]).toMatch(
      /^issue close 4406 .*deploy-prod .*v0.431.1 supersedes v0.431.0/,
    );
  });
  it.each([
    [4857, "0.506.0", "0.507.0"],
    [4520, "0.457.1", "0.457.2"],
  ] as const)(
    "#%i: the missing version survives newer prod and npm success",
    (n, before, after) => {
      expect(
        run(
          [
            legacy(n, "publish-npm", releaseCommits[before]),
            issue(n + 1, "npm", releaseCommits[before]),
          ],
          [prod, ...npm],
          {
            before,
            after,
          },
        ),
      ).toEqual([]);
    },
  );
  it("a stable release with absent checks still requires both delivery proofs", () => {
    const writes = run(
      [],
      [job("pack-npm", "skipped"), job("cloud-pin-bump")],
      { stable: true },
    );
    expect(writes).toEqual([
      expect.stringContaining("(npm)"),
      expect.stringContaining("(cloud-pin-bump)"),
    ]);
    expect(run([], [...npm, pin], { stable: true })).toEqual([]);
  });

  it("only accepts explicit no-change evidence and leaves old npm gaps open", () => {
    const skipped = job("pack-npm", "skipped");
    const scope = job("bus-scope", "success", "Record unchanged bus");
    expect(
      run([issue(4, "npm")], [scope, skipped, pin], { stable: true }),
    ).toEqual([]);
    for (const jobs of [
      [job("bus-scope"), skipped],
      [scope, job("pack-npm")],
    ]) {
      expect(run([], [...jobs, pin], { stable: true })).toEqual([
        expect.stringContaining("(npm)"),
      ]);
    }
  });
  it("holds mixed and ambiguous legacy alerts including #3258", () => {
    expect(
      run(
        [legacy(3258, "deploy-prod, publish-npm"), legacy(2, "unknown")],
        [prod, ...npm],
      ),
    ).toEqual([]);
    expect(
      run([legacy(1, "deploy-prod")], [prod], {
        comments: ["Failed again (failure, a downstream job (publish-npm))"],
      }),
    ).toEqual([]);
  });
  it("requires a matching successful upgrade and health check, including on the same SHA", () => {
    for (const jobs of [
      [],
      [job("deploy-prod")],
      [job("deploy-prod", "skipped")],
      [job("deploy-prod", "success", "Check prod serves the released version")],
      [job("deploy-demo"), ...npm],
    ])
      expect(
        run([issue(8, "deploy-prod"), issue(9, "deploy-prod", sha)], jobs),
      ).toEqual([]);
    expect(run([issue(9, "deploy-prod", sha)], [prod])[0]).toContain(
      "issue close 9",
    );
  });
  it("opens separate alerts for two failed destinations and only one for all npm jobs", () => {
    const writes = run(
      [],
      ["pack-npm", "publish-npm", "deploy-prod"].map((n) => job(n, "failure")),
    );
    expect(writes).toHaveLength(2);
    expect(writes[0]).toContain("(npm)");
    expect(writes[1]).toContain("(deploy-prod)");
  });
  it("only exact verified delivery resolves npm, never an accepted PUT or missing verifier", () => {
    const issues = [issue(1, "npm", sha)];
    expect(run(issues, [job("publish-npm")])).toEqual([]);
    for (const j of [job("verify-npm", "skipped"), job("verify-npm")])
      expect(run(issues, [...npm.slice(0, 2), j])[0]).toContain(
        "issue comment 1",
      );
    expect(run(issues, npm)[0]).toContain("issue close 1");
  });
  it("#4303: require cloud progress on this release or a landed descendant on a later one", () => {
    const issues = [
      legacy(4303, "cloud-pin-bump", releaseCommits["0.416.0"]),
      issue(2, "cloud-pin-bump", releaseCommits["0.522.2"]),
    ];
    const releases = { before: "0.416.0", after: "0.522.2" };
    expect(run(issues, [prod, ...npm], releases)).toEqual([]);
    expect(run(issues, [pin], releases)).toEqual([
      expect.stringContaining("issue close 2"),
    ]);
    const landed = job(
      "cloud-pin-bump",
      "success",
      "Observe cloud pin progress",
      "Confirm cloud main pin",
    );
    expect(run(issues, [landed], releases)[0]).toContain("issue close 4303");
  });
  it("requires a live landing check as well as a deploy", () => {
    const landing = job(
      "deploy-landing",
      "success",
      "Deploy landing to production (open-artifacts.com)",
    );
    const issues = [issue(9, "deploy-landing")];
    expect(run(issues, [landing, job("verify-release")])).toEqual([]);
    expect(
      run(issues, [
        landing,
        job("verify-release", "success", "Verify the release is live"),
      ])[0],
    ).toContain("issue close 9");
  });
  const demo = job(
    "deploy-demo",
    "success",
    "Upgrade the demo",
    "Check the demo serves the released version",
  );
  const landing = job(
    "deploy-landing",
    "success",
    "Deploy landing to production (open-artifacts.com)",
  );
  const live = job(
    "verify-release",
    "success",
    "Verify the release is live (with the demo)",
  );
  it("#5467: a later release that proves every destination supersedes an old verify-release alert", () => {
    const writes = run(
      [issue(5467, "verify-release")],
      [prod, demo, landing, live],
    );
    expect(writes).toEqual([
      expect.stringMatching(
        /^issue close 5467 .*verify-release .*v0.431.1 supersedes v0.431.0/,
      ),
    ]);
  });
  it.each([
    ["no demo proof", [prod, job("deploy-demo", "skipped"), landing, live]],
    ["no prod proof", [job("deploy-prod", "skipped"), demo, landing, live]],
    ["no landing proof", [prod, demo, job("deploy-landing", "skipped"), live]],
    ["no live check", [prod, demo, landing, job("verify-release")]],
  ])("a later release with %s leaves verify-release open", (_, jobs) => {
    expect(run([issue(5467, "verify-release")], jobs)).toEqual([]);
  });
  it("an older or diverged release never supersedes verify-release", () => {
    for (const o of [{ before: "0.432.0" }, { status: "diverged" }])
      expect(
        run([issue(5467, "verify-release")], [prod, demo, landing, live], o),
      ).toEqual([]);
  });
  it("rejects older tags, diverged history, unrelated job snapshots and human issues", () => {
    const i = issue(4406, "deploy-prod");
    for (const o of [
      { before: "0.432.0" },
      { base: sha },
      { status: "diverged" },
    ])
      expect(run([i], [prod], o)).toEqual([]);
    expect(run([{ ...i, author: { login: "maintainer" } }], [prod])).toEqual(
      [],
    );
    expect(() => run([i], [prod], { tag: old })).toThrow(/unverified/);
    expect(() => run([i], [{ ...prod, head_sha: old }])).toThrow(/jobs/);
    expect(() => run([i], [prod, prod])).toThrow(/jobs/);
  });
});

describe("ambiguous blocker writes", () => {
  it.each(["open", "comment", "close"] as const)(
    "re-reads %s once without replaying it",
    (op) => {
      const i = issue(4, "npm");
      let writes = 0;
      const exec: Exec = (_cmd, args) => {
        if (args[1] === "list") return ok([i]);
        if (args[0] === "api")
          return ok([{ body: i.body, user: { login: "github-actions[bot]" } }]);
        if (args[1] === "view") return ok({ state: "CLOSED" });
        writes++;
        return lost;
      };
      const b = releaseBlockers("o/r", exec);
      if (op === "open") b.open(i.title, i.body);
      else b[op](i.number, i.body);
      expect(writes).toBe(1);
    },
  );
});
