// #1301: release-please.yml publishes @open-artifacts/bus to npm, with
// provenance, only for a stable release from a push to main. pack-npm runs
// the repository's code with no credentials; publish-npm holds the OIDC token
// (npm-publish Environment, npm trusted publishing) and runs no repository code.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { makeTgz } from "../../packages/bus-daemon/test/update-helpers.ts";
import { root, sandbox } from "./stubs.ts";
import { badTarEntries } from "./tar-plain-entries.ts";

const raw = readFileSync(
  join(root, ".github/workflows/release-please.yml"),
  "utf8",
);
// biome-ignore lint/suspicious/noExplicitAny: workflow YAML is untyped
const jobs: any = parse(raw).jobs;
const pack = jobs["pack-npm"];
const pub = jobs["publish-npm"];
const recovery = jobs["recover-npm"];
// biome-ignore lint/suspicious/noExplicitAny: untyped YAML
type Step = Record<string, any>;
const stepById = (st: Step[], id: string) =>
  st.find((s) => s.id === id) as Step;
const uses = (st: Step[], action: string) =>
  st.filter((s) => String(s.uses ?? "").startsWith(`${action}@`));
const publishStep = (pub.steps as Step[]).find((s) =>
  /\bnpm publish\b/.test(s.run ?? ""),
) as Step;

