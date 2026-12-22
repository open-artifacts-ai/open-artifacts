import ts from "typescript";
import { parse } from "yaml";

type Step = {
  run?: string;
  if?: string;
  "continue-on-error"?: boolean;
  env?: Record<string, string>;
};
type Job = Step & {
  steps: Step[];
  needs?: string[];
  strategy?: { matrix?: { suite?: string[]; exclude?: unknown } };
};

const normalize = (value: string | undefined) =>
  value?.replace(/\s+/g, " ").trim();
const blocking = (step: Step) => (step["continue-on-error"] ?? false) === false;
const authzId = "authz.hosted_matrix_required";
const contractId = "contract.pr_check_required";

function assertsSuccess(run: string | undefined, key: string) {
  const lines = (run ?? "")
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  const last = lines.pop();
  if (
    !last ||
    lines.some(
      (line) =>
        !line.startsWith("#") && !/^echo "(?:[^"$`\\]|\$\w+)*"$/.test(line),
    )
  )
    return false;
  const keys = last.split("&&").map((clause) => {
    const match =
      /^(?:\[ "\$(\w+)" = success \]|test "\$(\w+)" = success)$/.exec(
        clause.trim(),
      );
    return match?.[1] ?? match?.[2];
  });
  return !keys.includes(undefined) && keys.includes(key);
}

function verifyWorkflow(source: string) {
  const ci = parse(source);
  for (const event of ["pull_request", "merge_group"]) {
    if (!Object.hasOwn(ci.on, event) || Object.keys(ci.on[event] ?? {}).length)
      throw new Error(`CI must run on unfiltered ${event}`);
  }
  const jobs: Record<string, Job> = ci.jobs;
  // Both jobs feed required checks that run even if a dependency failed.
  // Require the aggregate to actually test that dependency's result.
  function required(
    id: string,
    name: string,
    gate: string,
    command: string,
    condition?: string,
  ) {
    const job = jobs[name];
    const aggregate = jobs[gate];
    const step = job?.steps.find(
      (s) =>
        s.run?.trim() === command &&
        blocking(s) &&
        normalize(s.if) === condition,
    );
    const checked = aggregate?.steps.some(
      (s) =>
        blocking(s) &&
        s.if === undefined &&
        Object.entries(s.env ?? {}).some(
          ([key, value]) =>
            normalize(value) === `\${{ needs.${name}.result }}` &&
            assertsSuccess(s.run, key),
        ),
    );
    if (
      !step ||
      job.if !== undefined ||
      job.needs !== undefined ||
      !blocking(job) ||
      !aggregate?.needs?.includes(name) ||
      !blocking(aggregate) ||
      normalize(aggregate.if) !== `\${{ always() }}` ||
      !checked
    )
      throw new Error(`${id}: require blocking ${command} through ${gate}`);
    return step;
  }
  const matrix = jobs["authz-matrix-shard"]?.strategy?.matrix;
  if (!matrix?.suite?.includes("hosted") || matrix.exclude)
    throw new Error(`${authzId}: missing hosted suite`);
  required(
    authzId,
    "authz-matrix-shard",
    "authz-matrix",
    "pnpm --filter @oa/server test:authz:hosted",
    `\${{ matrix.suite == 'hosted' && steps.ro.outputs.release_only != 'true' && steps.docs.outputs.docs_only != 'true' }}`,
  );
  const contract = required(
    contractId,
    "migrations-additive",
    "test",
    "pnpm check-hosted-contract",
  );
  if (
    normalize(contract.env?.BASE_SHA) !==
    `\${{ github.event.pull_request.base.sha || github.event.merge_group.base_sha }}`
  )
    throw new Error(`${contractId}: supply BASE_SHA for both events`);
}

// Evidence is scoped to the body of an active Vitest case, independent of
// prose in test names and comments. Each row must occur in a single case.
const evidence = {
  "authz.surface_matrix_coverage": [
    "authz.surface-matrix",
    ["uncovered:empty", "SURFACES", "ROUTE_POLICY", "TOOL_POLICY"],
    ["unlisted:empty", "ROUTE_POLICY"],
    ["contentUnlisted:empty", "CONTENT_POLICY"],
  ],
  "authz.foreign_pat_refused": [
    "authz.surface-matrix",
    ["foreignPat", "meAt:401", "E", "status"],
  ],
  "robots.app_guides_only": [
    "skeleton",
    [
      "APP",
      "/robots.txt",
      "toBe:User-agent: *\nAllow: /llms.txt\nAllow: /skill.md\nAllow: /skill/\nAllow: /upgrade.md\nDisallow: /",
    ],
  ],
  "robots.content_disallow_all": [
    "skeleton",
    ["CONTENT", "/robots.txt", "toBe:User-agent: *\nDisallow: /"],
  ],
  "llms.app_host_only": [
    "llms",
    ["APP", "/llms.txt", "toBe:200", "toBe:text/plain; charset=utf-8"],
    ["CONTENT", "/llms.txt", "toBe:404"],
  ],
  "routes.api_404_json": [
    "fixes",
    ["/api/v1/unknown", "toBe:404", "json", "toBe:not_found"],
  ],
} as const;

export const provenInvariants = [
  authzId,
  contractId,
  ...Object.keys(evidence),
].sort();

function assertion(call: ts.CallExpression, tokens: Set<string>) {
  if (!ts.isPropertyAccessExpression(call.expression)) return;
  const { expression: expectation, name } = call.expression;
  if (
    !ts.isCallExpression(expectation) ||
    !ts.isIdentifier(expectation.expression) ||
    expectation.expression.text !== "expect" ||
    !expectation.arguments.length
  )
    return;
  const arg = call.arguments[0];
  if (!arg) return;
  let expected: string;
  if (name.text === "toBe" && ts.isLiteralExpression(arg)) expected = arg.text;
  else if (
    name.text === "toEqual" &&
    ts.isArrayLiteralExpression(arg) &&
    !arg.elements.length
  )
    expected = "empty";
  else return;
  tokens.add(`${name.text}:${expected}`);
  // A separate OAuth refusal cannot stand in for the PAT assertion.
  function subject(part: ts.Node) {
    if (ts.isCallExpression(part) && ts.isIdentifier(part.expression))
      tokens.add(`${part.expression.text}:${expected}`);
    ts.forEachChild(part, subject);
  }
  subject(expectation.arguments[0]);
}

function caseEvidence(body: ts.Node) {
  const tokens = new Set<string>();
  function collect(node: ts.Node) {
    if (
      ts.isIdentifier(node) ||
      ts.isStringLiteralLike(node) ||
      ts.isTemplateTail(node)
    )
      tokens.add(node.text);
    if (ts.isCallExpression(node)) assertion(node, tokens);
    ts.forEachChild(node, collect);
  }
  collect(body);
  return tokens;
}

function activeCases(path: string, source: string) {
  const file = ts.createSourceFile(path, source, ts.ScriptTarget.Latest);
  // Focus anywhere in the file can suppress otherwise active cases.
  function rejectFocus(node: ts.Node) {
    if (
      (ts.isPropertyAccessExpression(node) && node.name.text === "only") ||
      (ts.isElementAccessExpression(node) &&
        ts.isStringLiteralLike(node.argumentExpression) &&
        node.argumentExpression.text === "only") ||
      (ts.isIdentifier(node) &&
        (node.text === "fit" || node.text === "fdescribe"))
    )
      throw new Error(`${path}: focused tests`);
    ts.forEachChild(node, rejectFocus);
  }
  rejectFocus(file);
  const cases: Set<string>[] = [];
  function register(node: ts.Node) {
    if (ts.isCallExpression(node)) {
      const fn = node.expression;
      const callback = node.arguments[1];
      if (
        !ts.isIdentifier(fn) ||
        !callback ||
        !(ts.isArrowFunction(callback) || ts.isFunctionExpression(callback))
      )
        return;
      if (fn.text === "describe") register(callback.body);
      if (fn.text === "it" || fn.text === "test") {
        cases.push(caseEvidence(callback.body));
      }
      return;
    }
    if (
      ts.isSourceFile(node) ||
      ts.isBlock(node) ||
      ts.isExpressionStatement(node)
    )
      ts.forEachChild(node, register);
  }
  register(file);
  return cases;
}

export function verifyHostedInvariants(read: (path: string) => string) {
  verifyWorkflow(read(".github/workflows/ci.yml"));
  const files = new Map<string, Set<string>[]>();
  for (const [id, [file, ...rows]] of Object.entries(evidence)) {
    const path = `apps/server/test/${file}.test.ts`;
    const cases = files.get(path) ?? activeCases(path, read(path));
    files.set(path, cases);
    for (const row of rows)
      if (!cases.some((tokens) => row.every((token) => tokens.has(token))))
        throw new Error(`${id}: missing active test in ${path}`);
  }
}
