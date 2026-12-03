import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { run } from "../src/index.ts";
import { ROOT } from "./fakes.ts";
import { HOSTS, world } from "./world.ts";

type W = ReturnType<typeof world>;
type Opts = NonNullable<Parameters<typeof world>[0]>;
const PKG = join(ROOT, "package.json");
const line = (w: W, s: string) =>
  w.lines.map((l) => JSON.parse(l)).find((j) => j.step === s);
const deploys = (w: W) => w.ops.filter((o) => o === "deploy").length;
const installed = async (o: Opts = {}) => {
  const opts: Opts = {
    stableBundle:
      "bundle-v1 cron_daily_report maintenance_statement_budget_exhausted invalid_maintenance_request maintenance()",
    ...o,
  };
  const w = world(opts);
  expect(await run(HOSTS, w.deps, ROOT)).toBe(0);
  w.lines.length = 0;
  w.ops.length = 0;
  return { w, opts };
};

const activation = "--activate-upload-staging";
const epochOf = (w: W) => {
  const report = [...w.lines]
    .reverse()
    .map((entry) => JSON.parse(entry))
    .find((entry) => entry.step === "upload_activation");
  if (typeof report?.data?.epoch !== "string")
    throw new Error("Missing activation epoch");
  return report.data.epoch as string;
};
const activate = (w: W, epoch: string, recovery = false) =>
  run(
    [
      ...HOSTS,
      activation,
      "--upload-drain-epoch",
      epoch,
      "--upload-drained",
      "--upload-compatible-version",
      w.state().workerVersion ?? "",
      ...(recovery ? ["--recover-upload-rollback"] : []),
    ],
    w.deps,
    ROOT,
  );

async function withRollback(o: Opts = {}) {
  const { w } = await installed(o);
  w.files.set(
    PKG,
    JSON.stringify({ name: "open-artifacts", version: "0.1.1" }),
  );
  expect(await run(HOSTS, w.deps, ROOT)).toBe(0);
  expect(await run([...HOSTS, activation], w.deps, ROOT)).toBe(2);
  return w;
}

describe("upload activation and remote rollback", () => {
  it("blocks activation during rollback and invalidates an earlier proof after release", async () => {
    let entered!: () => void;
    let resume!: () => void;
    const enteredRemote = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const resumeRemote = new Promise<void>((resolve) => {
      resume = resolve;
    });
    const w = await withRollback({
      onRollback: async () => {
        entered();
        await resumeRemote;
      },
    });
    const before = epochOf(w);
    const rollback = run([...HOSTS, "--rollback"], w.deps, ROOT);
    try {
      await Promise.race([
        enteredRemote,
        rollback.then(() => {
          throw new Error("Missing remote rollback");
        }),
      ]);
      expect(await activate(w, before)).toBe(2);
      expect(await run([...HOSTS, activation], w.deps, ROOT)).toBe(2);
      const busy = epochOf(w);
      expect(busy).toMatch(/^busy:/);
      expect(await activate(w, busy)).toBe(1);
    } finally {
      resume();
    }
    expect(await rollback).toBe(0);
    expect(await activate(w, before)).toBe(2);
    expect(await run([...HOSTS, activation], w.deps, ROOT)).toBe(2);
    // Rollback cleared the recorded bundle fingerprint. A fresh compatible
    // setup build must be recorded before an activation proof is accepted.
    expect(await activate(w, epochOf(w))).toBe(2);
    expect(await run(HOSTS, w.deps, ROOT)).toBe(0);
    expect(await run([...HOSTS, activation], w.deps, ROOT)).toBe(2);
    expect(await activate(w, epochOf(w))).toBe(0);
  });

  it("allows winning activation to stop rollback before its remote mutation", async () => {
    let enter!: () => void;
    let resume!: () => void;
    const enteredClaim = new Promise<void>((resolve) => {
      enter = resolve;
    });
    const resumeClaim = new Promise<void>((resolve) => {
      resume = resolve;
    });
    const w = await withRollback({
      beforeRollbackClaim: async () => {
        enter();
        await resumeClaim;
      },
    });
    const proof = epochOf(w);
    const rollback = run([...HOSTS, "--rollback"], w.deps, ROOT);
    try {
      await Promise.race([
        enteredClaim,
        rollback.then(() => {
          throw new Error("Missing claim gate");
        }),
      ]);
      expect(await activate(w, proof)).toBe(0);
    } finally {
      resume();
    }
    expect(await rollback).toBe(2);
    expect(w.ops.some((op) => op.startsWith("rollback"))).toBe(false);
  });

  it("treats an activation with a lost acknowledgement as active on retry", async () => {
    const w = await withRollback({ loseActivationReply: true });
    expect(await activate(w, epochOf(w))).toBe(1);
    expect(await run([...HOSTS, activation], w.deps, ROOT)).toBe(0);
    expect(await run([...HOSTS, "--rollback"], w.deps, ROOT)).toBe(2);
    expect(w.ops.some((op) => op.startsWith("rollback"))).toBe(false);
  });

  it("retains an ambiguous remote rollback until recovery with the exact epoch", async () => {
    const w = await withRollback({ rollbackFails: "lost remote reply" });
    expect(await run([...HOSTS, "--rollback"], w.deps, ROOT)).toBe(1);
    expect(await run([...HOSTS, "--rollback"], w.deps, ROOT)).toBe(2);
    expect(await run([...HOSTS, activation], w.deps, ROOT)).toBe(2);
    const busy = epochOf(w);
    expect(busy).toMatch(/^busy:/);
    expect(await activate(w, busy)).toBe(1);
    expect(
      await run(
        [
          ...HOSTS,
          "--recover-upload-rollback",
          "--upload-drain-epoch",
          busy,
          "--upload-drained",
          "--upload-compatible-version",
          w.state().workerVersion ?? "",
        ],
        w.deps,
        ROOT,
      ),
    ).toBe(0);
    expect(await activate(w, busy, true)).toBe(2);
    w.lines.length = 0;
    expect(await run([...HOSTS, activation], w.deps, ROOT)).toBe(2);
    expect(epochOf(w)).toBe(busy.replace("busy:", "idle:"));
    expect(await activate(w, epochOf(w))).toBe(0);
  });
});

