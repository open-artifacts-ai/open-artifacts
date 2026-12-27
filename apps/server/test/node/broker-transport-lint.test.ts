import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";

// Coverage proof for the broker transport (auth/broker-transport.ts): no code
// path reaches AUTH_BROKER_URL or DIRECTORY_BROKER_URL except brokerFetch's
// HTTPS branch, which is unreachable on HOSTED=1.
// - Every global fetch() in src is listed with what it fetches (its first
//   argument), so a new one has to be justified here. None is a broker URL
//   except brokerFetch's.
// - In brokerFetch, the HTTPS fetch comes after the HOSTED=1 throw.
// - The broker bindings (BROKER, DIRECTORY_BROKER) and props keys are read
//   only by the helper; the broker URL variables only where a transport is
//   resolved (no fetch there).

const SRC = join(import.meta.dirname, "../../src");
const HELPER = "auth/broker-transport.ts";

/** `file: enclosing function: first argument` → what it fetches. */
const FETCHES: Record<string, string> = {
  "ai/byok-endpoint.ts: byokFetch: `${base}${path}`":
    "the model provider for the workspace's own key: checked HTTPS address, redirects refused (#5711)",
  "ai/ssrf.ts: guardedFetch: alias":
    "HTTPS connector and OAuth traffic, including validated manual redirects",
  "auth/broker-transport.ts: brokerFetch: req":
    "the broker over HTTPS: self-host only (after the HOSTED=1 throw)",
  "auth/providers/google.ts: exchange: GOOGLE_TOKEN_URL":
    "Google's token endpoint (direct transport, self-host)",
  "auth/providers/microsoft.ts: redeem: MICROSOFT_TOKEN_URL":
    "Microsoft Entra ID v2.0 token endpoint (direct transport, self-host; #3087)",
  "auth/providers/github.ts: redeem: GITHUB_TOKEN_URL":
    "GitHub OAuth2 token endpoint (direct transport, self-host; #3087)",
  "auth/providers/github.ts: redeem: GITHUB_USER_URL":
    "GitHub user profile API for numeric subject id (direct transport, self-host; #3087)",
  "auth/providers/github.ts: redeem: GITHUB_EMAILS_URL":
    "GitHub /user/emails API for primary verified address (direct transport, self-host; #3087)",
  "auth/providers/apple.ts: redeem: APPLE_TOKEN_URL":
    "Apple OIDC token endpoint (direct transport, self-host; #3087)",
  "auth/providers/access.ts: redeem: `${issuer}/token`":
    "Cloudflare Access token endpoint",
  "auth/turnstile.ts: verifyTurnstile: SITEVERIFY": "Turnstile siteverify",
  "directory/direct.ts: token: GOOGLE_TOKEN_URL":
    "Google's token endpoint (direct directory transport)",
  "directory/direct.ts: revoke: GOOGLE_REVOKE_URL":
    "Google's revoke endpoint (direct directory transport)",
  "directory/google.ts: get: url": "the Admin SDK and Reports API",
  "services/usage.ts: query: GRAPHQL": "Cloudflare GraphQL analytics",
  "services/analytics.ts: postCapture: captureUrl(env)":
    "PostHog capture (activation #2479 & MCP tracking #4251): hosted only, only with a POSTHOG_KEY secret; never a broker",
  "services/web-push.ts: sendPush: sub.endpoint":
    "a member's browser push service (#2512 S5): fcm.googleapis.com, Mozilla autopush, *.push.apple.com or *.notify.windows.com only (pushEndpointOk); only with a VAPID key pair",
  "services/apns.ts: sendApns: `https://${apnsHost(device.environment)}/3/device/${device.device_token}`":
    "Apple Push (#4453 Slice 2): api.push.apple.com or api.sandbox.push.apple.com only (apnsHost, a fixed pair); only with all four APNS_* secrets and mobile.apns_push on; never a broker",
  "services/release.ts: checkLatestRelease: alias":
    "the default fetcher for the GitHub releases API and latest-release page",
  "services/url-capture.ts: capturePublicUrl: alias":
    "SSRF-hardened public URL capture fetcher (manual redirects, no cookies/credentials, #5722)",
  "services/url-capture.ts: fetchPublicUrl: alias":
    "SSRF-hardened public URL capture fetcher (manual redirects, no cookies/credentials, #5722)",
  "services/url-capture.ts: previewPublicUrl: alias":
    "SSRF-hardened public URL preview fetcher (manual redirects, no cookies/credentials, #5722)",
  "services/github-app.ts: githubApiFetch: url.toString()":
    "SSRF-pinned https://api.github.com client (#2619 Step 2); never calls any broker",
  "flags/index.ts: refresh: alias":
    "the Quonfig config fetcher (only reached with an injected fetcher; the global fetch stands in)",
  "flags/index.ts: snapshotFor: alias":
    "the Quonfig config fetcher (only reached with an injected fetcher; the global fetch stands in)",
};

