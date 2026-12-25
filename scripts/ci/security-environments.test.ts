import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { parse } from "yaml";

function job(file: string, name: string) {
  return parse(
    readFileSync(
      new URL(`../../.github/workflows/${file}.yml`, import.meta.url),
      "utf8",
    ),
  ).jobs[name];
}
it.each([
  ["ops-prod-token-check", "check", "production"],
  ["ops-prod-install", "install", "production"],
  ["release-please", "release-please", "release-app"],
  ["release-please", "cloud-pin-bump", "release-app"],
  ["release-please", "deploy-demo", "staging"],
  ["release-cadence", "cadence", "release-app"],
  ["desktop-release", "publish-release", "release-app"],
  ["demo-publish", "publish", "staging"],
  ["demo-reset", "reset", "staging"],
  ["deploy-staging", "deploy", "staging"],
  ["deploy-staging", "smoke", "staging"],
  ["ops-staging-access", "access", "staging"],
  ["ops-staging-token-id", "id", "staging"],
  ["ops-demo-install", "install", "staging"],
  ["ops-demo-ops-deploy", "deploy", "staging"],
] as const)("%s/%s gates credentials on main", (file, name, environment) => {
  const j = job(file, name);
  expect(j.environment).toBe(environment);
  expect(j.if).toContain("github.ref == 'refs/heads/main'");
});
it("verifies the latest stable tag from full main history before production setup", () => {
  const [checkout, gate, ...steps] = job("ops-prod-install", "install").steps;
  expect(checkout.uses).toMatch(/^actions\/checkout@/);
  expect(checkout.with).toMatchObject({
    ref: `\${{ github.sha }}`,
    "fetch-depth": 0,
    "persist-credentials": false,
  });
  expect(gate.run).toMatch(
    /releases\/latest[\s\S]+bash scripts\/ci\/select-release.sh/,
  );
  const guard = gate.run.split("latest=")[0];
  for (const TAG of [
    "v0.1.2",
    "v12.34.56",
    "v1.2.3-beta",
    "v1.2.3\n",
    "v01.2.3",
    "main",
    "v1/2/3",
  ]) {
    expect(
      spawnSync("bash", ["-ec", guard], { env: { TAG } }).status,
      TAG,
    ).toBe(["v0.1.2", "v12.34.56"].includes(TAG) ? 0 : 1);
  }
  expect(steps.at(-1).if).toContain("steps.release.outcome");
});