describe("pack-npm", () => {
  it("runs exactly for a stable release created by a push to main", () => {
    const scope = jobs["bus-scope"];
    expect(scope.needs).toEqual(["release-please"]);
    expect(scope.permissions).toEqual({ contents: "read" });
    expect(scope["timeout-minutes"]).toBe(5);
    expect(scope.steps[0].with).toEqual({
      "fetch-depth": 0,
      "persist-credentials": false,
      // biome-ignore lint/suspicious/noTemplateCurlyInString: literal workflow expression
      ref: "${{ github.sha }}",
    });
    expect(pack.needs).toEqual(["release-please", "bus-scope"]);
    expect(scope.if).toBe(
      pack.if.split(" && needs.bus-scope.result")[0] + " }}",
    );
    expect(pack.if).toBe(
      // biome-ignore lint/suspicious/noTemplateCurlyInString: literal workflow expression
      "${{ !cancelled() && github.event_name == 'push' && github.ref == 'refs/heads/main' && needs.release-please.outputs.release_created == 'true' && !contains(needs.release-please.outputs.tag_name, '-') && needs.bus-scope.result == 'success' && needs.bus-scope.outputs.changed == 'true' }}",
    );
    expect(stepById(pack.steps, "pack").run).toContain(
      "^v[0-9]+\\.[0-9]+\\.[0-9]+$",
    );
  });

  it("has no credentials: contents read only, no environment, no id-token, no secrets", () => {
    expect(pack.permissions).toEqual({ contents: "read" });
    expect(pack.environment).toBeUndefined();
    expect(JSON.stringify(pack)).not.toContain("secrets.");
    expect(JSON.stringify(pack)).not.toContain("id-token");
    expect(JSON.stringify(pack)).not.toContain("NODE_AUTH_TOKEN");
  });

  it("checks out without credentials or cache and uploads the tarball", () => {
    const [checkout] = uses(pack.steps, "actions/checkout");
    expect(checkout?.with["persist-credentials"]).toBe(false);
    const [node] = uses(pack.steps, "actions/setup-node");
    expect(node?.with.cache).toBeUndefined();
    const [up] = uses(pack.steps, "actions/upload-artifact");
    expect(up?.with.name).toBe("npm-tarball");
    // biome-ignore lint/suspicious/noTemplateCurlyInString: literal workflow expression
    expect(pack.outputs.sha256).toBe("${{ steps.pack.outputs.sha256 }}");
    // biome-ignore lint/suspicious/noTemplateCurlyInString: literal workflow expression
    expect(pack.outputs.version).toBe("${{ steps.pack.outputs.version }}");
  });

  it("allows only package.json, LICENSE, dist/ and assets/, requires LICENSE and the bin, and runs it", () => {
    const run = stepById(pack.steps, "pack").run as string;
    expect(run).toContain("npm pkg delete private devDependencies");
    expect(run).toContain("cp ../../LICENSE LICENSE");
    expect(run).toContain(
      "^package/(package\\.json|LICENSE|dist/.+|assets/.+)$",
    );
    expect(run).toContain("package/LICENSE package/dist/index.js");
    expect(run).toContain('"oa-bus $version"');
    expect(run).toContain("sha256sum");
  });

  it("writes only oaBus.commit, the release commit, before npm pack", () => {
    const run = stepById(pack.steps, "pack").run as string;
    const set = run.indexOf('npm pkg set "oaBus.commit=$commit"');
    expect(set).toBeGreaterThan(-1);
    expect(set).toBeLessThan(run.indexOf("npm pack "));
    expect(run).toContain("commit=$(git rev-parse HEAD)");
    expect(run).toContain("^[0-9a-f]{40}$");
    expect(run).toContain('[ "$commit" = "$GITHUB_SHA" ]');
    // The only package.json fields the step may set: version, and oaBus.commit.
    expect(run.match(/npm pkg set "[^"=]+/g)).toEqual([
      'npm pkg set "version',
      'npm pkg set "oaBus.commit',
    ]);
  });

  it("refuses tar entries the bus updater cannot read, before the bin runs", () => {
    const run = stepById(pack.steps, "pack").run as string;
    const check = run.indexOf("scripts/ci/tar-plain-entries.ts");
    expect(check).toBeGreaterThan(run.indexOf("npm pack "));
    expect(check).toBeLessThan(run.indexOf("tar -xzf"));
  });

  it("tar-plain-entries accepts plain tarballs and refuses pax headers and links", () => {
    const dir = mkdtempSync(join(tmpdir(), "tar-plain-"));
    mkdirSync(join(dir, "package"));
    writeFileSync(join(dir, "package", "a.txt"), "a");
    execFileSync("ln", ["-s", "a.txt", join(dir, "package", "l")]);
    const make = (format: string, files: string[]) => {
      const out = join(dir, `${format}-${files.length}.tgz`);
      execFileSync("tar", [
        "-czf",
        out,
        "--format",
        format,
        "-C",
        dir,
        ...files,
      ]);
      return readFileSync(out);
    };
    expect(badTarEntries(make("ustar", ["package/a.txt"]))).toEqual([]);
    expect(badTarEntries(make("ustar", ["package"])).length).toBe(1); // the symlink
    const long = `package/${"x".repeat(120)}`;
    writeFileSync(join(dir, long), "x");
    expect(badTarEntries(make("pax", [long])).length).toBeGreaterThan(0);
  });

  it("leaves publish-npm publishing the same pack-npm tarball", () => {
    expect(pub.needs).toEqual(["release-please", "pack-npm"]);
    // biome-ignore lint/suspicious/noTemplateCurlyInString: literal workflow expression
    expect(pub.env.SHA256).toBe("${{ needs.pack-npm.outputs.sha256 }}");
    expect(publishStep.run).toContain(
      'timeout 180 npm publish "$TARBALL" --provenance --access public --ignore-scripts',
    );
  });
});

