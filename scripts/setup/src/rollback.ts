import { parseArgs } from "node:util";
import { UPLOAD_MAINTENANCE_READY } from "../../../apps/server/src/maintenance-capability.ts";
import { type Deps, makeApi, makeWrangler, realFs } from "./cf.ts";
import { readState, writeState } from "./state.ts";
import { NeedInput } from "./step.ts";
import { withTokenFiles } from "./token-files.ts";
import { uploadMaintenanceProof } from "./upload-maintenance-proof.ts";
import {
  claimUploadRollback,
  enableUploadProtocol,
  readUploadProtocol,
  releaseUploadRollback,
} from "./upload-protocol.ts";
import { currentVersion } from "./worker.ts";

const PAT_RE = /oa_pat_[1-9A-HJ-NP-Za-km-z]+/g;

/** --rollback: wrangler rollback to the version the last deploy replaced; touches nothing else. */
export async function rollbackCommand(
  argv: string[],
  deps: Deps,
  root: string,
): Promise<number> {
  const { values: v } = parseArgs({
    args: argv,
    strict: false,
    options: {
      name: { type: "string" },
      "account-id": { type: "string" },
      "token-file": { type: "string" },
      json: { type: "boolean" },
      "activate-upload-staging": { type: "boolean" },
      "upload-drain-epoch": { type: "string" },
      "upload-drained": { type: "boolean" },
      "upload-compatible-version": { type: "string" },
      "recover-upload-rollback": { type: "boolean" },
    },
  });
  const json = Boolean(v.json);
  const report = (
    status: "ok" | "action_required" | "error",
    step: string,
    message: string,
    data?: unknown,
  ) => {
    const secrets = [
      deps.env.CLOUDFLARE_API_TOKEN,
      deps.env.OA_ACCESS_TOKEN,
      deps.env.ANALYTICS_TOKEN,
    ].filter((s): s is string => Boolean(s));
    let safe = message.replace(PAT_RE, "[redacted]");
    for (const s of secrets) safe = safe.split(s).join("[redacted]");
    deps.out(
      json
        ? JSON.stringify({ step, status, message: safe, data })
        : `${{ ok: "✓", action_required: "!", error: "✗" }[status]} ${step}: ${safe}`,
    );
  };
  const clash = ["--upgrade", "--check", "--ci"].filter((f) =>
    argv.includes(f),
  );
  if (clash.length) {
    report(
      "error",
      "args",
      `--rollback runs on its own; drop ${clash.join(", ")}`,
    );
    return 1;
  }
  const fs = deps.fs ?? realFs;
  const state = readState(fs, root);
  const name = state.name ?? (v.name as string | undefined) ?? "open-artifacts";
  const accountId =
    state.accountId ??
    (v["account-id"] as string | undefined) ??
    deps.env.CLOUDFLARE_ACCOUNT_ID;
  if (v.name !== undefined && v.name !== name) {
    report(
      "error",
      "args",
      `--name ${v.name} differs from saved --name ${name}`,
    );
    return 1;
  }
  if (v["account-id"] !== undefined && v["account-id"] !== accountId) {
    report("error", "args", "--account-id differs from the saved account");
    return 1;
  }
  // The same deploy token as setup: env, --token-file, then the saved file.
  try {
    deps = withTokenFiles(argv, deps, state);
  } catch (e) {
    const ar = e instanceof NeedInput;
    report(ar ? "action_required" : "error", "args", (e as Error).message);
    return ar ? 2 : 1;
  }
  const wrangler = makeWrangler(deps, root, () => accountId);
  if (v["activate-upload-staging"] || v["recover-upload-rollback"]) {
    if (argv.includes("--rollback")) {
      report(
        "error",
        "upload_activation",
        "Activation and rollback are separate commands.",
      );
      return 1;
    }
    if (v["activate-upload-staging"] && !UPLOAD_MAINTENANCE_READY) {
      report(
        "action_required",
        "upload_activation",
        "This staging-only build cannot activate uploads; install the validated scheduler repair first.",
      );
      return 2;
    }
    try {
      const current = await readUploadProtocol(wrangler, name);
      if (current.protocol === "2") {
        report("ok", "upload_activation", "Staged uploads are already active.");
        return 0;
      }
      const expected = v["upload-drain-epoch"];
      const compatible = v["upload-compatible-version"];
      if (!expected || !v["upload-drained"] || !compatible) {
        report(
          "action_required",
          "upload_activation",
          "Record this epoch, verify the serving Worker and drain incompatible invocations, then attest the proof with --upload-drain-epoch, --upload-compatible-version and --upload-drained.",
          current,
        );
        return 2;
      }
      const serving = await currentVersion(
        makeApi(deps, wrangler),
        name,
        accountId ?? "",
      );
      if (serving !== compatible) {
        report(
          "action_required",
          "upload_activation",
          "The currently serving version does not match the attested compatible version.",
        );
        return 2;
      }
      if (current.epoch !== expected) {
        report(
          "action_required",
          "upload_activation",
          "Rollback state changed. Recheck the serving Worker and obtain fresh drain evidence.",
        );
        return 2;
      }
      if (!v["activate-upload-staging"]) {
        await releaseUploadRollback(wrangler, name, expected);
        report(
          "ok",
          "upload_activation",
          "Recovered rollback exclusion. Legacy upload protocol remains enabled.",
        );
        return 0;
      }
      const capability = await uploadMaintenanceProof({
        fs,
        root,
        wrangler,
        api: makeApi(deps, wrangler),
        state,
        name,
        accountId: accountId ?? "",
        compatible,
      });
      if (capability) {
        report("action_required", "upload_activation", capability);
        return 2;
      }
      if (
        !(await enableUploadProtocol(
          wrangler,
          name,
          expected,
          Boolean(v["recover-upload-rollback"]),
        ))
      ) {
        report(
          "action_required",
          "upload_activation",
          "Rollback state changed. Recheck the serving Worker and obtain fresh drain evidence.",
        );
        return 2;
      }
      report("ok", "upload_activation", "Staged uploads activated.");
      return 0;
    } catch (e) {
      report("error", "upload_activation", (e as Error).message);
      return 1;
    }
  }
  const to = state.previousWorkerVersion;
  const dashboard = `inspect Workers → ${name} → Deployments and use the upload staging rollback procedure before changing the serving version`;
  if (!to) {
    report(
      "action_required",
      "rollback",
      `no previous version is recorded; ${dashboard}`,
    );
    return 2;
  }
  let live: string | undefined;
  let readError: string | undefined;
  try {
    live = await currentVersion(makeApi(deps, wrangler), name, accountId ?? "");
  } catch (e) {
    readError = (e as Error).message;
  }
  if (!live || live !== state.workerVersion) {
    const why = readError
      ? ` (${readError}${/\b40[13]\b/.test(readError) ? "; the token needs Workers Scripts Read" : ""})`
      : "";
    report(
      "action_required",
      "rollback",
      `the live Worker (${live ?? "unreadable"}${why}) isn't the one setup last deployed; ${dashboard}`,
    );
    return 2;
  }
  // One primary D1 write both checks protocol and acquires exclusion.
  // An ambiguous remote mutation keeps this lease until explicit recovery.
  let lease: string | undefined;
  try {
    lease = await claimUploadRollback(wrangler, name);
  } catch (e) {
    report(
      "action_required",
      "rollback",
      `Cannot acquire upload rollback exclusion: ${(e as Error).message}`,
    );
    return 2;
  }
  if (!lease) {
    report(
      "action_required",
      "rollback",
      "Staged uploads are active or a rollback needs recovery.",
    );
    return 2;
  }
  try {
    await wrangler([
      "rollback",
      to,
      "--name",
      name,
      "--message",
      "oa:setup --rollback",
      "-y",
    ]);
  } catch (e) {
    report(
      "error",
      "rollback",
      `Remote outcome is uncertain. Rollback exclusion remains held for recovery: ${(e as Error).message}`,
    );
    return 1;
  }
  state.workerVersion = to;
  state.previousWorkerVersion = live;
  // The live code is no longer what the hash describes: the next run must deploy.
  state.deployHash = undefined;
  writeState(fs, root, state);
  try {
    await releaseUploadRollback(wrangler, name, lease);
  } catch (e) {
    report(
      "action_required",
      "rollback",
      `Worker rolled back. Cannot confirm release of rollback exclusion: ${(e as Error).message}`,
    );
    return 2;
  }
  report("ok", "rollback", `rolled ${name} back to ${to}`, { from: live, to });
  return 0;
}
