// Reproducible sample workspace seeder and PBKDF2-SHA256 password hash utility
// for the dedicated connector-directory reviewer sandbox (#5661 Deliverable 3).
//
// Usage:
//   # Generate a REVIEWER_LOGIN_PASSWORD_HASH (never commit or log plaintext):
//   REVIEWER_PASSWORD="..." node --experimental-strip-types \
//     scripts/ops/seed-directory-reviewer.ts --hash-password
//
//   # Dry-run plan (default, zero network writes):
//   node --experimental-strip-types scripts/ops/seed-directory-reviewer.ts \
//     --base-url https://review-sandbox.example.com \
//     --reviewer-email reviewer@review-sandbox.example.com
//
//   # Apply idempotently (uses importKey when enabled, title match fallback otherwise):
//   REVIEWER_PASSWORD="..." node --experimental-strip-types \
//     scripts/ops/seed-directory-reviewer.ts \
//     --base-url https://review-sandbox.example.com \
//     --reviewer-email reviewer@review-sandbox.example.com \
//     --apply

import { createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const PBKDF2_ITERATIONS = 100_000;
const KEY_BYTES = 32;
const SALT_MIN_BYTES = 16;
const SALT_MAX_BYTES = 48;
const PASSWORD_MAX_LEN = 256;

export type SeedArtifactSpec = {
  slug: string;
  importKey: string;
  title: string;
  description: string;
  folder: string;
  format: "markdown" | "html" | "code";
  language?: string;
  visibility: "private";
  content: string;
};

export type SeedCommentSpec = {
  artifactSlug: string;
  marker: string;
  body: string;
  replies?: string[];
};

export type SeedAskSpec = {
  artifactSlug: string;
  question: string;
  body: string;
  options: Array<{ id: string; label: string; detail?: string }>;
  recommended?: { optionId: string; why: string };
  answerOptionId?: string;
};

export const REVIEWER_SEED_FOLDERS = [
  "Launch Planning",
  "Engineering Specs",
  "Operations",
] as const;

export const REVIEWER_SEED_ARTIFACTS: readonly SeedArtifactSpec[] = [
  {
    slug: "launch-readiness",
    importKey: "reviewer-sandbox:launch-readiness",
    title: "Q2 Launch Readiness Checklist",
    description:
      "Release scope, QA verification gates, staged rollout plan, telemetry checks, and sign-off items for the Q2 release.",
    folder: "Launch Planning",
    format: "markdown",
    visibility: "private",
    content: `# Q2 Launch Readiness Checklist

## 1. Release Scope
- Unified workspace search with latency targets under 250 ms p95.
- Granular folder organization and private-by-default artifact publishing.
- OAuth 2.1 PKCE connector authentication with revocable user grants.

## 2. Quality & Security Verification
- Automated authorization matrix passing across member, viewer, and anonymous roles.
- Constant-time credential checks and strict per-IP rate limiting verified in staging.
- Zero open P0 or P1 regressions across desktop and mobile viewports.

## 3. Staged Rollout Plan
- Stage 1 (Day 1): Internal dogfood cohort (10% traffic) with live error-rate dashboards.
- Stage 2 (Day 2): Expanded early-access cohort (50% traffic) after 24 hours of clean telemetry.
- Stage 3 (Day 3): Full general availability (100% traffic) with instant feature-flag rollback ready.

## 4. Telemetry & Support Runbook
- Latency, error budget, and rate-limit alert thresholds configured and tested.
- Support team briefed with updated troubleshooting guide and escalation paths.
- Incident triage playbook linked for on-call responders.

## 5. Sign-Off Decisions
- Rollout cadence decision recorded below via Ask card.
- Public documentation publish timing tracked in open comments.
`,
  },
  {
    slug: "rollout-dashboard",
    importKey: "reviewer-sandbox:rollout-dashboard",
    title: "Release Rollout Dashboard",
    description:
      "Visual summary of Q2 launch readiness gates, service checks, and rollout milestones.",
    folder: "Launch Planning",
    format: "html",
    visibility: "private",
    content: `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Release Rollout Dashboard</title>
<style>
:root{color-scheme:light dark;--bg:#f5f7fa;--card:#fff;--border:#d8dde6;--text:#171a1f;--muted:#5b6470;--ok:#157f3d;--warn:#9a6700}
@media (prefers-color-scheme:dark){:root{--bg:#121417;--card:#1b1f24;--border:#313740;--text:#e8edf2;--muted:#98a2b3;--ok:#3fb950;--warn:#d29922}}
body{margin:0;padding:24px;background:var(--bg);color:var(--text);font:400 14px/1.5 system-ui,-apple-system,sans-serif}
main{max-width:760px;margin:0 auto}
h1{margin:0 0 8px;font-size:22px}
p.lead{margin:0 0 20px;color:var(--muted)}
.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(200px,1fr));gap:12px;margin-bottom:20px}
.card{background:var(--card);border:1px solid var(--border);border-radius:8px;padding:16px}
.k{font-size:12px;color:var(--muted);text-transform:uppercase;letter-spacing:.04em}
.v{font-size:20px;font-weight:600;margin-top:4px}
.ok{color:var(--ok)}.warn{color:var(--warn)}
table{width:100%;border-collapse:collapse;background:var(--card);border:1px solid var(--border);border-radius:8px;overflow:hidden}
th,td{padding:10px 12px;border-bottom:1px solid var(--border);text-align:left}
th{font-size:12px;color:var(--muted);text-transform:uppercase}
</style>
</head>
<body>
<main>
  <h1>Q2 Release Rollout Dashboard</h1>
  <p class="lead">Launch readiness gate status across verification, security, and support milestones.</p>
  <section class="grid">
    <div class="card"><div class="k">Verification Gates</div><div class="v ok">5 / 6 Passed</div></div>
    <div class="card"><div class="k">Target Rollout</div><div class="v">Staged (48h)</div></div>
    <div class="card"><div class="k">Open Blockers</div><div class="v warn">1 Sign-off</div></div>
  </section>
  <table>
    <thead><tr><th>Gate</th><th>Owner</th><th>Status</th></tr></thead>
    <tbody>
      <tr><td>Authorization &amp; Isolation Suite</td><td>Security Engineering</td><td class="ok">Passed</td></tr>
      <tr><td>Search Latency Benchmark (&lt;250 ms p95)</td><td>Platform Team</td><td class="ok">Passed</td></tr>
      <tr><td>OAuth 2.1 PKCE Connector Smoke Test</td><td>Integrations Team</td><td class="ok">Passed</td></tr>
      <tr><td>Monitoring &amp; Alert Thresholds</td><td>Site Reliability</td><td class="warn">In Review</td></tr>
      <tr><td>Public Documentation Timing</td><td>Developer Relations</td><td class="warn">Awaiting Pick</td></tr>
    </tbody>
  </table>
</main>
</body>
</html>
`,
  },
  {
    slug: "api-rate-limits",
    importKey: "reviewer-sandbox:api-rate-limits",
    title: "API Rate Limit Architecture Note",
    description:
      "Design note for edge rate-limit buckets, fail-closed defaults, and retry-after guidance.",
    folder: "Engineering Specs",
    format: "markdown",
    visibility: "private",
    content: `# API Rate Limit Architecture Note

## Goals
- Protect unauthenticated endpoints against credential stuffing and volumetric abuse.
- Isolate rate-limit keys per workspace install, client IP prefix, and target account hash.
- Fail closed (HTTP 503) in production whenever a required rate-limit binding is unavailable.

## Bucket Strategy
1. **Per-IP bucket**: Caps burst attempts from a single IPv4 address or IPv6 /64 subnet.
2. **Per-account hash bucket**: Caps distributed attempts targeting the same identifier across multiple IPs without storing plaintext addresses in limiter keys.
3. **Standard Retry-After**: Every 429 response returns \`Retry-After: 60\` and a structured JSON error body.

## Verification
- Automated unit tests cover both per-IP exhaustion and cross-IP per-account exhaustion.
- Production startup checks assert every rate-limit prefix is declared in the shared contract.
`,
  },
  {
    slug: "health-check-probe",
    importKey: "reviewer-sandbox:health-check-probe",
    title: "Health Check Probe Script",
    description:
      "Lightweight TypeScript readiness probe verifying HTTP 200 status and latency thresholds.",
    folder: "Engineering Specs",
    format: "code",
    language: "typescript",
    visibility: "private",
    content: `export type ProbeResult = {
  endpoint: string;
  ok: boolean;
  status: number;
  latencyMs: number;
};

export async function runHealthProbe(
  endpoint: string,
  fetchFn: typeof fetch = fetch,
): Promise<ProbeResult> {
  const startedAt = Date.now();
  const res = await fetchFn(endpoint, {
    method: "GET",
    headers: { accept: "application/json" },
  });
  return {
    endpoint,
    ok: res.status === 200,
    status: res.status,
    latencyMs: Date.now() - startedAt,
  };
}
`,
  },
  {
    slug: "onboarding-runbook",
    importKey: "reviewer-sandbox:onboarding-runbook",
    title: "Customer Onboarding Runbook",
    description:
      "Checklist for welcoming new teams, configuring folders, and connecting AI assistants safely.",
    folder: "Operations",
    format: "markdown",
    visibility: "private",
    content: `# Customer Onboarding Runbook

## Day 1 Setup
- Create top-level folders for Launch Planning, Engineering Specs, and Operations.
- Confirm default visibility for new artifacts remains set to **Private**.
- Review workspace membership roles so only admins manage workspace settings.

## Connecting AI Assistants
- Connect via OAuth 2.1 PKCE using the workspace's HTTPS MCP endpoint.
- Verify read-only tools (\`list_artifacts\`, \`search_artifacts\`, \`get_artifact\`) return only pages accessible to the signed-in member.
- Remind team members that sharing or making private artifacts public requires explicit confirmation.
`,
  },
  {
    slug: "incident-triage",
    importKey: "reviewer-sandbox:incident-triage",
    title: "Incident Triage Playbook",
    description:
      "Severity definitions, initial response steps, and post-incident review checklist.",
    folder: "Operations",
    format: "markdown",
    visibility: "private",
    content: `# Incident Triage Playbook

## Severity Levels
- **SEV-1**: Broad workspace unavailability or authorization regression. Immediate response and rollback.
- **SEV-2**: Degraded search latency or elevated 5xx error rates affecting a subset of workspaces.
- **SEV-3**: Minor visual defect or non-blocking tooling issue tracked in normal sprint triage.

## First 15 Minutes
1. Confirm scope using health probes and edge error metrics.
2. Assign Incident Commander and Communications Lead roles.
3. Flip the relevant feature flag off or revert the last deployment if customer impact is active.

## Follow-Up
- Publish a private post-incident summary within 48 hours capturing timeline, root cause, and preventative tests.
`,
  },
] as const;

export const REVIEWER_SEED_COMMENTS: readonly SeedCommentSpec[] = [
  {
    artifactSlug: "launch-readiness",
    marker: "monitoring alert thresholds",
    body: "Could SRE confirm that the 5xx and latency monitoring alert thresholds are verified in staging before Stage 1 begins?",
    replies: [
      "Staging alert dry-run is scheduled for today; we will mark Section 4 green once the synthetic probe alert fires as expected.",
    ],
  },
] as const;

export const REVIEWER_SEED_ASKS: readonly SeedAskSpec[] = [
  {
    artifactSlug: "launch-readiness",
    question: "Which rollout cadence should we use for Q2 release day?",
    body: "Please confirm our Q2 launch readiness rollout cadence so operations can lock the release schedule.",
    options: [
      {
        id: "staged",
        label: "Staged 10% -> 50% -> 100% over 48 hours",
        detail: "Observe telemetry at each cohort before expanding traffic.",
      },
      {
        id: "full",
        label: "Single-step 100% cutover",
        detail: "Enable for all workspaces immediately at release time.",
      },
    ],
    recommended: {
      optionId: "staged",
      why: "Limits blast radius while giving telemetry dashboards 24 hours per stage.",
    },
    answerOptionId: "staged",
  },
  {
    artifactSlug: "launch-readiness",
    question:
      "Should public release documentation publish 24 hours before or at release cutover?",
    body: "Confirm public documentation timing for the Q2 launch.",
    options: [
      {
        id: "before",
        label: "Publish docs 24 hours before cutover",
        detail: "Gives early-access teams reference material ahead of rollout.",
      },
      {
        id: "at_cutover",
        label: "Publish docs at 100% cutover",
        detail: "Keeps documentation synchronized with general availability.",
      },
    ],
    recommended: {
      optionId: "at_cutover",
      why: "Avoids confusion for workspaces still waiting on staged rollout.",
    },
  },
] as const;

function b64urlEncode(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64url");
}

/**
 * Generates a PBKDF2-SHA256 password hash matching apps/server/src/auth/reviewer.ts:
 * `pbkdf2_sha256$100000$<salt_b64url>$<key_b64url>`.
 */
export async function hashReviewerPassword(
  password: string,
  salt?: Uint8Array,
): Promise<string> {
  if (
    typeof password !== "string" ||
    password.length === 0 ||
    password.length > PASSWORD_MAX_LEN
  ) {
    throw new Error("Invalid password length");
  }
  const saltBytes = salt
    ? new Uint8Array(salt)
    : new Uint8Array(randomBytes(16));
  if (saltBytes.length < SALT_MIN_BYTES || saltBytes.length > SALT_MAX_BYTES) {
    throw new Error("Invalid salt length");
  }
  const baseKey = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(password),
    "PBKDF2",
    false,
    ["deriveBits"],
  );
  const bits = await crypto.subtle.deriveBits(
    {
      name: "PBKDF2",
      hash: "SHA-256",
      salt: saltBytes as Uint8Array<ArrayBuffer>,
      iterations: PBKDF2_ITERATIONS,
    },
    baseKey,
    KEY_BYTES * 8,
  );
  return `pbkdf2_sha256$${PBKDF2_ITERATIONS}$${b64urlEncode(saltBytes)}$${b64urlEncode(new Uint8Array(bits))}`;
}

