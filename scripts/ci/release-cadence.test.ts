import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import {
  ACTIONS_APP_ID,
  arm,
  blocker,
  canEdit,
  type Exec,
  planStep,
  RELEASE_BRANCH,
  REQUIRED_CHECKS,
  willWrite,
} from "./release-cadence.ts";

const REPO = "open-artifacts-ai/open-artifacts";
const NOW = Date.parse("2026-10-21T15:00:00Z");
const hoursAgo = (h: number) => new Date(NOW - h * 3600_000).toISOString();
const SHA = "a".repeat(40);
const NEW_SHA = "b".repeat(40);
const MAIN = "c".repeat(40);
const noWait = () => {};

type Ctx = {
  __typename: string;
  databaseId?: number;
  status?: string;
  startedAt?: string;
  completedAt?: string;
  createdAt?: string;
  name?: string;
  conclusion?: string;
  detailsUrl?: string;
  checkSuite?: {
    app?: { databaseId?: number } | null;
    workflowRun?: { workflow?: { id?: string } | null } | null;
  } | null;
  context?: string;
  state?: string;
  targetUrl?: string;
};
type Fixture = {
  pr?: {
    number?: number;
    title?: string;
    createdAt?: string;
    state?: string;
    queued?: boolean;
    draft?: boolean;
    fork?: boolean;
    oid?: string;
    id?: string;
    contexts?: Ctx[];
    contextsTruncated?: boolean;
  };
  queue?: { headRefName: string; number: number }[] | null;
  issues?: {
    number: number;
    title: string;
    createdAt: string;
    body?: string;
  }[];
  /** package.json versions at main and at the PR head (default: differ). */
  versions?: { main: string; head: string };
  /** The release files at the PR head (default: all 0.6.0). */
  files?: { manifest?: string; changelog?: string };
  /** The repo's tags (default: up to v0.5.0). */
  tags?: string[];
  /** The PR head a fresh read returns (default: the planning read's). */
  headNow?: string;
  mainNow?: string;
  mainOid?: string;
  parent?: string;
  changes?: { sha: string; message: string }[];
  queuedNow?: boolean;
  after?: { queued: boolean; head?: string; state?: string; position?: number };
  /** main's manifest and package.json (default: 0.5.0; null: unreadable). */
  main?: { manifest?: string | null; pkg?: string | null };
  /** The check runs on the head (default: the five required, green). */
  checks?: Partial<CheckRow>[];
  /** main's applied rules (default: the ruleset's five); null: unreadable. */
  rules?: unknown[] | null;
  /** The rules split into pages (overrides `rules`). */
  rulesPages?: unknown[][];
  /** The check runs split into pages (overrides `checks`). */
  checkPages?: Partial<CheckRow>[][];
  /** A page index that fails to read (the call fails when it reaches it). */
  rulesFailPage?: number;
  checksFailPage?: number;
  release?: { tag_name: string; published_at: string } | null;
  /** What enqueuePullRequest answers (default: the front, jumped). */
  enqueue?: { position: number; jump: boolean } | null;
};

type CheckRow = {
  id: number;
  name: string;
  status: string;
  conclusion: string | null;
  app: number;
  head_sha: string;
  started_at: string | null;
};
/** A check run GitHub Actions reported on the head, green unless told. */
const check = (name: string, o: Partial<CheckRow> = {}): Partial<CheckRow> => ({
  id: 9000,
  name,
  status: "completed",
  conclusion: "success",
  app: ACTIONS_APP_ID,
  started_at: hoursAgo(0.5),
  ...o,
});
const allGreen = () => REQUIRED_CHECKS.map((n) => check(n));

/** A fake `gh`: answers graphql and the REST/issue commands from the fixture and logs every call. */
function fake(f: Fixture) {
  const calls: string[][] = [];
  const oid = f.pr?.oid ?? SHA;
  const main = f.mainOid ?? MAIN;
  const exec: Exec = (cmd, args) => {
    calls.push([cmd, ...args]);
    const ok = (stdout: string) => ({ code: 0, stdout, stderr: "" });
    if (cmd !== "gh") return { code: 127, stdout: "", stderr: "no" };
    const path = String(args.find((a) => a.startsWith("repos/")) ?? "");
    if (
      args[0] === "api" &&
      args[1] === "graphql" &&
      String(args[3]).startsWith("query=mutation")
    )
      return ok(
        JSON.stringify({
          data: {
            enqueuePullRequest: {
              mergeQueueEntry:
                f.enqueue === undefined
                  ? { position: 1, jump: true }
                  : f.enqueue,
            },
          },
        }),
      );
    if (args[0] === "api" && args[1] === "graphql") {
      if (args.some((a) => a.startsWith("number="))) {
        const after = calls.some((c) => c[4]?.startsWith("query=mutation"));
        const queued = after
          ? (f.after?.queued ?? !!f.enqueue?.position)
          : (f.queuedNow ?? false);
        return ok(
          JSON.stringify({
            data: {
              repository: {
                ref: { target: { oid: f.mainNow ?? main } },
                pullRequest: {
                  id: f.pr?.id ?? "PR_node301",
                  headRefName: RELEASE_BRANCH,
                  baseRefName: "main",
                  isDraft: false,
                  isCrossRepository: false,
                  title: f.pr?.title ?? "chore(main): release 0.6.0",
                  state: after ? (f.after?.state ?? "OPEN") : "OPEN",
                  headRefOid: after
                    ? (f.after?.head ?? oid)
                    : (f.headNow ?? oid),
                  isInMergeQueue: queued,
                  mergeQueueEntry: queued
                    ? {
                        position: f.after?.position ?? f.enqueue?.position ?? 1,
                      }
                    : null,
                },
              },
            },
          }),
        );
      }
      const pr = f.pr
        ? [
            {
              id: f.pr.id ?? "PR_node301",
              number: f.pr.number ?? 301,
              url: `https://github.com/${REPO}/pull/${f.pr.number ?? 301}`,
              title: f.pr.title ?? "chore(main): release 0.6.0",
              createdAt: f.pr.createdAt ?? hoursAgo(1),
              isDraft: f.pr.draft ?? false,
              isCrossRepository: f.pr.fork ?? false,
              isInMergeQueue: f.pr.queued ?? false,
              headRefOid: oid,
              mergeQueueEntry: f.pr.queued ? { position: 1 } : null,
              commits: {
                nodes: [
                  {
                    commit: {
                      oid,
                      parents: { nodes: [{ oid: f.parent ?? main }] },
                      statusCheckRollup: {
                        state: f.pr.state ?? "SUCCESS",
                        contexts: {
                          pageInfo: {
                            hasNextPage: f.pr.contextsTruncated ?? false,
                          },
                          nodes: f.pr.contexts ?? [],
                        },
                      },
                    },
                  },
                ],
              },
            },
          ]
        : [];
      const queue =
        f.queue === null || f.queue === undefined
          ? f.queue === null
            ? null
            : { entries: { totalCount: 0, nodes: [] } }
          : {
              entries: {
                totalCount: f.queue.length,
                nodes: f.queue.map((e) => ({
                  pullRequest: { number: e.number, headRefName: e.headRefName },
                })),
              },
            };
      return ok(
        JSON.stringify({
          data: {
            repository: {
              ref: { target: { oid: main } },
              pullRequests: { nodes: pr },
              mergeQueue: queue,
            },
          },
        }),
      );
    }
    const unreadable = { code: 1, stdout: "", stderr: "HTTP 403" };
    // gh api --paginate: every page, one --jq line per item; without it, page
    // 1 only. A page that fails fails the call.
    const pages = <T>(all: T[][], failAt?: number) => {
      if (failAt !== undefined && (args.includes("--paginate") || failAt === 0))
        return unreadable;
      return ok(
        (args.includes("--paginate") ? all.flat() : (all[0] ?? []))
          .map((x) => `${JSON.stringify(x)}\n`)
          .join(""),
      );
    };
    if (args[0] === "api" && path.includes("/rules/branches/main"))
      return f.rules === null
        ? unreadable
        : pages(
            f.rulesPages ?? [
              f.rules ?? [
                {
                  type: "required_status_checks",
                  parameters: {
                    required_status_checks: [
                      "lint",
                      "typecheck",
                      "test",
                      "build",
                      "e2e",
                    ].map((context) => ({ context, integration_id: 15368 })),
                  },
                },
                { type: "merge_queue", parameters: {} },
              ],
            ],
            f.rulesFailPage,
          );
    const checks = /\/commits\/([0-9a-f]+)\/check-runs\?/.exec(path);
    if (args[0] === "api" && checks)
      return pages(
        (f.checkPages ?? [f.checks ?? allGreen()]).map((p) =>
          p.map((r) => ({ head_sha: checks[1], ...r })),
        ),
        f.checksFailPage,
      );
    if (args[0] === "api" && path.includes("/compare/"))
      return ok(
        JSON.stringify({
          status: "ahead",
          total_commits: f.changes?.length,
          commits: f.changes,
        }),
      );
    const file = /\/contents\/([^?]+)\?ref=(.+)$/.exec(path);
    if (args[0] === "api" && file) {
      const [, name, ref] = file;
      const v = f.versions ?? { main: "0.5.0", head: "0.6.0" };
      const missing = { code: 1, stdout: "", stderr: "HTTP 502" };
      if (ref === main && name === "package.json" && f.main?.pkg === null)
        return missing;
      if (ref === main && name === "package.json" && f.main?.pkg)
        return ok(JSON.stringify({ version: f.main.pkg }));
      if (ref === main && name === ".release-please-manifest.json")
        return f.main?.manifest === null
          ? missing
          : ok(JSON.stringify({ ".": f.main?.manifest ?? v.main }));
      if (name === "package.json")
        return ok(JSON.stringify({ version: ref === main ? v.main : v.head }));
      if (name === ".release-please-manifest.json")
        return ok(f.files?.manifest ?? JSON.stringify({ ".": "0.6.0" }));
      if (name === "CHANGELOG.md")
        return ok(
          f.files?.changelog ??
            "# Changelog\n\n## [0.6.0](https://x/compare/v0.5.0...v0.6.0) (2026-10-21)\n\n## [0.5.0](https://x) (2026-10-20)\n",
        );
      return { code: 1, stdout: "", stderr: "HTTP 404" };
    }
    if (args[0] === "api" && path.endsWith("/git/matching-refs/tags/v"))
      return ok(
        (f.tags ?? ["v0.4.12", "v0.5.0", "v0.5.0-rc.1"])
          .map((t) => `refs/tags/${t}\n`)
          .join(""),
      );
    if (args[0] === "issue" && args[1] === "list")
      return ok(JSON.stringify(f.issues ?? []));
    if (args[0] === "api" && String(args[1]).endsWith("/releases/latest"))
      return f.release
        ? ok(JSON.stringify(f.release))
        : { code: 1, stdout: "", stderr: "HTTP 404" };
    return ok("");
  };
  const wrote = (verb: string) =>
    calls.filter((c) => c[0] === "gh" && c.slice(1, 3).join(" ") === verb);
  return { exec, calls, wrote };
}
const logs = () => {
  const out: string[] = [];
  return { log: (s: string) => out.push(s), out };
};

