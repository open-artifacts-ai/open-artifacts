import {
  GITHUB_WEBHOOK_PATH,
  GithubRepoAccessPutSchema,
  GithubRepoPutSchema,
  parseGithubRepoFullName,
  R,
} from "@oa/shared";
import { caller, capOfCaller, requireUser } from "../auth/authz.js";
import { orgCan } from "../auth/policy.js";
import { jsonBody, readCapped } from "../http/body.js";
import { ApiError } from "../http/errors.js";
import { execCtx } from "../http/middleware.js";
import {
  deleteGithubRepo,
  GITHUB_WEBHOOK_MAX_BYTES,
  handleGithubWebhook,
  listGithubEvents,
  listGithubRepos,
  putGithubRepo,
  setGithubRepoAccess,
} from "../services/github.js";
import type { AppType } from "./index.js";

const GITHUB_REPOS_ADMIN = R.githubRepos;
const GITHUB_REPO_ADMIN = "/api/v1/integrations/github/repos/:owner/:name";
const GITHUB_REPO_ACCESS_ADMIN =
  "/api/v1/integrations/github/repos/:owner/:name/access";

function requireGithubManager(c: Parameters<typeof requireUser>[0]) {
  const user = requireUser(c);
  if (!orgCan(user, "github.manage", { cap: capOfCaller(caller(c)) })) {
    throw new ApiError("not_found", "Not found");
  }
  return user;
}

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
    const out = await handleGithubWebhook(envOf(c), rawBody, {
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

  app.get(GITHUB_REPOS_ADMIN, async (c) => {
    requireGithubManager(c);
    return c.json(await listGithubRepos(c.env));
  });

  app.put(GITHUB_REPOS_ADMIN, async (c) => {
    const actor = requireGithubManager(c);
    const body = await jsonBody(c, GithubRepoPutSchema);
    return c.json(await putGithubRepo(c.env, actor, body));
  });

  app.put(GITHUB_REPO_ACCESS_ADMIN, async (c) => {
    const actor = requireGithubManager(c);
    const owner = c.req.param("owner") ?? "";
    const name = c.req.param("name") ?? "";
    const body = await jsonBody(c, GithubRepoAccessPutSchema);
    return c.json(
      await setGithubRepoAccess(c.env, actor, `${owner}/${name}`, body.userIds),
    );
  });

  app.delete(GITHUB_REPO_ADMIN, async (c) => {
    requireGithubManager(c);
    const owner = c.req.param("owner") ?? "";
    const name = c.req.param("name") ?? "";
    const full = `${owner}/${name}`;
    const parsed = parseGithubRepoFullName(full);
    if (!parsed) throw new ApiError("bad_request", "Invalid GitHub repository");
    await deleteGithubRepo(c.env, parsed);
    return c.body(null, 204);
  });

  app.get(R.githubEvents, async (c) => {
    const user = requireUser(c);
    if (!orgCan(user, "github.read", { cap: capOfCaller(caller(c)) })) {
      throw new ApiError("not_found", "Not found");
    }
    const repo = c.req.query("repo");
    const limitRaw = c.req.query("limit");
    const limit =
      limitRaw && /^\d{1,3}$/.test(limitRaw) ? Number(limitRaw) : undefined;
    return c.json(await listGithubEvents(c.env, user, { repo, limit }));
  });
}

const envOf = (c: { env: Parameters<typeof listGithubRepos>[0] }) => c.env;