export type SeedOptions = {
  hashPassword?: boolean;
  baseUrl?: string;
  reviewerEmail?: string;
  passwordFile?: string;
  tokenFile?: string;
  apply: boolean;
};

export type SeedResult = {
  folders: Record<string, string>;
  artifacts: Record<string, { id: string; version: number; created: boolean }>;
  commentsCreated: number;
  asksCreated: number;
  decisionsRecorded: number;
};

export function parseArgs(argv: string[], env: NodeJS.ProcessEnv): SeedOptions {
  let hashPassword = false;
  let baseUrl = env.OA_URL;
  let reviewerEmail = env.REVIEWER_LOGIN_EMAIL;
  let passwordFile: string | undefined;
  let tokenFile: string | undefined;
  let apply = false;

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--hash-password") hashPassword = true;
    else if (a === "--apply") apply = true;
    else if (a === "--base-url") baseUrl = argv[++i];
    else if (a === "--reviewer-email") reviewerEmail = argv[++i];
    else if (a === "--password-file") passwordFile = argv[++i];
    else if (a === "--token-file") tokenFile = argv[++i];
    else
      throw new Error(
        a?.startsWith("--")
          ? `unknown option ${a}`
          : `unexpected argument ${a}`,
      );
  }

  if (hashPassword) {
    return { hashPassword: true, passwordFile, apply: false };
  }
  if (!baseUrl) throw new Error("missing --base-url (or OA_URL)");
  const parsed = new URL(baseUrl);
  if (
    parsed.protocol !== "https:" &&
    parsed.hostname !== "localhost" &&
    parsed.hostname !== "127.0.0.1" &&
    !parsed.hostname.endsWith(".localhost")
  ) {
    throw new Error("--base-url must be https (or localhost)");
  }
  if (!reviewerEmail?.trim()) {
    throw new Error("missing --reviewer-email (or REVIEWER_LOGIN_EMAIL)");
  }
  return {
    baseUrl: parsed.origin,
    reviewerEmail: reviewerEmail.trim(),
    passwordFile,
    tokenFile,
    apply,
  };
}

