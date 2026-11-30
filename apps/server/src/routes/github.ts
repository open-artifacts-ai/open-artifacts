import {
  GITHUB_WEBHOOK_PATH,
  GithubAppManifestInputSchema,
  GithubGetChecksInputSchema,
  GithubGetDiffInputSchema,
  GithubGetFileInputSchema,
  GithubGetPrInputSchema,
  GithubListReleasesInputSchema,
  GithubRepoAccessPutSchema,
  GithubRepoPatchSchema,
  GithubRepoPutSchema,
  parseGithubRepoFullName,
  R,
} from "@oa/shared";
import type { Context } from "hono";
import { getCookie } from "hono/cookie";
import {
  caller,
  capOfCaller,
  interactiveSession,
  requireUser,
} from "../auth/authz.js";
import { orgCan } from "../auth/policy.js";
import { jsonBody, readCapped } from "../http/body.js";
import { ApiError } from "../http/errors.js";
import { type AppEnv, execCtx } from "../http/middleware.js";
import {
  deleteGithubRepo,
  GITHUB_WEBHOOK_MAX_BYTES,
  getGithubRepoView,
  handleGithubWebhook,
  listGithubEvents,
  listGithubRepos,
  patchGithubRepo,
  putGithubRepo,
  setGithubRepoAccess,
} from "../services/github.js";
import {
  clearManifestCookie,
  disconnectGithubApp,
  finishGithubAppManifest,
  getGithubAppStatus,
  manifestCookieName,
  SETTINGS_INTEGRATIONS,
  startGithubAppManifest,
  verifyGithubAppPermissions,
} from "../services/github-app.js";
import {
  readGithubChecks,
  readGithubDiff,
  readGithubFile,
  readGithubPullRequest,
  readGithubReleases,
} from "../services/github-reads.js";
import type { AppType } from "./index.js";

const GITHUB_REPOS_ADMIN = R.githubRepos;
const GITHUB_REPO_ADMIN = "/api/v1/integrations/github/repos/:owner/:name";
const GITHUB_REPO_ACCESS_ADMIN =
  "/api/v1/integrations/github/repos/:owner/:name/access";
const GITHUB_REPO_PULL =
  "/api/v1/integrations/github/repos/:owner/:name/pulls/:number";
const GITHUB_REPO_CHECKS =
  "/api/v1/integrations/github/repos/:owner/:name/checks";
const GITHUB_REPO_RELEASES =
  "/api/v1/integrations/github/repos/:owner/:name/releases";
const GITHUB_REPO_CONTENTS =
  "/api/v1/integrations/github/repos/:owner/:name/contents";
const GITHUB_REPO_DIFF = "/api/v1/integrations/github/repos/:owner/:name/diff";

function requireGithubManager(c: Context<AppEnv>) {
  const user = requireUser(c);
  if (!orgCan(user, "github.manage", { cap: capOfCaller(caller(c)) })) {
    throw new ApiError("not_found", "Not found");
  }
  return user;
}

function requireInteractiveManager(c: Context<AppEnv>) {
  const user = requireGithubManager(c);
  if (!interactiveSession(c)) {
    throw new ApiError("forbidden", "Browser session required");
  }
  return user;
}

function requireGithubReader(c: Context<AppEnv>) {
  const user = requireUser(c);
  const who = caller(c);
  if (!orgCan(user, "github.read", { cap: capOfCaller(who) })) {
    throw new ApiError("not_found", "Not found");
  }
  return { user, who };
}

function repoFromParams(c: Context<AppEnv>): string {
  const owner = c.req.param("owner") ?? "";
  const name = c.req.param("name") ?? "";
  return `${owner}/${name}`;
}

function parseIntParam(raw: string | undefined): number | undefined {
  if (raw === undefined || raw === "") return undefined;
  if (!/^[1-9]\d{0,9}$/.test(raw)) {
    throw new ApiError("bad_request", "Invalid numeric parameter");
  }
  return Number(raw);
}