describe("publish-npm", () => {
  it("runs exactly after a successful pack-npm on a push to main", () => {
    expect(pub.needs).toEqual(["release-please", "pack-npm"]);
    expect(pub.if).toBe(
      // biome-ignore lint/suspicious/noTemplateCurlyInString: literal workflow expression
      "${{ !cancelled() && github.event_name == 'push' && github.ref == 'refs/heads/main' && needs.pack-npm.result == 'success' }}",
    );
  });

  it("reads contents and signs provenance in the npm-publish Environment", () => {
    expect(pub.permissions).toEqual({
      contents: "read",
      "id-token": "write",
    });
    expect(pub.environment).toBe("npm-publish");
  });

  it("checks out nothing and installs nothing from the repository", () => {
    expect(uses(pub.steps, "actions/checkout")).toEqual([]);
    expect(uses(pub.steps, "pnpm/action-setup")).toEqual([]);
    const runs = (pub.steps as Step[]).map((s) => s.run ?? "").join("\n");
    expect(runs).not.toMatch(/\bpnpm\b|npm (ci|pack|run)\b/);
    // The one install is the pinned npm, without lifecycle scripts.
    expect(runs.match(/npm install/g)).toHaveLength(1);
    expect(runs).toContain("npm install -g --ignore-scripts npm@11.6.2");
    const [node] = uses(pub.steps, "actions/setup-node");
    expect(node?.with["node-version"]).toMatch(/^\d+\.\d+\.\d+$/);
    expect(node?.with["node-version-file"]).toBeUndefined();
    expect(node?.with.cache).toBeUndefined();
  });

  it("verifies the tarball against pack-npm's output, not the artifact", () => {
    // biome-ignore lint/suspicious/noTemplateCurlyInString: literal workflow expression
    expect(pub.env.SHA256).toBe("${{ needs.pack-npm.outputs.sha256 }}");
    const run = stepById(pub.steps, "check").run as string;
    expect(run).toContain('echo "$SHA256  $tgz" | sha256sum -c -');
    const [down] = uses(pub.steps, "actions/download-artifact");
    expect(down?.with.name).toBe("npm-tarball");
  });

  it("holds no npm token anywhere, and publishes with provenance and no scripts", () => {
    expect(raw).not.toContain("NPM_TOKEN");
    expect(raw).not.toContain("NODE_AUTH_TOKEN");
    expect(publishStep.env.NODE_AUTH_TOKEN).toBeUndefined();
    expect(pub.env.NODE_AUTH_TOKEN).toBeUndefined();
    // No registry-url: setup-node would add an .npmrc auth line that can shadow OIDC.
    const [node] = uses(pub.steps, "actions/setup-node");
    expect(node?.with["registry-url"]).toBeUndefined();
    expect(publishStep.run).toContain(
      'timeout 180 npm publish "$TARBALL" --provenance --access public --ignore-scripts',
    );
    // biome-ignore lint/suspicious/noTemplateCurlyInString: literal workflow expression
    expect(publishStep.env.TARBALL).toBe("${{ steps.check.outputs.tarball }}");
    expect(publishStep.if).toBe("steps.check.outputs.publish == 'true'");
  });
});

describe("both jobs", () => {
  it("pin every action by SHA, and no run block interpolates an expression", () => {
    for (const job of [
      jobs["bus-scope"],
      pack,
      pub,
      recovery,
      jobs["plan-npm-recovery"],
      jobs["verify-npm"],
    ])
      for (const s of job.steps as Step[]) {
        if (s.uses) expect(s.uses).toMatch(/^[\w-]+\/[\w-]+@[0-9a-f]{40}$/);
        expect(s.run ?? "").not.toContain("${{");
      }
  });
});