function readSecret(
  filePath: string | undefined,
  envValue: string | undefined,
  label: string,
): string {
  const raw = filePath
    ? readFileSync(filePath, "utf8").split(/\r?\n/)[0]
    : envValue;
  const trimmed = raw?.trim();
  if (!trimmed) throw new Error(`missing ${label}`);
  return trimmed;
}

function contentHash(spec: SeedArtifactSpec): string {
  return createHash("sha256")
    .update(
      JSON.stringify({
        title: spec.title,
        description: spec.description,
        format: spec.format,
        language: spec.language ?? null,
        visibility: spec.visibility,
        content: spec.content,
      }),
    )
    .digest("hex")
    .slice(0, 16);
}

function extractSessionCookie(res: Response): string {
  const cookies =
    typeof res.headers.getSetCookie === "function"
      ? res.headers.getSetCookie()
      : [res.headers.get("set-cookie") ?? ""];
  for (const line of cookies) {
    const pair = line.split(";")[0]?.trim() ?? "";
    if (/^(?:__Host-)?oa_session=/.test(pair)) return pair;
  }
  throw new Error("reviewer login did not return a session cookie");
}

function parseMcpJsonRpc(text: string): unknown {
  const trimmed = text.trim();
  if (trimmed.startsWith("{")) return JSON.parse(trimmed);
  for (const line of trimmed.split(/\r?\n/)) {
    if (line.startsWith("data:")) {
      const payload = line.slice(5).trim();
      if (payload.startsWith("{")) return JSON.parse(payload);
    }
  }
  throw new Error(`unparseable MCP response: ${trimmed.slice(0, 200)}`);
}