describe("#25: an identical deploy is skipped", () => {
  it("a rerun with the same config, version and bundle skips wrangler deploy (status skipped) but still migrates", async () => {
    const { w } = await installed();
    const before = w.state();
    expect(before.deployHash).toMatch(/^[0-9a-f]{64}$/);
    expect(await run(HOSTS, w.deps, ROOT)).toBe(0);
    expect(deploys(w)).toBe(0);
    expect(w.ops).toContain("migrate open-artifacts");
    const l = line(w, "deploy");
    expect(l.status).toBe("skipped");
    expect(l.message).toContain("already deployed 0.1.0");
    expect(l.data.deploySkipped).toBe(true);
    expect(w.state().workerVersion).toBe(before.workerVersion);
    expect(w.state().previousWorkerVersion).toBe(before.previousWorkerVersion);
  });

  it("--upgrade with the same version and config is a no-op deploy", async () => {
    const { w } = await installed();
    expect(await run([...HOSTS, "--upgrade"], w.deps, ROOT)).toBe(0);
    expect(deploys(w)).toBe(0);
    expect(w.ops).toContain("migrate open-artifacts");
  });

  it("the hash covers the real built bundle: a changed dry-run output deploys again", async () => {
    const { w, opts } = await installed();
    // @oa/shared, dependencies and the lockfile are all inside the bundle, so any change shows here
    const w2 = world({
      ...opts,
      stableBundle: "bundle-v2",
      files: Object.fromEntries(w.files),
    });
    expect(await run(HOSTS, w2.deps, ROOT)).toBe(0);
    expect(deploys(w2)).toBe(1);
  });

  it("a changed repo version deploys again", async () => {
    const { w } = await installed();
    w.files.set(
      PKG,
      JSON.stringify({ name: "open-artifacts", version: "0.1.1" }),
    );
    expect(await run(HOSTS, w.deps, ROOT)).toBe(0);
    expect(deploys(w)).toBe(1);
  });

  it("a changed rendered config deploys again", async () => {
    const { w } = await installed();
    expect(await run([...HOSTS, "--plan", "paid"], w.deps, ROOT)).toBe(0);
    expect(deploys(w)).toBe(1);
  });

  it("a live version that isn't the one this install deployed deploys again", async () => {
    const { w } = await installed();
    const path = join(ROOT, ".openartifacts/state.json");
    const s = JSON.parse(w.files.get(path) ?? "{}");
    s.workerVersion = "someone-else";
    w.files.set(path, JSON.stringify(s));
    expect(await run(HOSTS, w.deps, ROOT)).toBe(0);
    expect(deploys(w)).toBe(1);
  });

  it("blocks automatic rollback when a staged upload protocol is active", async () => {
    const { w } = await installed({ uploadProtocol: "2" });
    w.files.set(
      PKG,
      JSON.stringify({ name: "open-artifacts", version: "0.1.1" }),
    );
    expect(await run(HOSTS, w.deps, ROOT)).toBe(0);
    w.ops.length = 0;
    expect(await run([...HOSTS, "--rollback"], w.deps, ROOT)).toBe(2);
    expect(w.ops.some((op) => op.startsWith("rollback"))).toBe(false);
  });

  it("#25: a varying source map and README beside a stable index.js do not stop the skip; a code change still does", async () => {
    const { w, opts } = await installed({ noisyDryRun: true });
    expect(w.state().deployHash).toMatch(/^[0-9a-f]{64}$/);
    expect(await run(HOSTS, w.deps, ROOT)).toBe(0);
    expect(deploys(w)).toBe(0);
    expect(line(w, "deploy").status).toBe("skipped");
    const w2 = world({
      ...opts,
      stableBundle: "bundle-v2",
      files: Object.fromEntries(w.files),
    });
    expect(await run(HOSTS, w2.deps, ROOT)).toBe(0);
    expect(deploys(w2)).toBe(1);
  });

  it("never skips when the dry run fails", async () => {
    const { w } = await installed({ dryRunFails: true });
    expect(w.state().deployHash).toBeUndefined();
    expect(await run(HOSTS, w.deps, ROOT)).toBe(0);
    expect(deploys(w)).toBe(1);
  });

  it("never skips when two builds of the same source differ (non-deterministic bundle)", async () => {
    const { w } = await installed({ stableBundle: undefined });
    expect(w.state().deployHash).toBeUndefined();
    expect(await run(HOSTS, w.deps, ROOT)).toBe(0);
    expect(deploys(w)).toBe(1);
  });

  it("#25: --rollback clears the hash, so the next run deploys", async () => {
    const { w } = await installed();
    // a second real deploy so there is a previous version to roll back to
    w.files.set(
      PKG,
      JSON.stringify({ name: "open-artifacts", version: "0.1.1" }),
    );
    expect(await run(HOSTS, w.deps, ROOT)).toBe(0);
    expect(deploys(w)).toBe(1);
    w.ops.length = 0;
    expect(await run([...HOSTS, "--rollback"], w.deps, ROOT)).toBe(0);
    expect(w.state().deployHash).toBeUndefined();
    w.ops.length = 0;
    expect(await run(HOSTS, w.deps, ROOT)).toBe(0);
    expect(deploys(w)).toBe(1);
  });
});