describe("trusted publication and recovery", () => {
  const sha = "a".repeat(40);
  const registry = "https://registry.npmjs.org/@open-artifacts%2Fbus";
  const runCheck = (
    opts: {
      status?: string;
      latest?: string;
      known?: string[];
      sha256?: string;
      manifest?: object;
      env?: Record<string, string>;
    } = {},
  ) => {
    const latest = opts.latest ?? "1.1.12";
    const sb = sandbox({
      curl: `url="\${!#}"
        while [[ $# -gt 0 ]]; do
          case "$1" in
            -D) headers=$2 ;;
            -o) body=$2 ;;
          esac
          shift
        done
        echo "\${RESPONSE_HEADER:-}" > "$headers"
        case "$url" in
          "${registry}/1.2.3") echo "$STATUS" ;;
          "${registry}") echo "$DOC" > "$body"; echo "\${DOC_STATUS:-200}" ;;
          https://api.github.com/*/releases/latest)
            echo '{"tag_name":"v1.2.3","draft":false,"prerelease":false,"published_at":"2026-12-17T00:00:00Z"}' > "$body"
            echo "\${RELEASE_STATUS:-200}" ;;
          https://api.github.com/*/commits/v1.2.3)
            printf '{"sha":"%s"}' "\${RESOLVED:-$GITHUB_SHA}" > "$body"; echo 200 ;;
          *) exit 99 ;;
        esac`,
      sleep: "exit 0",
      npm: "exit 97",
    });
    mkdirSync(join(sb.dir, "npm"));
    const tgz = join(sb.dir, "npm/open-artifacts-bus-1.2.3.tgz");
    const bytes = makeTgz([
      {
        name: "package/package.json",
        data: JSON.stringify({
          name: "@open-artifacts/bus",
          version: "1.2.3",
          oaBus: { commit: sha },
          publishConfig: { access: "public" },
          ...opts.manifest,
        }),
      },
    ]);
    writeFileSync(tgz, bytes);
    const out = join(sb.dir, "out");
    writeFileSync(out, "");
    const r = sb.run(["bash", "-e", "-c", stepById(pub.steps, "check").run], {
      env: {
        VERSION: "1.2.3",
        TAG: "v1.2.3",
        GITHUB_REPOSITORY_OWNER_ID: "344620586",
        GH_TOKEN: "read-only",
        SHA256: opts.sha256 ?? createHash("sha256").update(bytes).digest("hex"),
        SHA512: createHash("sha512").update(bytes).digest("hex"),
        RUNNER_TEMP: sb.dir,
        GITHUB_OUTPUT: out,
        GITHUB_SHA: sha,
        GITHUB_WORKFLOW_SHA: sha,
        GITHUB_EVENT_NAME: "push",
        GITHUB_REF: "refs/heads/main",
        GITHUB_RUN_ATTEMPT: "1",
        GITHUB_REPOSITORY: "open-artifacts-ai/open-artifacts",
        GITHUB_REPOSITORY_ID: "1424382782",
        GITHUB_WORKFLOW_REF:
          "open-artifacts-ai/open-artifacts/.github/workflows/release-please.yml@refs/heads/main",
        RUNNER_ENVIRONMENT: "github-hosted",
        ACTIONS_ID_TOKEN_REQUEST_URL: "https://example.invalid",
        STATUS: opts.status ?? "404",
        DOC: JSON.stringify({
          name: "@open-artifacts/bus",
          "dist-tags": { latest },
          versions: Object.fromEntries(
            (opts.known ?? [latest]).map((version) => [version, { version }]),
          ),
        }),
        ...opts.env,
      },
    });
    return { ...r, tgz, output: readFileSync(out, "utf8"), log: sb.log() };
  };

  it("two isolated single-shot writers share the lock and default latest guard", () => {
    expect(recovery.steps).toEqual(pub.steps);
    expect(recovery.env).toEqual(pub.env);
    expect(recovery.environment).toBe("npm-publish");
    expect(recovery.permissions).toEqual(pub.permissions);
    expect(recovery.concurrency).toEqual(pub.concurrency);
    expect(pub.concurrency.group).toBe("publish-open-artifacts-bus");
    expect(pub.concurrency.queue).toBe("max");
    expect(recovery.if).toContain(
      "needs.plan-npm-recovery.outputs.recover == 'true'",
    );
    expect(recovery.if).toContain("github.run_attempt == '1'");
    expect(publishStep.env.NPM_CONFIG_FETCH_RETRIES).toBe("0");
    expect(publishStep.run.match(/npm publish "\$TARBALL"/g)).toHaveLength(1);
    expect(publishStep.run).not.toMatch(/--tag|--force|--no-provenance/);
    const plan = jobs["plan-npm-recovery"];
    expect(plan.if).toContain("needs.publish-npm.outputs.reason");
    expect(plan.steps.at(-1).env.RECOVERY_REASON).toContain(
      "needs.publish-npm.outputs.reason",
    );
    const final = jobs["verify-npm"];
    expect(final.needs).toContain("recover-npm");
    expect(final.if).toContain("!cancelled()");
    expect(final.if).not.toContain("needs.publish-npm.result");
    expect(JSON.stringify(final)).not.toContain("RECOVERY_REASON");
    for (const verifier of [plan, final]) {
      expect(verifier.permissions).toEqual({ contents: "read" });
      expect(verifier.steps.at(-1).run).toContain(
        "scripts/ci/verify-bus-publication.ts",
      );
      expect(verifier.steps[0].with.ref).toContain("github.sha");
      expect(verifier.env.SHA512).toContain("needs.pack-npm.outputs.sha512");
    }
  });

  it("writes only after exact absence and a lower latest are both confirmed", () => {
    const r = runCheck();
    expect(r.code, r.err).toBe(0);
    expect(r.output).toBe(`tarball=${r.tgz}\npublish=true\n`);
    expect(r.log[0]).toContain(`${registry}/1.2.3`);
    expect(r.log.at(-1)).toContain(registry);
  });

  it("allows the historical 0.0.0-stage bootstrap stub in .versions alongside lower stable releases (#5158)", () => {
    const r = runCheck({ known: ["0.0.0-stage", "1.1.12"] });
    expect(r.code, r.err).toBe(0);
    expect(r.output).toBe(`tarball=${r.tgz}\npublish=true\n`);
  });

  it("never overwrites a 200, even before its proof is checked", () => {
    const r = runCheck({ status: "200" });
    expect(r.code).toBe(0);
    expect(r.output).toBe("publish=false\n");
    expect(r.log).toHaveLength(1);
  });

  it("bounds writer reads and keeps the GitHub token off the registry", () => {
    const outage = runCheck({ status: "503" });
    expect(outage.code).not.toBe(0);
    expect(outage.log.filter((c) => c.startsWith("curl "))).toHaveLength(4);
    expect(outage.log.filter((c) => c.startsWith("sleep "))).toHaveLength(3);
    const defer = runCheck({
      status: "503",
      env: { RESPONSE_HEADER: "Retry-After: 80" },
    });
    expect(defer.log).toHaveLength(1);
    const reads = runCheck().log.filter((l) => l.startsWith("curl "));
    expect(reads).toHaveLength(4);
    for (const l of reads)
      expect(l.includes("Bearer read-only")).toBe(
        l.includes("https://api.github.com/"),
      );
  });

  it("permits readback only on a rerun", () => {
    const r = runCheck({ env: { GITHUB_RUN_ATTEMPT: "2" } });
    expect(r.output).toBe("publish=false\n");
  });

  it.each<NonNullable<Parameters<typeof runCheck>[0]>>([
    { env: { DOC_STATUS: "302" } },
    { env: { RELEASE_STATUS: "403" } },
    { env: { RESOLVED: "b".repeat(40) } },
    { env: { GITHUB_REPOSITORY_OWNER_ID: "0" } },
    { env: { GITHUB_REPOSITORY: "evil/fork" } },
    { status: "" },
    { status: "409" },
    { status: "403" },
    { status: "500" },
    { latest: "1.10.0" },
    { latest: "1.2.3" },
    { latest: "not-a-version" },
    { latest: "0.0.0-stage", known: ["0.0.0-stage", "1.1.12"] },
    { known: ["0.0.0-stage"] },
    { known: ["0.0.0-stage", "1.1.12", "0.0.0-other"] },
    { known: ["0.0.0-stage", "1.1.12", "1.3.0"] },
    { known: ["1.1.12", "1.2.3"] },
    { known: ["1.1.12", "1.3.0"] },
    { known: [] },
    { env: { TAG: "v0.253.0" } },
    { env: { GITHUB_WORKFLOW_SHA: "b".repeat(40) } },
    { env: { GITHUB_WORKFLOW_REF: "untrusted" } },
    { env: { ACTIONS_ID_TOKEN_REQUEST_URL: "" } },
    { manifest: { oaBus: { commit: "b".repeat(40) } } },
    { manifest: { publishConfig: { provenance: false } } },
    { manifest: { tag: "latest" } },
    { manifest: { name: "wrong" } },
    { sha256: "0".repeat(64) },
  ])("holds the write on a conflict or incomplete evidence %o", (options) => {
    const r = runCheck(options);
    expect(r.code).not.toBe(0);
    expect(r.output).toBe("");
  });

  it.each([
    ["Rekor 409: equivalent entry already exists", "rekor"],
    ["TLOG_CREATE_ENTRY_ERROR response aborted", "rekor"],
    ["ECONNRESET", "lost-ack"],
    ["502 Bad Gateway - PUT", "lost-ack"],
    ["E409 conflict", "refused"],
    ["Rekor E403 forbidden", "refused"],
    ["unknown error", "refused"],
    ["npm notice 409 kB\nnpm error rekor unknown", "refused"],
    ["Rekor 409 - PUT conflict", "refused"],
    ["E403 ECONNRESET", "refused"],
  ])("classifies %s without repeating the command", (message, reason) => {
    const sb = sandbox({ npm: 'echo "$ERROR" >&2; exit 1' });
    const out = join(sb.dir, "out");
    const r = sb.run(["bash", "-e", "-c", publishStep.run], {
      env: {
        ERROR: message,
        RUNNER_TEMP: sb.dir,
        GITHUB_OUTPUT: out,
        TARBALL: "fixed.tgz",
      },
    });
    expect(r.code).toBe(0);
    expect(readFileSync(out, "utf8")).toBe(`reason=${reason}\n`);
    expect(sb.log()).toEqual([
      "npm publish fixed.tgz --provenance --access public --ignore-scripts",
    ]);
  });
});