/** Identifiers only the helper (and env.ts, the declaration) may name. */
const HELPER_ONLY = ["BROKER", "DIRECTORY_BROKER", "AUTH_BROKER"];
/** The broker URL variables: read only where a transport is resolved or validated (no fetch). */
const URL_READS = new Set([
  "auth/config.ts",
  "directory/transport.ts",
  "env.ts",
  "hosted-env.ts",
]);

function files(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = join(dir, e.name);
    if (e.isDirectory()) return files(p);
    return e.name.endsWith(".ts") && !e.name.endsWith(".generated.ts")
      ? [p]
      : [];
  });
}

function enclosing(n: ts.Node): string {
  for (let p = n.parent; p; p = p.parent) {
    if ((ts.isFunctionDeclaration(p) || ts.isMethodDeclaration(p)) && p.name)
      return p.name.getText();
    if (
      ts.isVariableDeclaration(p) &&
      p.initializer &&
      (ts.isArrowFunction(p.initializer) ||
        ts.isFunctionExpression(p.initializer))
    )
      return p.name.getText();
    if (ts.isArrowFunction(p) || ts.isFunctionExpression(p)) {
      const v = p.parent;
      if (!(ts.isVariableDeclaration(v) && v.initializer === p))
        return "(anonymous)";
    }
  }
  return "(module)";
}

const GLOBALS = ["globalThis", "self", "window"];

/**
 * A reference to the global fetch: `fetch`, `globalThis.fetch` or
 * `globalThis["fetch"]` (self, window too), used as a value. Not a property
 * of something else (`env.ASSETS.fetch`) or a declared name (a `fetch()`
 * method, a `fetch:` key).
 */
function globalFetchRef(n: ts.Node): boolean {
  if (
    (ts.isPropertyAccessExpression(n) && n.name.text === "fetch") ||
    (ts.isElementAccessExpression(n) &&
      ts.isStringLiteralLike(n.argumentExpression) &&
      n.argumentExpression.text === "fetch")
  )
    return ts.isIdentifier(n.expression) && GLOBALS.includes(n.expression.text);
  if (!ts.isIdentifier(n) || n.text !== "fetch") return false;
  const p = n.parent;
  if (ts.isPropertyAccessExpression(p) && p.name === n) return false;
  // `typeof fetch`: a type, not a value.
  if (ts.isTypeQueryNode(p)) return false;
  if (
    (ts.isMethodDeclaration(p) ||
      ts.isMethodSignature(p) ||
      ts.isPropertySignature(p) ||
      ts.isPropertyDeclaration(p) ||
      ts.isPropertyAssignment(p) ||
      ts.isFunctionDeclaration(p)) &&
    p.name === n
  )
    return false;
  return true;
}

function scan(root: string) {
  const fetches: string[] = [];
  const helperOnly: string[] = [];
  const urlReads: string[] = [];
  for (const file of files(root)) {
    const rel = relative(root, file);
    const src = ts.createSourceFile(
      file,
      readFileSync(file, "utf8"),
      ts.ScriptTarget.Latest,
      true,
    );
    const visit = (n: ts.Node) => {
      // A call records what it fetches; any other use (an alias, a
      // destructure, an argument) records "alias" and needs a reason too.
      if (globalFetchRef(n)) {
        const call =
          ts.isCallExpression(n.parent) && n.parent.expression === n
            ? n.parent
            : null;
        fetches.push(
          `${rel}: ${enclosing(n)}: ${call ? (call.arguments[0]?.getText() ?? "") : "alias"}`,
        );
      }
      const name =
        ts.isIdentifier(n) ||
        ts.isStringLiteral(n) ||
        ts.isNoSubstitutionTemplateLiteral(n)
          ? n.text
          : null;
      if (
        name &&
        HELPER_ONLY.includes(name) &&
        rel !== HELPER &&
        rel !== "env.ts"
      )
        helperOnly.push(`${rel}: ${enclosing(n)}: ${name}`);
      if (
        name &&
        (name === "AUTH_BROKER_URL" || name === "DIRECTORY_BROKER_URL") &&
        !URL_READS.has(rel)
      )
        urlReads.push(`${rel}: ${enclosing(n)}: ${name}`);
      ts.forEachChild(n, visit);
    };
    visit(src);
  }
  return {
    fetches: [...new Set(fetches)].sort(),
    helperOnly: [...new Set(helperOnly)].sort(),
    urlReads: [...new Set(urlReads)].sort(),
  };
}