const go = (g: ReturnType<typeof fake>, l = logs()) =>
  arm({ exec: g.exec, repo: REPO, log: l.log, wait: noWait });

/** The enqueuePullRequest calls, as their -f fields. */
const enqueues = (g: ReturnType<typeof fake>) =>
  g.calls
    .filter((c) => String(c[4]).startsWith("query=mutation"))
    .map((c) =>
      Object.fromEntries(
        c
          .filter((_, k) => c[k - 1] === "-f")
          .map((x) => [
            x.slice(0, x.indexOf("=")),
            x.slice(x.indexOf("=") + 1),
          ]),
      ),
    );
const codePrs = (n: number) =>
  Array.from({ length: n }, (_, k) => ({
    number: 11 + k,
    headRefName: `feat/x${k}`,
  }));

describe("arm: the release PR jumps the queue as soon as its CI goes green", () => {
  it("queues a green release PR at the front at once, however many code PRs are queued", async () => {
    // Leo: "Code merge to release should be 10, maybe 20 mins MAX". No
    // drain wait and no cap: the first event that sees its CI green queues it.
    for (const n of [0, 1, 5, 40]) {
      const g = fake({ pr: {}, queue: codePrs(n) });
      const l = logs();
      expect(await go(g, l)).toEqual({ action: "enqueued", pr: 301 });
      expect(enqueues(g)).toHaveLength(1);
      expect(l.out.join("\n")).toContain(
        `at the front of the merge queue (position 1, jump: true), ahead of ${n} code PRs`,
      );
      // No auto-merge: nothing waits for the queue to drain.
      expect(g.wrote("pr merge")).toEqual([]);
    }
  });

  it("jumps, pinned to the head CI tested and the PR's node id", async () => {
    const g = fake({ pr: { id: "PR_kwDOabc" } });
    await go(g);
    const [m] = enqueues(g);
    expect(m?.id).toBe("PR_kwDOabc");
    expect(m?.oid).toBe(SHA);
    expect(m?.query).toContain("enqueuePullRequest(input:");
    expect(m?.query).toContain("jump: true");
    expect(m?.query).toContain("expectedHeadOid: $oid");
  });

  it("asks for the PR's node id, draft and fork state with the release PR", async () => {
    const g = fake({ pr: {} });
    await go(g);
    const q = g.calls.find((c) => String(c[4]).startsWith("query=query")) ?? [];
    expect(q.join(" ")).toMatch(/nodes \{\s+id\s+number/);
    expect(q.join(" ")).toContain("isDraft");
    expect(q.join(" ")).toContain("isCrossRepository");
    expect(q.join(" ")).toContain(`head=${RELEASE_BRANCH}`);
  });

  it("enqueues with a write runner when given one, and reads with the other", async () => {
    const g = fake({ pr: {} });
    const writes: string[][] = [];
    const writeExec: Exec = (cmd, args) => {
      writes.push(args);
      return g.exec(cmd, args);
    };
    await arm({ exec: g.exec, writeExec, repo: REPO, log: logs().log });
    expect(writes).toHaveLength(1);
    expect(String(writes[0]?.[3])).toMatch(/^query=mutation/);
  });

  it("#3240: a head release-please pushed after CI tested the old one is never queued", async () => {
    // CI passed on SHA; release-please force-pushed NEW_SHA before the
    // enqueue. The fresh read right before it sees the move.
    const g = fake({ pr: {}, headNow: NEW_SHA });
    const l = logs();
    expect(await go(g, l)).toEqual({ action: "untested", pr: 301 });
    expect(enqueues(g)).toEqual([]);
    expect(l.out.join("\n")).toContain(
      `head moved to ${NEW_SHA} after CI tested ${SHA}`,
    );
    const reads = g.calls.map((c) => c.join(" "));
    const fresh = reads.findIndex((c) => c.includes("number=301"));
    const planned = reads.findIndex((c) => c.includes("query=query"));
    expect(fresh).toBeGreaterThan(planned);
  });
});

describe("arm: CI is looked up by head SHA on every event (the Prover's #3249 replay)", () => {
  // #3249: release 0.253.1, tag v0.253.0, its CI green. A later event in the
  // one-slot concurrency queue (an unrelated CI completion, a dispatch) can
  // replace its CI event; whatever event runs must still queue it.
  const f3249: Fixture = {
    pr: { number: 3249, title: "chore(main): release 0.253.1" },
    versions: { main: "0.253.0", head: "0.253.1" },
    files: {
      manifest: JSON.stringify({ ".": "0.253.1" }),
      changelog: "# Changelog\n\n## [0.253.1](https://x) (2026-11-26)\n",
    },
    tags: ["v0.252.0", "v0.253.0"],
  };

  it("any event queues a green head: the planner reads its required checks, not the event", async () => {
    const g = fake(f3249);
    expect(await go(g)).toEqual({ action: "enqueued", pr: 3249 });
    const list = g.calls
      .map((c) => c.join(" "))
      .find((c) => c.includes("/check-runs?"));
    expect(list).toContain(
      `repos/${REPO}/commits/${SHA}/check-runs?filter=latest&per_page=100`,
    );
    // No run listing: the job has no actions: read.
    expect(g.calls.some((c) => c.join(" ").includes("/actions/"))).toBe(false);
  });

  it("the floor is main's seven required checks, all jobs of ci.yml", () => {
    // The ruleset's five plus branch protection's no-test-hooks and
    // authz-matrix, as main listed them on 2026-11-26.
    expect(REQUIRED_CHECKS).toEqual([
      "lint",
      "typecheck",
      "test",
      "build",
      "e2e",
      "no-test-hooks",
      "authz-matrix",
    ]);
    const ci = readFileSync(
      fileURLToPath(new URL("../../.github/workflows/ci.yml", import.meta.url)),
      "utf8",
    );
    for (const j of REQUIRED_CHECKS)
      expect(ci, j).toMatch(new RegExp(`^  ${j}:$`, "m"));
  });

  it("each of the seven, when missing on the head, blocks the enqueue", async () => {
    for (const name of REQUIRED_CHECKS) {
      const g = fake({
        ...f3249,
        checks: REQUIRED_CHECKS.filter((n) => n !== name).map((n) => check(n)),
      });
      const l = logs();
      expect(await go(g, l), name).toEqual({ action: "untested", pr: 3249 });
      expect(l.out.join("\n"), name).toContain(`${name} has not reported`);
      expect(enqueues(g), name).toEqual([]);
    }
  });

  it("the floor holds when main's live rules list fewer checks", async () => {
    // The rules list only the ruleset's five (as main's do): authz-matrix
    // and no-test-hooks, which only classic branch protection lists, are
    // still required.
    const five = ["lint", "typecheck", "test", "build", "e2e"];
    const g = fake({ ...f3249, checks: five.map((n) => check(n)) });
    const l = logs();
    expect(await go(g, l)).toEqual({ action: "untested", pr: 3249 });
    expect(l.out.join("\n")).toContain("no-test-hooks has not reported");
    expect(l.out.join("\n")).toContain("authz-matrix has not reported");
    const none = fake({
      ...f3249,
      rules: [],
      checks: five.map((n) => check(n)),
    });
    expect((await go(none)).action).toBe("untested");
  });

  it("a check main's rules add later is required too, from its own app", async () => {
    const extra = [
      {
        type: "required_status_checks",
        parameters: {
          required_status_checks: [...REQUIRED_CHECKS, "public-only"].map(
            (context) => ({ context, integration_id: 15368 }),
          ),
        },
      },
    ];
    const g = fake({ ...f3249, rules: extra });
    const l = logs();
    expect(await go(g, l)).toEqual({ action: "untested", pr: 3249 });
    expect(l.out.join("\n")).toContain("public-only has not reported");
    const ok = fake({
      ...f3249,
      rules: extra,
      checks: [...allGreen(), check("public-only")],
    });
    expect((await go(ok)).action).toBe("enqueued");
    // A rule naming another app needs that app's check, not Actions'.
    const other = fake({
      ...f3249,
      rules: [
        {
          type: "required_status_checks",
          parameters: {
            required_status_checks: [{ context: "scan", integration_id: 777 }],
          },
        },
      ],
      checks: [...allGreen(), check("scan")],
    });
    const lo = logs();
    expect(await go(other, lo)).toEqual({ action: "untested", pr: 3249 });
    expect(lo.out.join("\n")).toContain("scan has not reported");
    const otherOk = fake({
      ...f3249,
      rules: [
        {
          type: "required_status_checks",
          parameters: {
            required_status_checks: [{ context: "scan", integration_id: 777 }],
          },
        },
      ],
      checks: [...allGreen(), check("scan", { app: 777 })],
    });
    expect((await go(otherOk)).action).toBe("enqueued");
  });

  it("a required check on page 2 of main's rules is required (the Prover's one-entry pages)", async () => {
    const page2 = [
      [{ type: "merge_queue", parameters: {} }],
      [
        {
          type: "required_status_checks",
          parameters: {
            required_status_checks: [
              { context: "public-only", integration_id: 15368 },
            ],
          },
        },
      ],
    ];
    const g = fake({ ...f3249, rulesPages: page2 });
    const l = logs();
    expect(await go(g, l)).toEqual({ action: "untested", pr: 3249 });
    expect(l.out.join("\n")).toContain("public-only has not reported");
    expect(enqueues(g)).toEqual([]);
    const rules = g.calls.find((c) =>
      c.join(" ").includes("/rules/branches/main"),
    );
    expect(rules).toContain("--paginate");
    // A page that can't be read fails closed.
    const bad = fake({ ...f3249, rulesPages: page2, rulesFailPage: 1 });
    await expect(go(bad)).rejects.toThrow(/HTTP 403/);
    expect(enqueues(bad)).toEqual([]);
  });

  it("a red check run on page 2 of the head's check runs blocks; a page that fails fails closed", async () => {
    const g = fake({
      ...f3249,
      checkPages: [
        allGreen(),
        [check("e2e", { id: 99_999, conclusion: "failure" })],
      ],
    });
    const l = logs();
    expect(await go(g, l)).toEqual({ action: "untested", pr: 3249 });
    expect(l.out.join("\n")).toContain("e2e is failure");
    expect(enqueues(g)).toEqual([]);
    const bad = fake({
      ...f3249,
      checkPages: [allGreen(), []],
      checksFailPage: 1,
    });
    await expect(go(bad)).rejects.toThrow(/HTTP 403/);
    expect(enqueues(bad)).toEqual([]);
  });

  it("fails closed when main's rules can't be read, and reads no classic protection", async () => {
    const g = fake({ ...f3249, rules: null });
    await expect(go(g)).rejects.toThrow(/HTTP 403/);
    expect(enqueues(g)).toEqual([]);
    await expect(
      planStep({
        exec: fake({ ...f3249, rules: null }).exec,
        repo: REPO,
        wait: noWait,
      }),
    ).rejects.toThrow(/HTTP 403/);
    // Classic branch protection needs admin: never read.
    const ok = fake(f3249);
    await go(ok);
    expect(
      ok.calls.some((c) =>
        c.some(
          (a) =>
            /\/branches\/main(\/protection)?$/.test(a) &&
            !a.includes("/rules/"),
        ),
      ),
    ).toBe(false);
  });

  it("the newest run of each check decides: a newer red rerun blocks an older green one", async () => {
    const rest = REQUIRED_CHECKS.filter((n) => n !== "e2e").map((n) =>
      check(n),
    );
    const g = fake({
      ...f3249,
      checks: [
        ...rest,
        check("e2e", { id: 1, started_at: hoursAgo(2) }),
        check("e2e", { id: 2, conclusion: "failure", started_at: hoursAgo(1) }),
      ],
    });
    const l = logs();
    expect(await go(g, l)).toEqual({ action: "untested", pr: 3249 });
    expect(l.out.join("\n")).toContain("CI has not passed (e2e is failure)");
    // A newer green rerun after a red one queues it.
    const g2 = fake({
      ...f3249,
      checks: [
        ...rest,
        check("e2e", { id: 2, conclusion: "failure", started_at: hoursAgo(1) }),
        check("e2e", { id: 4, started_at: hoursAgo(0.2) }),
      ],
    });
    expect((await go(g2)).action).toBe("enqueued");
  });

  it("the Prover's case: an older green e2e and a newer queued rerun with no start time make zero enqueues", async () => {
    const rest = REQUIRED_CHECKS.filter((n) => n !== "e2e").map((n) =>
      check(n),
    );
    const green = check("e2e", { id: 100, started_at: hoursAgo(1) });
    const queued = check("e2e", {
      id: 200,
      status: "queued",
      conclusion: null,
      started_at: null,
    });
    for (const checks of [
      [...rest, green, queued],
      // Order in the reply never matters.
      [...rest, queued, green],
      // A running rerun with a lower id than a later green one still holds.
      [
        ...rest,
        check("e2e", { id: 50, status: "in_progress", conclusion: null }),
        green,
      ],
    ]) {
      const g = fake({ ...f3249, checks });
      const l = logs();
      expect(await go(g, l)).toEqual({ action: "untested", pr: 3249 });
      expect(enqueues(g)).toEqual([]);
      expect(l.out.join("\n")).toMatch(/e2e is (queued|in_progress)/);
    }
    // Once that rerun succeeds, the same head proceeds.
    const done = fake({
      ...f3249,
      checks: [
        ...rest,
        green,
        { ...queued, status: "completed", conclusion: "success" },
      ],
    });
    expect(await go(done)).toEqual({ action: "enqueued", pr: 3249 });
    expect(enqueues(done)[0]?.oid).toBe(SHA);
  });

  it("the newest completed run is picked by check-run id, not start time", async () => {
    const rest = REQUIRED_CHECKS.filter((n) => n !== "e2e").map((n) =>
      check(n),
    );
    // The red run has the higher id but an earlier (skewed) start time.
    const g = fake({
      ...f3249,
      checks: [
        ...rest,
        check("e2e", {
          id: 300,
          conclusion: "failure",
          started_at: hoursAgo(5),
        }),
        check("e2e", { id: 200, started_at: hoursAgo(0.1) }),
      ],
    });
    const l = logs();
    expect(await go(g, l)).toEqual({ action: "untested", pr: 3249 });
    expect(l.out.join("\n")).toContain("e2e is failure");
  });

  it("a required check missing, pending, red, from another app or on another SHA is untested", async () => {
    const without = (name: string, ...extra: Partial<CheckRow>[]) => [
      ...REQUIRED_CHECKS.filter((n) => n !== name).map((n) => check(n)),
      ...extra,
    ];
    for (const [checks, want] of [
      [[], "lint has not reported"],
      [without("e2e"), "e2e has not reported"],
      [
        without(
          "test",
          check("test", { status: "in_progress", conclusion: null }),
        ),
        "test is in_progress",
      ],
      [
        without("build", check("build", { conclusion: "cancelled" })),
        "build is cancelled",
      ],
      [
        without("build", check("build", { conclusion: "skipped" })),
        "build is skipped",
      ],
      // Another app posting a check named "lint" proves nothing.
      [without("lint", check("lint", { app: 999 })), "lint has not reported"],
      [
        without("lint", check("lint", { head_sha: NEW_SHA })),
        "lint has not reported",
      ],
    ] as const) {
      const g = fake({ ...f3249, checks: [...checks] });
      const l = logs();
      expect((await go(g, l)).action, want).toBe("untested");
      expect(l.out.join("\n"), want).toContain(want);
      expect(enqueues(g)).toEqual([]);
    }
  });

  it("never queues a draft release PR (#3243 was put in draft), nor a fork's", async () => {
    for (const pr of [{ draft: true }, { fork: true }]) {
      const g = fake({ pr });
      expect((await go(g)).action).toBe("draft");
      expect(enqueues(g)).toEqual([]);
      expect(await willWrite({ exec: fake({ pr }).exec, repo: REPO })).toBe(
        false,
      );
    }
  });
});

describe("arm: only a consistent, increasing release version is queued", () => {
  it("#3243: refuses 0.246.1 when tag v0.253.0 exists, and says why", async () => {
    const f: Fixture = {
      pr: { number: 3243, title: "chore(main): release 0.246.1" },
      versions: { main: "0.252.1", head: "0.246.1" },
      files: {
        manifest: JSON.stringify({ ".": "0.246.1" }),
        changelog: "# Changelog\n\n## [0.246.1](https://x) (2026-11-26)\n",
      },
      tags: ["v0.246.1", "v0.252.0", "v0.253.0", "v0.99.0"],
    };
    const g = fake(f);
    await expect(go(g)).rejects.toThrow(
      "release PR #3243 not queued: version 0.246.1 is not above the latest tag v0.253.0",
    );
    expect(enqueues(g)).toEqual([]);
    const p = await planStep({ exec: fake(f).exec, repo: REPO });
    expect(p.write).toBe(false);
    expect(p.refused).toEqual([
      "version 0.246.1 is not above the latest tag v0.253.0",
      "version 0.246.1 is not above main's .release-please-manifest.json (0.252.1)",
      "version 0.246.1 is not above main's package.json (0.252.1)",
    ]);
  });

  it("the Prover's control: main unreadable, or main already at 0.253.2, refuses 0.253.1", async () => {
    const base: Fixture = {
      pr: { title: "chore(main): release 0.253.1" },
      versions: { main: "0.253.0", head: "0.253.1" },
      files: {
        manifest: JSON.stringify({ ".": "0.253.1" }),
        changelog: "## [0.253.1](x)\n",
      },
      tags: ["v0.253.0"],
    };
    for (const [main, want] of [
      [{ pkg: null }, "HTTP 502"],
      [{ manifest: null }, "HTTP 502"],
      [
        { pkg: "0.253.2" },
        "version 0.253.1 is not above main's package.json (0.253.2)",
      ],
      [
        { manifest: "0.253.2" },
        "version 0.253.1 is not above main's .release-please-manifest.json (0.253.2)",
      ],
      [
        // Equal on main's package.json reads as landed (#2379); equal on
        // its manifest alone refuses.
        { manifest: "0.253.1" },
        "version 0.253.1 is not above main's .release-please-manifest.json (0.253.1)",
      ],
    ] as const) {
      const g = fake({ ...base, main });
      await expect(go(g), JSON.stringify(main)).rejects.toThrow(want);
      expect(enqueues(g)).toEqual([]);
    }
    // The same release with main readable and behind it is queued.
    expect((await go(fake(base))).action).toBe("enqueued");
  });

  it("refuses a title that disagrees with the files (#3240's head: 0.253.0 title, 0.252.1 files)", async () => {
    const g = fake({
      pr: { title: "chore(main): release 0.253.0" },
      versions: { main: "0.252.0", head: "0.252.1" },
      files: {
        manifest: JSON.stringify({ ".": "0.252.1" }),
        changelog: "# Changelog\n\n## [0.252.1](https://x) (2026-11-26)\n",
      },
      tags: ["v0.252.0"],
    });
    await expect(go(g)).rejects.toThrow(
      "versions disagree: title 0.253.0, .release-please-manifest.json 0.252.1, package.json 0.252.1, CHANGELOG.md 0.252.1",
    );
    expect(enqueues(g)).toEqual([]);
  });

  it("refuses when any one file disagrees, or cannot be read", async () => {
    for (const [files, versions, want] of [
      [
        { manifest: JSON.stringify({ ".": "0.5.9" }) },
        undefined,
        "versions disagree",
      ],
      [
        { changelog: "# Changelog\n\n## [0.6.1](x)\n" },
        undefined,
        "versions disagree",
      ],
      [{}, { main: "0.5.0", head: "0.6.1" }, "versions disagree"],
      [
        { manifest: "not json" },
        undefined,
        "no version readable from .release-please-manifest.json",
      ],
      [
        { changelog: "# Changelog\n" },
        undefined,
        "no version readable from CHANGELOG.md",
      ],
    ] as const) {
      const g = fake({ pr: {}, files, versions });
      await expect(go(g), JSON.stringify(files)).rejects.toThrow(want);
      expect(enqueues(g)).toEqual([]);
    }
    const untitled = fake({ pr: { title: "chore(main): release" } });
    await expect(go(untitled)).rejects.toThrow(
      "no version readable from title",
    );
  });

  it("compares versions as numbers, not text, and refuses an equal one", async () => {
    // 0.10.0 is above 0.9.9; text order would say otherwise.
    const g = fake({
      pr: { title: "chore(main): release 0.10.0" },
      versions: { main: "0.9.9", head: "0.10.0" },
      files: {
        manifest: JSON.stringify({ ".": "0.10.0" }),
        changelog: "## [0.10.0](x)\n",
      },
      tags: ["v0.9.9", "v0.9.10-rc.1"],
    });
    expect((await go(g)).action).toBe("enqueued");
    const same = fake({ pr: {}, tags: ["v0.6.0"] });
    await expect(go(same)).rejects.toThrow(
      "version 0.6.0 is not above the latest tag v0.6.0",
    );
    const none = fake({ pr: {}, tags: [] });
    await expect(go(none)).rejects.toThrow("no vX.Y.Z tag readable");
  });
});

describe("arm: reconcile the enqueue exactly once", () => {
  it.each([
    [2, true],
    [3, false],
  ] as const)(
    "confirms position %i (jump %s) and warns",
    async (position, jump) => {
      const g = fake({
        pr: {},
        queue: codePrs(2),
        enqueue: { position, jump },
      });
      const l = logs();
      expect(await go(g, l)).toEqual({ action: "enqueued", pr: 301 });
      expect(l.out.join("\n")).toContain("::warning::");
      expect(l.out.join("\n")).toContain(`queued at position ${position}`);
      expect(enqueues(g)).toHaveLength(1);
      expect(g.calls.at(-1)).toContain("number=301");
    },
  );

  it("does not claim success for position 2 on an unconfirmed head", async () => {
    const g = fake({
      pr: {},
      enqueue: { position: 2, jump: true },
      after: { queued: false },
    });
    await expect(go(g)).rejects.toThrow(/membership unconfirmed/);
    expect(enqueues(g)).toHaveLength(1);
  });

  it("50095336298: retries the GraphQL read on #4989 without retrying the write", async () => {
    const g = fake({
      pr: { number: 4989, oid: "ba360eb48f93715b90bac8fc5f9b3c579592cb66" },
    });
    const waits: number[] = [];
    let first = true;
    const exec: Exec = (cmd, args) => {
      if (first && args[1] === "graphql") {
        first = false;
        return {
          code: 1,
          stderr: "gh: Something went wrong while executing your query",
          stdout: "",
        };
      }
      return g.exec(cmd, args);
    };
    expect(
      await arm({
        exec,
        repo: REPO,
        log: logs().log,
        wait: (ms) => waits.push(ms),
      }),
    ).toEqual({ action: "enqueued", pr: 4989 });
    expect(waits.map((ms) => Math.round(ms / 1000) * 1000)).toEqual([1000]);
    expect(enqueues(g)).toHaveLength(1);
  });

  it.each(["504", "bad JSON", "no entry"])(
    "reads membership and head immediately after %s, never replays the mutation",
    async (failure) => {
      const g = fake({
        pr: { number: 4989 },
        enqueue: null,
        after: { queued: true, position: 2 },
      });
      const writeExec: Exec = (cmd, args) => {
        const result = g.exec(cmd, args);
        if (failure === "no entry") return result;
        return {
          code: failure === "504" ? 1 : 0,
          stdout: "<html>",
          stderr: "HTTP 504",
        };
      };
      const l = logs();
      expect(
        await arm({
          exec: g.exec,
          writeExec,
          repo: REPO,
          log: l.log,
          wait: noWait,
        }),
      ).toEqual({ action: "enqueued", pr: 4989 });
      expect(enqueues(g)).toHaveLength(1);
      expect(g.calls.at(-2)?.join(" ")).toContain("enqueuePullRequest");
      const last = g.calls.at(-1)?.join(" ");
      expect(last).toContain("number=4989");
      expect(last).toContain("headRefOid");
      expect(last).toContain("isInMergeQueue");
      expect(l.out.join("\n")).toContain("position 2");
    },
  );

  it("never counts a new queued head as the tested one after a lost response", async () => {
    const g = fake({
      pr: {},
      enqueue: null,
      after: { queued: true, head: NEW_SHA },
    });
    await expect(go(g)).rejects.toThrow(/head moved/);
    expect(enqueues(g)).toHaveLength(1);
  });

  it("only retries the read when the 504 is followed by a read outage", async () => {
    const g = fake({ pr: {} });
    const waits: number[] = [];
    let written = false;
    const exec: Exec = (cmd, args) => {
      const result = g.exec(cmd, args);
      if (args[3]?.startsWith("query=mutation")) written = true;
      return written ? { code: 1, stdout: "", stderr: "HTTP 504" } : result;
    };
    await expect(
      arm({ exec, repo: REPO, log: logs().log, wait: (ms) => waits.push(ms) }),
    ).rejects.toThrow(/could not read api graphql after 4 tries/);
    expect(enqueues(g)).toHaveLength(1);
    expect(waits.map((ms) => Math.round(ms / 1000) * 1000)).toEqual([
      1000, 2000, 4000,
    ]);
    for (const call of g.calls.slice(-4)) expect(call).toContain("number=301");
  });

  it("an enqueue that GitHub refuses, or that returns no entry, is an error, not a silent pass", async () => {
    const g = fake({ pr: {} });
    const exec: Exec = (cmd, args) =>
      String(args[3]).startsWith("query=mutation")
        ? {
            code: 1,
            stdout: "",
            stderr: "Resource not accessible by integration",
          }
        : g.exec(cmd, args);
    await expect(
      arm({ exec, repo: REPO, log: logs().log, wait: noWait }),
    ).rejects.toThrow(/not accessible/);
    const none = fake({ pr: {}, enqueue: null });
    await expect(go(none)).rejects.toThrow(/no queue entry/);
  });
});

describe("off-queue regeneration", () => {
  const parent = "e5ba2ab18bfbb37b7bbcdff6a65a6eb4d14332b0";
  const mainOid = "5a58f984a015203baed749438a2853c59a38ba7d";
  const stale: Fixture = {
    pr: {
      number: 4944,
      title: "chore(main): release 0.517.1",
      oid: "45dca9054479a353a6e37deb2f33fbf97c5d80ee",
    },
    parent,
    mainOid,
    changes: [
      { sha: mainOid, message: "fix(mcp): guide unattended writers (#4929)" },
    ],
    versions: { main: "0.517.0", head: "0.517.1" },
    tags: ["v0.517.0"],
    files: {
      manifest: '{".":"0.517.1"}',
      changelog: "## [0.517.1](x)\n* serializer (#4937)",
    },
  };
  const edit = (g: ReturnType<typeof fake>) =>
    canEdit({ exec: g.exec, repo: REPO, wait: noWait });
  it("fences stale main pushes under the release write lock", () => {
    for (const pr of [stale.pr, undefined]) {
      const o = { exec: fake({ ...stale, pr }).exec, repo: REPO, wait: noWait };
      expect(canEdit(o, NEW_SHA)).toBe(false);
      expect(canEdit(o, mainOid)).toBe(true);
    }
  });
  it("#4944: defer during the queue, regenerate on exit, wait for the fresh head's own CI", async () => {
    const queued = fake({ ...stale, pr: { ...stale.pr, queued: true } });
    expect(edit(queued)).toBe(false);
    expect(await go(queued)).toEqual({ action: "already", pr: 4944 });
    expect(queued.calls.every((c) => c[2] === "graphql")).toBe(true);
    const left = fake(stale);
    expect(edit(left)).toBe(true);
    expect((await planStep({ exec: left.exec, repo: REPO })).msg).toContain(
      mainOid,
    );
    expect(await go(left)).toEqual({ action: "regenerate", pr: 4944 });
    expect(left.calls.at(-1)).toContain("number=4944");
    expect(enqueues(left)).toEqual([]);
    const refreshed = {
      ...stale,
      pr: { ...stale.pr, oid: NEW_SHA },
      parent: mainOid,
      files: {
        ...stale.files,
        changelog: `${stale.files?.changelog}\n* writers (#4929)`,
      },
    };
    const pending = fake({
      ...refreshed,
      checks: allGreen().map((c) => ({ ...c, head_sha: stale.pr?.oid })),
    });
    expect((await go(pending)).action).toBe("untested");
    expect(enqueues(pending)).toEqual([]);
    const green = fake(refreshed);
    expect((await go(green)).action).toBe("enqueued");
    expect(enqueues(green)[0].oid).toBe(NEW_SHA);
  });
  it("defer on a change to main, the head, or queue membership between checks", async () => {
    for (const delta of [
      { queuedNow: true },
      { mainNow: NEW_SHA },
      { headNow: NEW_SHA },
    ]) {
      for (const fixture of [stale, { pr: {} }]) {
        const g = fake({ ...fixture, ...delta });
        expect(["already", "untested"]).toContain((await go(g)).action);
        expect(enqueues(g)).toEqual([]);
      }
    }
  });
  it("refuses a stale PR list that omits a queued release branch", async () => {
    const queue = [{ headRefName: RELEASE_BRANCH, number: 4944 }];
    expect(edit(fake({ queue }))).toBe(false);
    expect(edit(fake({ ...stale, queuedNow: true }))).toBe(false);
    expect(edit(fake({ ...stale, headNow: NEW_SHA }))).toBe(false);
    const g = fake({ ...stale, queue });
    expect(edit(g)).toBe(false);
    expect((await go(g)).action).toBe("already");
  });
  it("a complete docs-only base advance can still queue, a partial range cannot", async () => {
    const docs = fake({
      ...stale,
      changes: [{ sha: mainOid, message: "docs: explain (#4929)" }],
    });
    expect((await go(docs)).action).toBe("enqueued");
    const incomplete = fake({ ...stale, changes: [] });
    await expect(go(incomplete)).rejects.toThrow(/full release base range/);
    expect(enqueues(incomplete)).toHaveLength(0);
  });
  it("does not interpret missing GraphQL state as no PR, or approve an edit", async () => {
    for (const stdout of ["", "{}", '{"data":{"repository":null}}']) {
      const exec: Exec = () => ({ code: 0, stdout, stderr: "" });
      expect(() => canEdit({ exec, repo: REPO })).toThrow();
      await expect(planStep({ exec, repo: REPO })).rejects.toThrow();
    }
  });
  it("distinguishes an empty file from an exhausted read, and retries a transient one", async () => {
    const empty = fake({ pr: {}, files: { manifest: "" } });
    await expect(go(empty)).rejects.toThrow(
      /no version readable from .release-please-manifest/,
    );
    expect(enqueues(empty)).toHaveLength(0);
    for (const failures of [1, 4]) {
      const g = fake({ pr: {} });
      let attempts = 0;
      const waits: number[] = [];
      const exec: Exec = (cmd, args) => {
        if (
          args.some((a) => a.includes("/contents/CHANGELOG.md")) &&
          attempts++ < failures
        )
          return { code: 1, stdout: "", stderr: "HTTP 502" };
        return g.exec(cmd, args);
      };
      const run = arm({
        exec,
        repo: REPO,
        log: logs().log,
        wait: (ms) => waits.push(ms),
      });
      if (failures === 1) {
        expect((await run).action).toBe("enqueued");
        expect(waits.map((ms) => Math.round(ms / 1000) * 1000)).toEqual([1000]);
      } else {
        await expect(run).rejects.toThrow(
          /CHANGELOG.md.*after 4 tries: HTTP 502/,
        );
        expect(waits.map((ms) => Math.round(ms / 1000) * 1000)).toEqual([
          1000, 2000, 4000,
        ]);
        expect(enqueues(g)).toHaveLength(0);
      }
    }
  });
});

describe("arm: what it leaves alone", () => {
  it("does nothing when there is no release PR", async () => {
    const g = fake({});
    expect(await go(g)).toEqual({ action: "none" });
    expect(enqueues(g)).toEqual([]);
  });

  it("never queues a release PR that already landed while GitHub still reads it open (#2379)", async () => {
    const g = fake({
      pr: { number: 2376, state: "SUCCESS" },
      versions: { main: "0.168.0", head: "0.168.0" },
    });
    const l = logs();
    expect(await go(g, l)).toEqual({ action: "landed", pr: 2376 });
    expect(enqueues(g)).toEqual([]);
    expect(l.out.join("\n")).toContain("already landed");
    expect(await willWrite({ exec: g.exec, repo: REPO })).toBe(false);
  });

  it("does not queue a PR whose rollup is not SUCCESS", async () => {
    for (const state of ["PENDING", "FAILURE", "ERROR", "EXPECTED"]) {
      const g = fake({ pr: { state }, queue: codePrs(1) });
      const l = logs();
      expect((await go(g, l)).action).toBe("not-green");
      expect(l.out.join("\n")).toContain(state);
      expect(enqueues(g)).toEqual([]);
    }
  });

  it("leaves a release PR that is already in the queue alone", async () => {
    const g = fake({ pr: { queued: true }, queue: codePrs(3) });
    expect((await go(g)).action).toBe("already");
    expect(enqueues(g)).toEqual([]);
  });

  it("a queue that doesn't exist (null) is no reason to wait", async () => {
    const g = fake({ pr: {}, queue: null });
    expect((await go(g)).action).toBe("enqueued");
  });

  it("willWrite says whether the run would queue the PR, whatever the queue holds", async () => {
    const ww = (f: Fixture) => willWrite({ exec: fake(f).exec, repo: REPO });
    expect(await ww({})).toBe(false);
    expect(await ww({ pr: {} })).toBe(true);
    expect(await ww({ pr: {}, queue: codePrs(4) })).toBe(true);
    expect(await ww({ pr: {}, checks: [] })).toBe(false);
    expect(await ww({ pr: { state: "PENDING" } })).toBe(false);
    expect(await ww({ pr: { queued: true } })).toBe(false);
  });

  it("the read is an error when graphql fails", async () => {
    const exec: Exec = () => ({ code: 1, stdout: "", stderr: "bad token" });
    await expect(
      arm({ exec, repo: REPO, log: logs().log, wait: noWait }),
    ).rejects.toThrow(/bad token/);
  });

  it("has no drain wait or cap left in the code", () => {
    const src = readFileSync(
      fileURLToPath(new URL("./release-cadence.ts", import.meta.url)),
      "utf8",
    );
    expect(src).not.toMatch(/DRAIN_CAP|capMs|waiting for the queue to drain/);
    expect(src).not.toContain("--auto");
  });
});

describe("blocker", () => {
  const run = (f: Fixture) => {
    const g = fake(f);
    const l = logs();
    return blocker({
      wait: noWait,
      exec: g.exec,
      repo: REPO,
      now: () => NOW,
      log: l.log,
    }).then((r) => ({ r, g, l }));
  };
  const body = (c: string[]) => c[c.indexOf("--body") + 1] as string;
  const title = (c: string[]) => c[c.indexOf("--title") + 1] as string;

  it("opens one blocker issue naming the failing checks with links when the rollup is FAILURE", async () => {
    const { r, g } = await run({
      pr: {
        state: "FAILURE",
        contexts: [
          {
            __typename: "CheckRun",
            name: "test",
            conclusion: "FAILURE",
            detailsUrl: "https://ci/test",
          },
          {
            __typename: "CheckRun",
            name: "lint",
            conclusion: "SUCCESS",
            detailsUrl: "https://ci/lint",
          },
          {
            __typename: "StatusContext",
            context: "legacy",
            state: "ERROR",
            targetUrl: "https://ci/legacy",
          },
        ],
      },
    });
    expect(r).toEqual({ action: "opened" });
    const [create] = g.wrote("issue create");
    expect(create).toBeDefined();
    expect(title(create as string[])).toMatch(/^Release blocked: /);
    expect(title(create as string[])).toContain("failing checks");
    expect(create).toContain("--label");
    expect(create?.[create.indexOf("--label") + 1]).toBe("blocker");
    const b = body(create as string[]);
    expect(b).toContain("[test](https://ci/test)");
    expect(b).toContain("[legacy](https://ci/legacy)");
    expect(b).not.toContain("lint");
    expect(g.wrote("label create").length).toBe(1);
  });

  it("opens an issue when the PR is older than 24 hours, even if the checks pass", async () => {
    const { r, g } = await run({ pr: { createdAt: hoursAgo(25) } });
    expect(r.action).toBe("opened");
    expect(title(g.wrote("issue create")[0] as string[])).toContain("24 hours");
  });

  it("opens nothing for a young, green PR", async () => {
    const { r, g } = await run({ pr: { createdAt: hoursAgo(23) } });
    expect(r.action).toBe("none");
    expect(g.wrote("issue create")).toEqual([]);
  });

  it("refreshes the existing issue (found by label and title prefix) instead of opening a second", async () => {
    const { r, g } = await run({
      pr: {
        state: "FAILURE",
        contexts: [
          {
            __typename: "CheckRun",
            name: "e2e",
            conclusion: "FAILURE",
            detailsUrl: "https://ci/e2e",
          },
        ],
      },
      issues: [
        {
          number: 7,
          title: "Release blocked: release PR #301 is over 24 hours old",
          createdAt: hoursAgo(30),
        },
        {
          number: 8,
          title: "Release v0.5.0 not live: healthz",
          createdAt: hoursAgo(5),
        },
      ],
    });
    expect(r).toEqual({ action: "refreshed", issue: 7 });
    expect(g.wrote("issue create")).toEqual([]);
    const [edit] = g.wrote("issue edit");
    expect(edit?.[3]).toBe("7");
    expect(body(edit as string[])).toContain("[e2e](https://ci/e2e)");
  });

  it("does not edit the issue when title and body are unchanged", async () => {
    const f: Fixture = { pr: { createdAt: hoursAgo(25) } };
    const first = await run(f);
    const create = first.g.wrote("issue create")[0] as string[];
    const { r, g } = await run({
      ...f,
      issues: [
        {
          number: 7,
          title: title(create),
          body: body(create),
          createdAt: hoursAgo(1),
        },
      ],
    });
    expect(r).toEqual({ action: "none" });
    expect(g.wrote("issue edit")).toEqual([]);
  });

  it("looks issues up by the blocker label", async () => {
    const { g } = await run({ pr: { state: "FAILURE" } });
    const list = g.wrote("issue list")[0] ?? [];
    expect(list).toContain("--label");
    expect(list[list.indexOf("--label") + 1]).toBe("blocker");
  });

  it("closes the issue with a comment when no release PR is open and a newer release shipped", async () => {
    const { r, g } = await run({
      issues: [
        {
          number: 7,
          title: "Release blocked: checks failing",
          createdAt: hoursAgo(30),
        },
      ],
      release: { tag_name: "v0.6.0", published_at: hoursAgo(2) },
    });
    expect(r).toEqual({ action: "closed", issues: [7] });
    const [close] = g.wrote("issue close");
    expect(close?.[3]).toBe("7");
    expect(close?.[close.indexOf("--comment") + 1]).toContain("v0.6.0");
  });

  it("keeps the issue open when the latest release is older than the issue", async () => {
    const { r, g } = await run({
      issues: [
        { number: 7, title: "Release blocked: x", createdAt: hoursAgo(3) },
      ],
      release: { tag_name: "v0.5.0", published_at: hoursAgo(50) },
    });
    expect(r.action).toBe("none");
    expect(g.wrote("issue close")).toEqual([]);
  });

  it("closes an older blocker on every run, even while a new release PR is open and healthy", async () => {
    const { r, g } = await run({
      pr: { createdAt: hoursAgo(1) },
      issues: [
        { number: 7, title: "Release blocked: x", createdAt: hoursAgo(30) },
      ],
      release: { tag_name: "v0.6.0", published_at: hoursAgo(2) },
    });
    expect(r).toEqual({ action: "closed", issues: [7] });
    const [close] = g.wrote("issue close");
    expect(close?.[close.indexOf("--comment") + 1]).toContain("v0.6.0");
  });

  it("does not refresh an issue it just closed, and leaves one opened after the release", async () => {
    const { g } = await run({
      pr: { state: "FAILURE" },
      issues: [
        { number: 7, title: "Release blocked: x", createdAt: hoursAgo(30) },
        { number: 8, title: "Release blocked: y", createdAt: hoursAgo(1) },
      ],
      release: { tag_name: "v0.6.0", published_at: hoursAgo(2) },
    });
    expect(g.wrote("issue close").map((c) => c[3])).toEqual(["7"]);
    expect(g.wrote("issue edit").map((c) => c[3])).toEqual(["8"]);
  });

  it("never touches issues whose title lacks the prefix", async () => {
    const { g } = await run({
      issues: [
        {
          number: 9,
          title: "Release v0.5.0 not live: healthz",
          createdAt: hoursAgo(30),
        },
      ],
      release: { tag_name: "v0.6.0", published_at: hoursAgo(2) },
    });
    expect(g.wrote("issue close")).toEqual([]);
  });

  it("no release at all (404) leaves issues alone", async () => {
    const { r } = await run({
      issues: [
        { number: 7, title: "Release blocked: x", createdAt: hoursAgo(30) },
      ],
      release: null,
    });
    expect(r.action).toBe("none");
  });
});

describe("superseded cancelled check runs (#3391 replay)", () => {
  const SHA_3391 = "eb4bea3aa0d8a3d5021cb9a4feb31a73ef4a60d0";
  const rulesWithTitle = [
    {
      type: "required_status_checks",
      parameters: {
        required_status_checks: [...REQUIRED_CHECKS, "pr-title"].map(
          (context) => ({ context, integration_id: ACTIONS_APP_ID }),
        ),
      },
    },
  ];
  const WF_CI = "W_kwDOVOZbPs4XKCdu";
  const WF_TITLE = "W_kwDOVOZbPs4Z3yC3";
  const suiteFor = (workflowId: string | null) => ({
    app: { databaseId: ACTIONS_APP_ID },
    workflowRun: workflowId ? { workflow: { id: workflowId } } : null,
  });
  const ctxRun = (
    name: string,
    o: Partial<Ctx> & { databaseId: number },
  ): Ctx => ({
    __typename: "CheckRun",
    name,
    status: "COMPLETED",
    conclusion: "SUCCESS",
    startedAt: "2026-11-28T23:24:44Z",
    completedAt: "2026-11-28T23:25:12Z",
    detailsUrl: `https://github.com/${REPO}/actions/runs/46201445182/job/${o.databaseId}`,
    checkSuite: suiteFor(WF_CI),
    ...o,
  });
  const greenRequiredContexts: Ctx[] = REQUIRED_CHECKS.map((name, k) =>
    ctxRun(name, { databaseId: 141154398000 + k }),
  );
  const cancelledTitle = ctxRun("pr-title", {
    databaseId: 141154320137,
    conclusion: "CANCELLED",
    startedAt: "2026-11-28T23:24:23Z",
    completedAt: "2026-11-28T23:24:24Z",
    detailsUrl: `https://github.com/${REPO}/actions/runs/46201445176/job/141154320137`,
    checkSuite: suiteFor(WF_TITLE),
  });
  const passedTitle = ctxRun("pr-title", {
    databaseId: 141154324250,
    conclusion: "SUCCESS",
    startedAt: "2026-11-28T23:24:26Z",
    completedAt: "2026-11-28T23:24:34Z",
    detailsUrl: `https://github.com/${REPO}/actions/runs/46201445694/job/141154324250`,
    checkSuite: suiteFor(WF_TITLE),
  });
  const f3391: Fixture = {
    pr: {
      number: 3391,
      title: "chore(main): release 0.279.0",
      oid: SHA_3391,
      state: "FAILURE",
      contexts: [cancelledTitle, ...greenRequiredContexts, passedTitle],
    },
    rules: rulesWithTitle,
    checks: [
      ...allGreen(),
      check("pr-title", { id: 141154320137, conclusion: "cancelled" }),
      check("pr-title", { id: 141154324250, conclusion: "success" }),
    ],
    versions: { main: "0.278.1", head: "0.279.0" },
    files: {
      manifest: JSON.stringify({ ".": "0.279.0" }),
      changelog: "# Changelog\n\n## [0.279.0](https://x) (2026-11-28)\n",
    },
    tags: ["v0.278.1"],
  };

  it("queues #3391 when the only non-success context is a superseded cancelled pr-title run, and opens no blocker", async () => {
    for (const contexts of [
      [cancelledTitle, ...greenRequiredContexts, passedTitle],
      [passedTitle, ...greenRequiredContexts, cancelledTitle],
    ]) {
      const f: Fixture = { ...f3391, pr: { ...f3391.pr, contexts } };
      const p = await planStep({ exec: fake(f).exec, repo: REPO });
      expect(p).toEqual({
        write: true,
        msg: "queueing release PR #3391",
        refused: [],
      });

      const g = fake(f);
      expect(await go(g)).toEqual({ action: "enqueued", pr: 3391 });
      expect(enqueues(g)).toHaveLength(1);
      expect(enqueues(g)[0]?.oid).toBe(SHA_3391);

      const bg = fake(f);
      const br = await blocker({
        wait: noWait,
        exec: bg.exec,
        repo: REPO,
        now: () => NOW,
        log: logs().log,
      });
      expect(br).toEqual({ action: "none" });
      expect(bg.wrote("issue create")).toEqual([]);
    }
  });

  it("still blocks and reports current failures (and excludes superseded cancellations from the blocker body)", async () => {
    // Real failure on e2e alongside superseded cancelled pr-title.
    const realFail: Fixture = {
      ...f3391,
      pr: {
        ...f3391.pr,
        contexts: [
          cancelledTitle,
          passedTitle,
          ...greenRequiredContexts.filter((c) => c.name !== "e2e"),
          ctxRun("e2e", {
            databaseId: 141154530494,
            conclusion: "FAILURE",
            detailsUrl: "https://ci/e2e-fail",
          }),
        ],
      },
      checks: [
        ...REQUIRED_CHECKS.filter((n) => n !== "e2e").map((n) => check(n)),
        check("e2e", { id: 141154530494, conclusion: "failure" }),
        check("pr-title", { id: 141154320137, conclusion: "cancelled" }),
        check("pr-title", { id: 141154324250, conclusion: "success" }),
      ],
    };
    const g = fake(realFail);
    expect(await go(g)).toEqual({
      action: "not-green",
      pr: 3391,
      state: "FAILURE",
    });
    expect(enqueues(g)).toEqual([]);

    const bg = fake(realFail);
    expect(
      await blocker({
        wait: noWait,
        exec: bg.exec,
        repo: REPO,
        now: () => NOW,
        log: logs().log,
      }),
    ).toEqual({ action: "opened" });
    const create = bg.wrote("issue create")[0] as string[];
    const body = create[create.indexOf("--body") + 1] as string;
    expect(body).toContain("[e2e](https://ci/e2e-fail)");
    expect(body).not.toContain("pr-title");

    // Newer pr-title cancelled after an older green pr-title still blocks.
    const newerCancelled: Fixture = {
      ...f3391,
      pr: {
        ...f3391.pr,
        contexts: [
          ctxRun("pr-title", {
            databaseId: 141154320137,
            conclusion: "SUCCESS",
            checkSuite: suiteFor(WF_TITLE),
          }),
          ctxRun("pr-title", {
            databaseId: 141154324250,
            conclusion: "CANCELLED",
            detailsUrl: "https://ci/pr-title-cancelled-newer",
            checkSuite: suiteFor(WF_TITLE),
          }),
          ...greenRequiredContexts,
        ],
      },
    };
    expect(await go(fake(newerCancelled))).toEqual({
      action: "not-green",
      pr: 3391,
      state: "FAILURE",
    });
    const bg2 = fake(newerCancelled);
    expect(
      await blocker({
        wait: noWait,
        exec: bg2.exec,
        repo: REPO,
        now: () => NOW,
        log: logs().log,
      }),
    ).toEqual({ action: "opened" });
    const create2 = bg2.wrote("issue create")[0] as string[];
    expect(create2[create2.indexOf("--body") + 1]).toContain(
      "[pr-title](https://ci/pr-title-cancelled-newer)",
    );
  });

  it("treats a pending replacement or other in-progress check as PENDING (never queues and never opens a failing-checks blocker)", async () => {
    for (const contexts of [
      // Replacement pr-title still running
      [
        cancelledTitle,
        ctxRun("pr-title", {
          databaseId: 141154324250,
          status: "IN_PROGRESS",
          conclusion: undefined,
          checkSuite: suiteFor(WF_TITLE),
        }),
        ...greenRequiredContexts,
      ],
      // pr-title succeeded, but lint is still queued
      [
        cancelledTitle,
        passedTitle,
        ...greenRequiredContexts.filter((c) => c.name !== "lint"),
        ctxRun("lint", {
          databaseId: 141154398999,
          status: "QUEUED",
          conclusion: undefined,
        }),
      ],
    ]) {
      const f: Fixture = { ...f3391, pr: { ...f3391.pr, contexts } };
      const g = fake(f);
      expect(await go(g)).toEqual({
        action: "not-green",
        pr: 3391,
        state: "PENDING",
      });
      expect(enqueues(g)).toEqual([]);

      const bg = fake(f);
      expect(
        await blocker({
          wait: noWait,
          exec: bg.exec,
          repo: REPO,
          now: () => NOW,
          log: logs().log,
        }),
      ).toEqual({ action: "none" });
      expect(bg.wrote("issue create")).toEqual([]);
    }
  });

  it("enforces app and SHA identity: another app cannot supersede GitHub Actions, and wrong SHA on REST check-runs still blocks", async () => {
    const spoofedApp: Fixture = {
      ...f3391,
      pr: {
        ...f3391.pr,
        contexts: [
          cancelledTitle,
          ctxRun("pr-title", {
            databaseId: 141154324250,
            conclusion: "SUCCESS",
            checkSuite: { app: { databaseId: 999 } },
          }),
          ...greenRequiredContexts,
        ],
      },
    };
    expect(await go(fake(spoofedApp))).toEqual({
      action: "not-green",
      pr: 3391,
      state: "FAILURE",
    });
    const bg = fake(spoofedApp);
    expect(
      await blocker({
        wait: noWait,
        exec: bg.exec,
        repo: REPO,
        now: () => NOW,
        log: logs().log,
      }),
    ).toEqual({ action: "opened" });

    // Missing app identity fails closed: two CheckRuns with null app never supersede each other.
    const unknownApp: Fixture = {
      ...f3391,
      pr: {
        ...f3391.pr,
        contexts: [
          ctxRun("pr-title", {
            databaseId: 141154320137,
            conclusion: "CANCELLED",
            checkSuite: { app: null },
          }),
          ctxRun("pr-title", {
            databaseId: 141154324250,
            conclusion: "SUCCESS",
            checkSuite: { app: null },
          }),
          ...greenRequiredContexts,
        ],
      },
    };
    expect(await go(fake(unknownApp))).toEqual({
      action: "not-green",
      pr: 3391,
      state: "FAILURE",
    });

    // Even when GraphQL contexts pass, REST check-runs on wrong SHA still fails ciProblems.
    const wrongSha: Fixture = {
      ...f3391,
      checks: [
        ...allGreen(),
        check("pr-title", {
          id: 141154324250,
          conclusion: "success",
          head_sha: NEW_SHA,
        }),
      ],
    };
    const g = fake(wrongSha);
    const l = logs();
    expect(await go(g, l)).toEqual({ action: "untested", pr: 3391 });
    expect(l.out.join("\n")).toContain("pr-title has not reported");
    expect(enqueues(g)).toEqual([]);
  });

  it("fails closed when GraphQL contexts are truncated (hasNextPage: true)", async () => {
    const truncated: Fixture = {
      ...f3391,
      pr: { ...f3391.pr, contextsTruncated: true },
    };
    expect(await go(fake(truncated))).toEqual({
      action: "not-green",
      pr: 3391,
      state: "FAILURE",
    });
    const bg = fake(truncated);
    expect(
      await blocker({
        wait: noWait,
        exec: bg.exec,
        repo: REPO,
        now: () => NOW,
        log: logs().log,
      }),
    ).toEqual({ action: "opened" });
  });

  it("preserves GitHub's ERROR or FAILURE aggregate when no captured context shows a superseded negative result", async () => {
    for (const state of ["ERROR", "FAILURE"] as const) {
      const unexplained: Fixture = {
        ...f3391,
        pr: {
          ...f3391.pr,
          state,
          contexts: [...greenRequiredContexts, passedTitle],
        },
        checks: [
          ...allGreen(),
          check("pr-title", { id: 141154324250, conclusion: "success" }),
        ],
      };
      const g = fake(unexplained);
      expect(await go(g)).toEqual({
        action: "not-green",
        pr: 3391,
        state,
      });
      expect(enqueues(g)).toEqual([]);

      const bg = fake(unexplained);
      expect(
        await blocker({
          wait: noWait,
          exec: bg.exec,
          repo: REPO,
          now: () => NOW,
          log: logs().log,
        }),
      ).toEqual({ action: "opened" });
    }

    // A superseded CANCELLED CheckRun cannot explain an ERROR aggregate.
    const errorWithCancelled: Fixture = {
      ...f3391,
      pr: { ...f3391.pr, state: "ERROR" },
    };
    expect(await go(fake(errorWithCancelled))).toEqual({
      action: "not-green",
      pr: 3391,
      state: "ERROR",
    });
  });

  it("requires same Actions workflow identity so a green job in workflow B never supersedes a failure in workflow A, and fails closed when workflow identity is unavailable", async () => {
    const twoWorkflows: Fixture = {
      ...f3391,
      pr: {
        ...f3391.pr,
        contexts: [
          ...greenRequiredContexts.filter((c) => c.name !== "lint"),
          ctxRun("lint", {
            databaseId: 141154398385,
            conclusion: "FAILURE",
            detailsUrl: "https://ci/workflow-a-lint-fail",
            checkSuite: suiteFor(WF_CI),
          }),
          ctxRun("lint", {
            databaseId: 141154399999,
            conclusion: "SUCCESS",
            detailsUrl: "https://ci/workflow-b-lint-pass",
            checkSuite: suiteFor("W_other_workflow"),
          }),
          passedTitle,
        ],
      },
    };
    const g = fake(twoWorkflows);
    expect(await go(g)).toEqual({
      action: "not-green",
      pr: 3391,
      state: "FAILURE",
    });
    expect(enqueues(g)).toEqual([]);

    const bg = fake(twoWorkflows);
    expect(
      await blocker({
        wait: noWait,
        exec: bg.exec,
        repo: REPO,
        now: () => NOW,
        log: logs().log,
      }),
    ).toEqual({ action: "opened" });
    const create = bg.wrote("issue create")[0] as string[];
    expect(create[create.indexOf("--body") + 1]).toContain(
      "[lint](https://ci/workflow-a-lint-fail)",
    );

    // Missing workflow identity on an Actions run fails closed (never supersedes).
    for (const contexts of [
      [
        { ...cancelledTitle, checkSuite: suiteFor(null) },
        passedTitle,
        ...greenRequiredContexts,
      ],
      [
        cancelledTitle,
        { ...passedTitle, checkSuite: suiteFor(null) },
        ...greenRequiredContexts,
      ],
    ]) {
      const missingWf: Fixture = {
        ...f3391,
        pr: { ...f3391.pr, contexts },
      };
      expect(await go(fake(missingWf))).toEqual({
        action: "not-green",
        pr: 3391,
        state: "FAILURE",
      });
      const bwf = fake(missingWf);
      expect(
        await blocker({
          wait: noWait,
          exec: bwf.exec,
          repo: REPO,
          now: () => NOW,
          log: logs().log,
        }),
      ).toEqual({ action: "opened" });
    }
  });

  it("keeps the independent 24h blocker alert firing when checks only had a superseded cancellation", async () => {
    const stale: Fixture = {
      ...f3391,
      pr: { ...f3391.pr, createdAt: hoursAgo(25) },
    };
    const bg = fake(stale);
    expect(
      await blocker({
        wait: noWait,
        exec: bg.exec,
        repo: REPO,
        now: () => NOW,
        log: logs().log,
      }),
    ).toEqual({ action: "opened" });
    const create = bg.wrote("issue create")[0] as string[];
    const t = create[create.indexOf("--title") + 1] as string;
    const b = create[create.indexOf("--body") + 1] as string;
    expect(t).toContain("over 24 hours");
    expect(t).not.toContain("failing checks");
    expect(b).not.toContain("pr-title");
  });
});

describe("release branch writes", () => {
  it("serialize release-please with cadence and drop no pending release run", () => {
    for (const [file, job] of [
      ["release-please", "release-please"],
      ["release-cadence", "cadence"],
    ]) {
      const path = new URL(
        `../../.github/workflows/${file}.yml`,
        import.meta.url,
      );
      expect(parse(readFileSync(path, "utf8")).jobs[job].concurrency).toEqual({
        group: "release-please",
        "cancel-in-progress": false,
        queue: "max",
      });
    }
  });
});