/**
 * Seeds the reviewer sandbox workspace idempotently using the reviewer's
 * interactive session (obtained via POST /auth/reviewer) and either an existing
 * PAT or a short-lived PAT minted and revoked inside this run.
 */
export async function seedDirectoryReviewer(opts: {
  baseUrl: string;
  reviewerEmail: string;
  reviewerPassword: string;
  token?: string;
  fetchFn?: typeof fetch;
  log?: (line: string) => void;
}): Promise<SeedResult> {
  const origin = new URL(opts.baseUrl).origin;
  const fetchFn = opts.fetchFn ?? fetch;
  const log = opts.log ?? (() => {});

  // 1. Sign in via POST /auth/reviewer (JSON) to get an interactive browser session cookie.
  const loginRes = await fetchFn(`${origin}/auth/reviewer`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      origin,
      "sec-fetch-site": "same-origin",
      "x-oa-request": "1",
    },
    body: JSON.stringify({
      email: opts.reviewerEmail,
      password: opts.reviewerPassword,
      next: "/",
    }),
  });
  if (!loginRes.ok) {
    throw new Error(
      `reviewer sign-in failed: HTTP ${loginRes.status} ${(await loginRes.text()).slice(0, 200)}`,
    );
  }
  const sessionCookie = extractSessionCookie(loginRes);

  const sessionCall = async (
    method: string,
    path: string,
    body?: unknown,
  ): Promise<{ status: number; data: unknown }> => {
    const headers: Record<string, string> = {
      cookie: sessionCookie,
      origin,
      "sec-fetch-site": "same-origin",
      "x-oa-request": "1",
    };
    if (body !== undefined) headers["content-type"] = "application/json";
    const r = await fetchFn(`${origin}${path}`, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await r.text();
    const data = text ? JSON.parse(text) : null;
    return { status: r.status, data };
  };

  // Obtain or mint a temporary PAT so we can create Ask cards via MCP add_comment.
  let pat = opts.token;
  let tempPatId: string | null = null;
  if (!pat) {
    const created = await sessionCall("POST", "/api/v1/tokens", {
      label: "directory-reviewer-seeder",
    });
    if (created.status !== 201 && created.status !== 200) {
      throw new Error(
        `failed to create temporary seeder token: HTTP ${created.status}`,
      );
    }
    const tok = created.data as { id: string; token: string };
    pat = tok.token;
    tempPatId = tok.id;
  }

  const mcpCall = async (toolName: string, args: Record<string, unknown>) => {
    const r = await fetchFn(`${origin}/mcp`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${pat}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: toolName, arguments: args },
      }),
    });
    const text = await r.text();
    if (!r.ok) {
      throw new Error(
        `MCP ${toolName} failed: HTTP ${r.status} ${text.slice(0, 200)}`,
      );
    }
    const msg = parseMcpJsonRpc(text) as {
      error?: { message?: string };
      result?: {
        isError?: boolean;
        structuredContent?: unknown;
        content?: unknown;
      };
    };
    if (msg.error || msg.result?.isError) {
      throw new Error(
        `MCP ${toolName} error: ${JSON.stringify(msg.error ?? msg.result).slice(0, 300)}`,
      );
    }
    return msg.result?.structuredContent as Record<string, unknown> | undefined;
  };

  try {
    // 2. Ensure top-level folders exist idempotently.
    const folders: Record<string, string> = {};
    const existingFoldersRes = await sessionCall("GET", "/api/v1/folders");
    if (existingFoldersRes.status !== 200) {
      throw new Error(
        `failed to list folders: HTTP ${existingFoldersRes.status}`,
      );
    }
    const folderItems = (
      existingFoldersRes.data as { items: Array<{ id: string; name: string }> }
    ).items;
    for (const name of REVIEWER_SEED_FOLDERS) {
      const hit = folderItems.find((f) => f.name === name);
      if (hit) {
        folders[name] = hit.id;
        log(`folder exists: ${name} (${hit.id})`);
        continue;
      }
      const mk = await sessionCall("POST", "/api/v1/folders", { name });
      if (mk.status !== 201 && mk.status !== 200) {
        throw new Error(`failed to create folder ${name}: HTTP ${mk.status}`);
      }
      const createdFolder = mk.data as { id: string };
      folders[name] = createdFolder.id;
      log(`folder created: ${name} (${createdFolder.id})`);
    }

    // 3. Seed artifacts idempotently (importKey first, title-match fallback if importKey flag is off).
    const artifacts: SeedResult["artifacts"] = {};
    let useImportKey = true;
    let existingByTitle: Map<
      string,
      { id: string; currentVersion: number; folderId?: string | null }
    > | null = null;

    const loadExistingByTitle = async () => {
      if (existingByTitle) return existingByTitle;
      const listed = await sessionCall(
        "GET",
        "/api/v1/artifacts?scope=mine&limit=100",
      );
      if (listed.status !== 200) {
        throw new Error(`failed to list artifacts: HTTP ${listed.status}`);
      }
      const items = (
        listed.data as {
          items: Array<{
            id: string;
            title: string;
            currentVersion: number;
            folderId?: string | null;
          }>;
        }
      ).items;
      existingByTitle = new Map(items.map((a) => [a.title, a]));
      return existingByTitle;
    };

    for (const spec of REVIEWER_SEED_ARTIFACTS) {
      const msg = `seed:${contentHash(spec)}`;
      const folderId = folders[spec.folder];
      let published: { id: string; version: number; created: boolean } | null =
        null;

      if (useImportKey) {
        const res = await sessionCall("POST", "/api/v1/artifacts", {
          importKey: spec.importKey,
          title: spec.title,
          description: spec.description,
          format: spec.format,
          ...(spec.language ? { language: spec.language } : {}),
          content: spec.content,
          visibility: spec.visibility,
          comments: "signed-in",
          folderId,
          message: msg,
        });
        if (res.status === 201 || res.status === 200) {
          const out = res.data as { id: string; version: number };
          published = {
            id: out.id,
            version: out.version,
            created: out.version === 1,
          };
          log(
            `artifact synced via importKey: ${spec.slug} (${out.id} v${out.version})`,
          );
        } else {
          const err = res.data as {
            error?: { details?: { path?: string } };
          } | null;
          if (res.status === 400 && err?.error?.details?.path === "importKey") {
            useImportKey = false;
          } else {
            throw new Error(
              `failed to publish ${spec.slug}: HTTP ${res.status} ${JSON.stringify(res.data).slice(0, 200)}`,
            );
          }
        }
      }

      if (!published) {
        const map = await loadExistingByTitle();
        const hit = map.get(spec.title);
        if (hit) {
          const vers = await sessionCall(
            "GET",
            `/api/v1/artifacts/${encodeURIComponent(hit.id)}/versions`,
          );
          const latestMsg =
            vers.status === 200
              ? ((vers.data as Array<{ message?: string | null }>)[0]
                  ?.message ?? null)
              : null;
          if (latestMsg === msg) {
            published = {
              id: hit.id,
              version: hit.currentVersion,
              created: false,
            };
            log(
              `artifact unchanged: ${spec.slug} (${hit.id} v${hit.currentVersion})`,
            );
          } else {
            const upd = await sessionCall(
              "POST",
              `/api/v1/artifacts/${encodeURIComponent(hit.id)}/versions`,
              {
                title: spec.title,
                description: spec.description,
                format: spec.format,
                ...(spec.language ? { language: spec.language } : {}),
                content: spec.content,
                visibility: spec.visibility,
                comments: "signed-in",
                message: msg,
              },
            );
            if (upd.status !== 201 && upd.status !== 200) {
              throw new Error(
                `failed to update ${spec.slug}: HTTP ${upd.status}`,
              );
            }
            const out = upd.data as { id: string; version: number };
            published = { id: out.id, version: out.version, created: false };
            log(`artifact updated: ${spec.slug} (${out.id} v${out.version})`);
          }
        } else {
          const cr = await sessionCall("POST", "/api/v1/artifacts", {
            title: spec.title,
            description: spec.description,
            format: spec.format,
            ...(spec.language ? { language: spec.language } : {}),
            content: spec.content,
            visibility: spec.visibility,
            comments: "signed-in",
            folderId,
            message: msg,
          });
          if (cr.status !== 201 && cr.status !== 200) {
            throw new Error(
              `failed to create ${spec.slug}: HTTP ${cr.status} ${JSON.stringify(cr.data).slice(0, 200)}`,
            );
          }
          const out = cr.data as { id: string; version: number };
          published = { id: out.id, version: out.version, created: true };
          log(`artifact created: ${spec.slug} (${out.id} v${out.version})`);
        }
      }

      artifacts[spec.slug] = published;
    }

    // 4. Seed open review comments and Ask cards (with recorded reviewer decision) idempotently.
    let commentsCreated = 0;
    let asksCreated = 0;
    let decisionsRecorded = 0;

    type ThreadInfo = {
      id: string;
      status: string;
      comments: Array<{
        id: string;
        body: string;
        ask?: { question: string; answer?: unknown } | null;
      }>;
    };

    const threadsCache = new Map<string, ThreadInfo[]>();
    const getThreads = async (artifactId: string): Promise<ThreadInfo[]> => {
      const cached = threadsCache.get(artifactId);
      if (cached) return cached;
      const res = await sessionCall(
        "GET",
        `/api/v1/artifacts/${encodeURIComponent(artifactId)}/comments?status=all`,
      );
      if (res.status !== 200) {
        throw new Error(
          `failed to list comments on ${artifactId}: HTTP ${res.status}`,
        );
      }
      const list = ((res.data as { threads?: ThreadInfo[] }).threads ??
        []) as ThreadInfo[];
      threadsCache.set(artifactId, list);
      return list;
    };

    for (const spec of REVIEWER_SEED_COMMENTS) {
      const art = artifacts[spec.artifactSlug];
      if (!art) continue;
      const existing = await getThreads(art.id);
      const already = existing.some((t) =>
        t.comments.some((c) => c.body.includes(spec.marker)),
      );
      if (already) {
        log(`comment thread exists on ${spec.artifactSlug}`);
        continue;
      }
      const created = await sessionCall(
        "POST",
        `/api/v1/artifacts/${encodeURIComponent(art.id)}/comments`,
        { anchor: { kind: "note" }, body: spec.body },
      );
      if (created.status !== 201 && created.status !== 200) {
        throw new Error(
          `failed to create comment thread on ${spec.artifactSlug}: HTTP ${created.status}`,
        );
      }
      const thread = created.data as { id: string };
      commentsCreated++;
      for (const reply of spec.replies ?? []) {
        const rep = await sessionCall(
          "POST",
          `/api/v1/artifacts/${encodeURIComponent(art.id)}/comments/${encodeURIComponent(thread.id)}/replies`,
          { body: reply },
        );
        if (rep.status !== 201 && rep.status !== 200) {
          throw new Error(
            `failed to create reply on ${spec.artifactSlug}: HTTP ${rep.status}`,
          );
        }
      }
      log(`comment thread created on ${spec.artifactSlug} (${thread.id})`);
    }

    for (const askSpec of REVIEWER_SEED_ASKS) {
      const art = artifacts[askSpec.artifactSlug];
      if (!art) continue;
      const existing = await getThreads(art.id);
      const hitThread = existing.find((t) =>
        t.comments.some((c) => c.ask?.question === askSpec.question),
      );
      let threadId: string;
      let commentId: string;
      let alreadyAnswered = false;

      if (hitThread) {
        threadId = hitThread.id;
        const askComment = hitThread.comments.find(
          (c) => c.ask?.question === askSpec.question,
        );
        if (!askComment) {
          throw new Error(`missing ask comment in thread ${threadId}`);
        }
        commentId = askComment.id;
        alreadyAnswered = Boolean(askComment.ask?.answer);
        log(`ask card exists on ${askSpec.artifactSlug} (${threadId})`);
      } else {
        const out = await mcpCall("add_comment", {
          id: art.id,
          anchor: { kind: "note" },
          body: askSpec.body,
          ask: {
            question: askSpec.question,
            options: askSpec.options,
            ...(askSpec.recommended
              ? { recommended: askSpec.recommended }
              : {}),
            to: [{ key: "me" }],
          },
        });
        threadId = String(out?.threadId ?? "");
        commentId = String(out?.commentId ?? "");
        if (!threadId || !commentId) {
          throw new Error(
            `MCP add_comment did not return threadId/commentId for ask on ${askSpec.artifactSlug}`,
          );
        }
        asksCreated++;
        log(`ask card created on ${askSpec.artifactSlug} (${threadId})`);
      }

      if (askSpec.answerOptionId && !alreadyAnswered) {
        const ans = await sessionCall(
          "POST",
          `/api/v1/artifacts/${encodeURIComponent(art.id)}/comments/${encodeURIComponent(threadId)}/comments/${encodeURIComponent(commentId)}/answer`,
          { optionId: askSpec.answerOptionId },
        );
        if (ans.status !== 200 && ans.status !== 201) {
          throw new Error(
            `failed to record decision on ${askSpec.artifactSlug}: HTTP ${ans.status} ${JSON.stringify(ans.data).slice(0, 200)}`,
          );
        }
        decisionsRecorded++;
        log(
          `decision recorded on ${askSpec.artifactSlug} (${askSpec.answerOptionId})`,
        );
      }
    }

    return {
      folders,
      artifacts,
      commentsCreated,
      asksCreated,
      decisionsRecorded,
    };
  } finally {
    if (tempPatId) {
      await sessionCall(
        "DELETE",
        `/api/v1/tokens/${encodeURIComponent(tempPatId)}`,
      ).catch(() => {});
    }
  }
}

