import { expect, it } from "vitest";
import { makeApi, makeWrangler } from "../src/cf.ts";
import { run } from "../src/index.ts";
import { uploadMaintenanceProof } from "../src/upload-maintenance-proof.ts";
import { ROOT } from "./fakes.ts";
import { HOSTS, world } from "./world.ts";

const code =
  "cron_daily_report maintenance_statement_budget_exhausted invalid_maintenance_request maintenance()";
const setup = async (over = {}) => {
  const options = { stableBundle: code, ...over };
  const w = world(options);
  expect(await run(HOSTS, w.deps, ROOT)).toBe(0);
  w.lines.length = 0;
  return { w, options };
};
const proof = async (w: ReturnType<typeof world>, capable = true) => {
  const state = w.state();
  const wrangler = makeWrangler(w.deps, ROOT, () => state.accountId);
  return uploadMaintenanceProof({
    fs: w.deps.fs!,
    root: ROOT,
    wrangler,
    api: makeApi(w.deps, wrangler),
    state,
    name: state.name!,
    accountId: state.accountId!,
    compatible: state.workerVersion!,
    capable,
  });
};
it("staging-only capability refuses without a serving or database mutation", async () => {
  const { w } = await setup();
  const before = w.ops.length;
  expect(await proof(w, false)).toMatch(/staging-only/);
  expect(w.ops.length).toBe(before);
});
it("integrated exact local bundle plus existing 100% serving version has a valid proof", async () => {
  const { w } = await setup();
  expect(await proof(w)).toBeNull();
});
it("missing existing binding refuses even when local artifact and version match", async () => {
  const { w } = await setup({ dropDirectorySync: true });
  expect(await proof(w)).toMatch(/missing.*DIRECTORY_SYNC/);
});
it("old method-less bundle refuses despite a matching saved fingerprint", async () => {
  const { w } = await setup({ stableBundle: "old-stage-only-worker" });
  expect(await proof(w)).toMatch(/scheduler\/method\/manifest/);
});
it("changed local bundle refuses, never substituting the capability constant for artifact identity", async () => {
  const { w, options } = await setup();
  options.stableBundle += " changed";
  expect(await proof(w)).toMatch(/does not match/);
});
it("mixed serving versions refuse before protocol activation", async () => {
  const { w } = await setup({ splitDeployment: true });
  await expect(proof(w)).rejects.toThrow(/split/);
});
it("the full activation command still requires the serving-version and drain epoch attestation", async () => {
  const { w } = await setup();
  expect(await run([...HOSTS, "--activate-upload-staging"], w.deps, ROOT)).toBe(
    2,
  );
  const entry = w.lines
    .map((x) => JSON.parse(x))
    .filter((x) => x.step === "upload_activation")
    .at(-1);
  const epoch = entry.data.epoch;
  expect(
    await run(
      [
        ...HOSTS,
        "--activate-upload-staging",
        "--upload-drain-epoch",
        epoch,
        "--upload-drained",
        "--upload-compatible-version",
        w.state().workerVersion!,
      ],
      w.deps,
      ROOT,
    ),
  ).toBe(0);
});
it("a serving version change during the local artifact proof requires fresh attestation", async () => {
  const { w } = await setup();
  const state = w.state();
  const wrangler = makeWrangler(w.deps, ROOT, () => state.accountId);
  const raw = makeApi(w.deps, wrangler);
  let n = 0;
  const api: typeof raw = Object.assign(
    async <T>(method: string, path: string, body?: unknown) => {
      if (path.endsWith("/deployments") && ++n === 2)
        return {
          deployments: [
            {
              versions: [
                { version_id: "newer-serving-version", percentage: 100 },
              ],
            },
          ],
        } as T;
      return raw<T>(method, path, body);
    },
    { all: raw.all },
  );
  expect(
    await uploadMaintenanceProof({
      fs: w.deps.fs!,
      root: ROOT,
      wrangler,
      api,
      state,
      name: state.name!,
      accountId: state.accountId!,
      compatible: state.workerVersion!,
    }),
  ).toMatch(/changed during/);
});