const redirect = (location: string, cookie?: string) =>
  new Response(null, {
    status: 302,
    headers: {
      location,
      "cache-control": "no-store",
      "referrer-policy": "no-referrer",
      ...(cookie ? { "set-cookie": cookie } : {}),
    },
  });

export function mountGithub(app: AppType): void {
  // Public signed webhook endpoint (outside /api/v1 and SESSION_PATHS): verifies
  // X-Hub-Signature-256 over exact raw bytes BEFORE parsing JSON; 401 with zero
  // detail otherwise. Answers 2xx fast and fans out in waitUntil.
  app.post(GITHUB_WEBHOOK_PATH, async (c) => {
    const sig = c.req.header("x-hub-signature-256");
    if (!sig) {
      await c.req.raw.body?.cancel().catch(() => {});
      return new Response(null, { status: 401 });
    }
    const rawBody = await readCapped(
      c,
      GITHUB_WEBHOOK_MAX_BYTES,
      "Webhook body too large",
    );
    const out = await handleGithubWebhook(c.env, rawBody, {
      signature256: sig,
      event: c.req.header("x-github-event"),
      deliveryId: c.req.header("x-github-delivery"),
    });
    if (out.status === 429) {
      throw new ApiError("rate_limited", "Too many webhook requests");
    }
    if (!("body" in out)) {
      return new Response(null, { status: out.status });
    }
    if (out.background) {
      const ctx = execCtx(c);
      if (ctx) ctx.waitUntil(out.background);
      else await out.background;
    }
    return c.json(out.body, out.status);
  });

  // Owner/admin GitHub App manifest setup, verification & disconnect
  app.get(R.githubApp, async (c) => {
    requireGithubManager(c);
    return c.json(await getGithubAppStatus(c.env));
  });

  app.post(R.githubAppManifest, async (c) => {
    const actor = requireInteractiveManager(c);
    const body = await jsonBody(c, GithubAppManifestInputSchema);
    const { cookie, ...view } = await startGithubAppManifest(
      c.env,
      actor,
      body,
    );
    c.header("set-cookie", cookie);
    c.header("cache-control", "no-store");
    return c.json(view);
  });

  app.get(R.githubAppCallback, async (c) => {
    const user = requireUser(c);
    const clear = clearManifestCookie(c.env);
    if (
      !interactiveSession(c) ||
      !orgCan(user, "github.manage", { cap: capOfCaller(caller(c)) })
    ) {
      return redirect(
        `${SETTINGS_INTEGRATIONS}?github_error=unauthorized`,
        clear,
      );
    }
    const rawCookie = getCookie(c, manifestCookieName(c.env));
    const q = c.req.query();
    const { location } = await finishGithubAppManifest(c.env, user, {
      code: q.code,
      state: q.state,
      rawCookie,
    });
    return redirect(location, clear);
  });

  app.post(R.githubAppVerify, async (c) => {
    const actor = requireInteractiveManager(c);
    return c.json(await verifyGithubAppPermissions(c.env, actor));
  });

  app.delete(R.githubApp, async (c) => {
    const actor = requireInteractiveManager(c);
    await disconnectGithubApp(c.env, actor);
    return c.body(null, 204);
  });

  // Owner/admin repo CRUD & ACLs
  app.get(GITHUB_REPOS_ADMIN, async (c) => {
    requireGithubManager(c);
    return c.json(await listGithubRepos(c.env));
  });

  app.put(GITHUB_REPOS_ADMIN, async (c) => {
    const actor = requireGithubManager(c);
    const body = await jsonBody(c, GithubRepoPutSchema);
    return c.json(await putGithubRepo(c.env, actor, body));
  });

  app.get(GITHUB_REPO_ADMIN, async (c) => {
    requireGithubManager(c);
    const parsed = parseGithubRepoFullName(repoFromParams(c));
    if (!parsed) throw new ApiError("bad_request", "Invalid GitHub repository");
    return c.json(await getGithubRepoView(c.env, parsed));
  });

  app.patch(GITHUB_REPO_ADMIN, async (c) => {
    const actor = requireGithubManager(c);
    const body = await jsonBody(c, GithubRepoPatchSchema);
    return c.json(await patchGithubRepo(c.env, actor, repoFromParams(c), body));
  });

  app.put(GITHUB_REPO_ACCESS_ADMIN, async (c) => {
    const actor = requireGithubManager(c);
    const body = await jsonBody(c, GithubRepoAccessPutSchema);
    return c.json(
      await setGithubRepoAccess(c.env, actor, repoFromParams(c), body.userIds),
    );
  });

  app.delete(GITHUB_REPO_ADMIN, async (c) => {
    const actor = requireGithubManager(c);
    const parsed = parseGithubRepoFullName(repoFromParams(c));
    if (!parsed) throw new ApiError("bad_request", "Invalid GitHub repository");
    await deleteGithubRepo(c.env, parsed, actor);
    return c.body(null, 204);
  });

  // Member shared server-side reads (#2619 Step 2)
  app.get(GITHUB_REPO_PULL, async (c) => {
    const { who } = requireGithubReader(c);
    const prNumber = parseIntParam(c.req.param("number"));
    const sha = c.req.query("sha");
    const parsed = GithubGetPrInputSchema.safeParse({
      repo: repoFromParams(c),
      prNumber,
      ...(sha ? { sha } : {}),
    });
    if (!parsed.success) throw new ApiError("bad_request", "Invalid PR query");
    return c.json(
      await readGithubPullRequest(c.env, who, parsed.data, {
        exec: execCtx(c),
      }),
    );
  });

  app.get(GITHUB_REPO_CHECKS, async (c) => {
    const { who } = requireGithubReader(c);
    const q = c.req.query();
    const parsed = GithubGetChecksInputSchema.safeParse({
      repo: repoFromParams(c),
      prNumber: parseIntParam(q.prNumber),
      sha: q.sha || undefined,
      ref: q.ref || undefined,
      runId: parseIntParam(q.runId),
    });
    if (!parsed.success) {
      throw new ApiError("bad_request", "Invalid checks query");
    }
    return c.json(
      await readGithubChecks(c.env, who, parsed.data, { exec: execCtx(c) }),
    );
  });

  app.get(GITHUB_REPO_RELEASES, async (c) => {
    const { who } = requireGithubReader(c);
    const q = c.req.query();
    const parsed = GithubListReleasesInputSchema.safeParse({
      repo: repoFromParams(c),
      kind: q.kind || undefined,
      limit: parseIntParam(q.limit),
    });
    if (!parsed.success) {
      throw new ApiError("bad_request", "Invalid releases query");
    }
    return c.json(
      await readGithubReleases(c.env, who, parsed.data, { exec: execCtx(c) }),
    );
  });

  app.get(GITHUB_REPO_CONTENTS, async (c) => {
    const { who } = requireGithubReader(c);
    const q = c.req.query();
    const parsed = GithubGetFileInputSchema.safeParse({
      repo: repoFromParams(c),
      sha: q.sha ?? "",
      path: q.path ?? "",
    });
    if (!parsed.success) {
      throw new ApiError("bad_request", "Invalid file query");
    }
    return c.json(
      await readGithubFile(c.env, who, parsed.data, { exec: execCtx(c) }),
    );
  });

  app.get(GITHUB_REPO_DIFF, async (c) => {
    const { who } = requireGithubReader(c);
    const q = c.req.query();
    const parsed = GithubGetDiffInputSchema.safeParse({
      repo: repoFromParams(c),
      prNumber: parseIntParam(q.prNumber),
      sha: q.sha || undefined,
    });
    if (!parsed.success) {
      throw new ApiError("bad_request", "Invalid diff query");
    }
    return c.json(
      await readGithubDiff(c.env, who, parsed.data, { exec: execCtx(c) }),
    );
  });

  app.get(R.githubEvents, async (c) => {
    const { user } = requireGithubReader(c);
    const repo = c.req.query("repo");
    const limit = parseIntParam(c.req.query("limit"));
    return c.json(await listGithubEvents(c.env, user, { repo, limit }));
  });
}