export async function run(
  opts: SeedOptions,
  env: NodeJS.ProcessEnv,
  log: (line: string) => void,
  fetchFn: typeof fetch = fetch,
): Promise<number> {
  if (opts.hashPassword) {
    const password = readSecret(
      opts.passwordFile,
      env.REVIEWER_PASSWORD,
      "--password-file or REVIEWER_PASSWORD",
    );
    log(await hashReviewerPassword(password));
    return 0;
  }

  if (!opts.apply) {
    log(`dry run for ${opts.baseUrl} (${opts.reviewerEmail})`);
    log(
      `would ensure ${REVIEWER_SEED_FOLDERS.length} folders: ${REVIEWER_SEED_FOLDERS.join(", ")}`,
    );
    for (const a of REVIEWER_SEED_ARTIFACTS) {
      log(
        `would seed private ${a.format} artifact "${a.title}" (${a.importKey}) in "${a.folder}"`,
      );
    }
    log(
      `would ensure ${REVIEWER_SEED_COMMENTS.length} open comment thread(s) and ${REVIEWER_SEED_ASKS.length} Ask card(s) (1 answered decision)`,
    );
    log("dry run: nothing changed; pass --apply to seed");
    return 0;
  }

  const password = readSecret(
    opts.passwordFile,
    env.REVIEWER_PASSWORD,
    "--password-file or REVIEWER_PASSWORD",
  );
  const token =
    opts.tokenFile || env.OA_TOKEN
      ? readSecret(opts.tokenFile, env.OA_TOKEN, "--token-file or OA_TOKEN")
      : undefined;

  const result = await seedDirectoryReviewer({
    baseUrl: opts.baseUrl as string,
    reviewerEmail: opts.reviewerEmail as string,
    reviewerPassword: password,
    token,
    fetchFn,
    log,
  });
  log(
    `seeded ${Object.keys(result.artifacts).length} artifacts, ${Object.keys(result.folders).length} folders, ${result.commentsCreated} new comment thread(s), ${result.asksCreated} new ask(s), ${result.decisionsRecorded} new decision(s)`,
  );
  return 0;
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  try {
    const opts = parseArgs(process.argv.slice(2), process.env);
    process.exitCode = await run(opts, process.env, (l) => console.log(l));
  } catch (e) {
    console.error((e as Error).message);
    process.exitCode = 1;
  }
}