// #2543: the server build verifies the published bus release itself (the
// updater's Sigstore check) and pins it in llms.txt. The release's deploy jobs
// wait for publish-npm so the release is on npm; nothing is wired from
// pack-npm's outputs, and only the build scripts (never gen, CI or tests) ask.
describe("the bus pin in the server build (#2543)", () => {
  const serverPkg = JSON.parse(
    readFileSync(join(root, "apps/server/package.json"), "utf8"),
  ) as { scripts: Record<string, string> };

  it("deploy-prod and deploy-demo wait for publish-npm", () => {
    for (const name of ["deploy-prod", "deploy-demo"])
      expect(jobs[name].needs, name).toContain("publish-npm");
  });

  it("passes the release scope to both builds", () => {
    for (const name of ["deploy-prod", "deploy-demo"]) {
      expect(jobs[name].needs).toContain("bus-scope");
      // biome-ignore lint/suspicious/noTemplateCurlyInString: literal workflow expression
      expect(jobs[name].env.BUS_PUBLISH_EXPECTED).toBe(
        "${{ needs.bus-scope.outputs.changed }}",
      );
    }
  });
  it("only the release deploys require the pin; no other job or script sets it", () => {
    for (const name of ["deploy-prod", "deploy-demo"])
      expect(jobs[name].env.BUS_PIN_REQUIRED, name).toBe("1");
    for (const [name, job] of Object.entries(jobs) as [string, any][])
      if (name !== "deploy-prod" && name !== "deploy-demo")
        expect(JSON.stringify(job), name).not.toContain("BUS_PIN_REQUIRED");
    for (const [k, v] of Object.entries(serverPkg.scripts))
      expect(v, k).not.toContain("BUS_PIN_REQUIRED");
  });

  it("nothing from pack-npm is wired into the server build", () => {
    expect(pack.outputs.integrity).toBeUndefined();
    expect(raw).not.toContain("BUS_PKG_");
    expect(raw).not.toContain("steps.pack.outputs.integrity");
  });

  it("the build scripts pin after gen; gen, typecheck and the tests never ask the registry", () => {
    const { scripts } = serverPkg;
    expect(scripts["version:pin"]).toContain("emit-version.ts --pin");
    expect(scripts.build).toMatch(/pnpm run gen && pnpm run version:pin /);
    for (const k of ["gen", "version:emit", "typecheck", "test", "test:authz"])
      expect(scripts[k], k).not.toContain("--pin");
    expect(scripts.gen).not.toContain("version:pin");
  });
});