describe("broker transport coverage", () => {
  const found = scan(SRC);

  it("every global fetch() in src is listed; the only broker fetch is brokerFetch's", () => {
    expect(found.fetches).toEqual(Object.keys(FETCHES).sort());
  });

  it("brokerFetch's HTTPS fetch is unreachable on HOSTED=1", () => {
    const text = readFileSync(join(SRC, HELPER), "utf8");
    const body = text.slice(text.indexOf("export async function brokerFetch"));
    const hosted = body.indexOf(
      'if (env.HOSTED === "1") throw new BrokerUnavailableError(which);',
    );
    const net = body.indexOf("return fetch(req);");
    expect(hosted).toBeGreaterThan(0);
    expect(net).toBeGreaterThan(hosted);
    // The binding and props branches return before it; nothing else fetches.
    expect(body.match(/\bfetch\(/g)?.length).toBe(3);
  });

  it("the broker bindings and props are named only by the helper", () => {
    expect(found.helperOnly).toEqual([]);
  });

  it("the broker URL variables are read only where a transport resolves", () => {
    expect(found.urlReads).toEqual([]);
  });

  it("optoutGate and OPTOUT_PROPS are restricted strictly to broker-transport and hosted-optout (cloud #869)", () => {
    const BROKER_TRANSPORT_SPEC = /(?:^|\/)broker-transport(?:\.[jt]s)?$/;
    const OPTOUT_GATE_ALLOWED = new Set([
      "auth/broker-transport.ts",
      "services/hosted-optout.ts",
    ]);
    const OPTOUT_PROP_ALLOWED = new Set(["auth/broker-transport.ts"]);

    const staticString = (n: ts.Expression): string | null => {
      if (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n))
        return n.text;
      if (ts.isTemplateExpression(n)) {
        let out = n.head.text;
        for (const span of n.templateSpans) {
          const part = staticString(span.expression);
          if (part === null) return null;
          out += part + span.literal.text;
        }
        return out;
      }
      if (ts.isParenthesizedExpression(n)) return staticString(n.expression);
      if (
        ts.isBinaryExpression(n) &&
        n.operatorToken.kind === ts.SyntaxKind.PlusToken
      ) {
        const l = staticString(n.left);
        const r = staticString(n.right);
        return l !== null && r !== null ? l + r : null;
      }
      return null;
    };

    const scanOptoutViolations = (rel: string, text: string): string[] => {
      const violations: string[] = [];
      const src = ts.createSourceFile(rel, text, ts.ScriptTarget.Latest, true);
      const visit = (n: ts.Node) => {
        // 1. Wildcard or namespace re-export of broker-transport outside broker-transport.ts.
        if (
          ts.isExportDeclaration(n) &&
          (!n.exportClause || ts.isNamespaceExport(n.exportClause)) &&
          n.moduleSpecifier &&
          ts.isStringLiteral(n.moduleSpecifier) &&
          BROKER_TRANSPORT_SPEC.test(n.moduleSpecifier.text) &&
          rel !== HELPER
        ) {
          violations.push(`${rel}: wildcard-reexport`);
        }
        // 2. Namespace import (`import * as ns from ".../broker-transport..."`) outside allowlist.
        if (
          ts.isImportDeclaration(n) &&
          ts.isStringLiteral(n.moduleSpecifier) &&
          BROKER_TRANSPORT_SPEC.test(n.moduleSpecifier.text) &&
          n.importClause?.namedBindings &&
          ts.isNamespaceImport(n.importClause.namedBindings) &&
          !OPTOUT_GATE_ALLOWED.has(rel)
        ) {
          violations.push(`${rel}: namespace-import`);
        }
        // 3. Dynamic `import(".../broker-transport...")` outside allowlist.
        if (
          ts.isCallExpression(n) &&
          n.expression.kind === ts.SyntaxKind.ImportKeyword &&
          n.arguments.length > 0 &&
          !OPTOUT_GATE_ALLOWED.has(rel)
        ) {
          const spec = staticString(n.arguments[0] as ts.Expression);
          if (spec && BROKER_TRANSPORT_SPEC.test(spec))
            violations.push(`${rel}: dynamic-import`);
        }
        // 4. Computed element access (`obj["OPTOUT"]`, `obj[`OPTOUT`]`, `obj["OPT" + "OUT"]`, `ns["optoutGate"]`).
        if (ts.isElementAccessExpression(n)) {
          const key = staticString(n.argumentExpression);
          if (key === "optoutGate" && !OPTOUT_GATE_ALLOWED.has(rel))
            violations.push(`${rel}: computed-optoutGate`);
          if (
            (key === "OPTOUT" || key === "OPTOUT_PROPS") &&
            !OPTOUT_PROP_ALLOWED.has(rel)
          )
            violations.push(`${rel}: computed-${key}`);
        }
        // 5. Direct identifiers, string literals, and no-substitution template literals.
        const name =
          ts.isIdentifier(n) ||
          ts.isStringLiteral(n) ||
          ts.isNoSubstitutionTemplateLiteral(n)
            ? n.text
            : null;
        if (name === "optoutGate" && !OPTOUT_GATE_ALLOWED.has(rel))
          violations.push(`${rel}: optoutGate`);
        if (
          (name === "OPTOUT_PROPS" || name === "OPTOUT") &&
          !OPTOUT_PROP_ALLOWED.has(rel)
        )
          violations.push(`${rel}: ${name}`);
        ts.forEachChild(n, visit);
      };
      visit(src);
      return [...new Set(violations)].sort();
    };

    const realViolations: string[] = [];
    for (const file of files(SRC)) {
      const rel = relative(SRC, file);
      realViolations.push(
        ...scanOptoutViolations(rel, readFileSync(file, "utf8")),
      );
    }
    expect(realViolations).toEqual([]);

    // Negative fixture checks: wildcard re-exports, namespace imports, dynamic imports, and computed bracket accesses are caught.
    expect(
      scanOptoutViolations(
        "services/evil.ts",
        'export * from "../auth/broker-transport.js";',
      ),
    ).toContain("services/evil.ts: wildcard-reexport");
    expect(
      scanOptoutViolations(
        "services/evil.ts",
        'export * as bt from "../auth/broker-transport.js";',
      ),
    ).toContain("services/evil.ts: wildcard-reexport");
    expect(
      scanOptoutViolations(
        "services/evil.ts",
        'import * as bt from "../auth/broker-transport.js"; bt.optoutGate();',
      ),
    ).toEqual(
      expect.arrayContaining([
        "services/evil.ts: namespace-import",
        "services/evil.ts: optoutGate",
      ]),
    );
    expect(
      scanOptoutViolations(
        "services/evil.ts",
        'import * as bt from "../auth/broker-transport.js"; bt["optoutGate"]();',
      ),
    ).toEqual(
      expect.arrayContaining([
        "services/evil.ts: namespace-import",
        "services/evil.ts: computed-optoutGate",
      ]),
    );
    expect(
      scanOptoutViolations(
        "services/evil.ts",
        'const x = (props as Record<string, unknown>)["OPTOUT"];',
      ),
    ).toContain("services/evil.ts: computed-OPTOUT");
    expect(
      scanOptoutViolations(
        "services/evil.ts",
        "const x = (props as Record<string, unknown>)[`OPTOUT`];",
      ),
    ).toContain("services/evil.ts: computed-OPTOUT");
    expect(
      scanOptoutViolations(
        "services/evil.ts",
        'const x = (props as Record<string, unknown>)["OPT" + "OUT"];',
      ),
    ).toContain("services/evil.ts: computed-OPTOUT");
    expect(
      scanOptoutViolations(
        "services/evil.ts",
        'const m = await import("../auth/broker-transport.js");',
      ),
    ).toContain("services/evil.ts: dynamic-import");
    expect(
      scanOptoutViolations(
        "services/evil.ts",
        'const x = (props as Record<string, unknown>)[`OPT${"OUT"}`];',
      ),
    ).toContain("services/evil.ts: computed-OPTOUT");
    expect(
      scanOptoutViolations(
        "services/evil.ts",
        'const m = await import(`../auth/${"broker-transport"}.js`);',
      ),
    ).toContain("services/evil.ts: dynamic-import");
  });

  it("the scan catches every fetch form and a stray binding or URL read", () => {
    const got = scan(join(import.meta.dirname, "fixtures/broker"));
    expect(got.fetches).toEqual([
      "probe.ts: (module): alias",
      "probe.ts: direct: `${env.AUTH_BROKER_URL}/google/redeem`",
      "probe.ts: elementCall: env.AUTH_BROKER_URL",
      "probe.ts: later: u",
      "probe.ts: viaAlias: alias",
      "probe.ts: viaGlobal: env.DIRECTORY_BROKER_URL",
    ]);
    expect(got.helperOnly).toEqual([
      "probe.ts: (module): BROKER", // its type: a binding named anywhere counts
      "probe.ts: viaBinding: BROKER",
      "probe.ts: viaProps: AUTH_BROKER",
    ]);
    expect(got.urlReads).toEqual([
      "probe.ts: (module): AUTH_BROKER_URL",
      "probe.ts: (module): DIRECTORY_BROKER_URL",
      "probe.ts: direct: AUTH_BROKER_URL",
      "probe.ts: elementCall: AUTH_BROKER_URL",
      "probe.ts: viaAlias: DIRECTORY_BROKER_URL",
      "probe.ts: viaGlobal: DIRECTORY_BROKER_URL",
    ]);
  });
});
