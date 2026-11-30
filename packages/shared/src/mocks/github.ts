/**
 * Stateful GitHub integration mocks (#2619), backing Settings > Integrations
 * and shared repo CRUD in tests and ?mock=github dev/Playwright previews.
 */
import { type HttpHandler, HttpResponse, http } from "msw";
import type { z } from "zod";
import type { ErrorCode } from "../errors.js";
import {
  GITHUB_APP_EVENTS,
  GITHUB_APP_READ_PERMISSIONS,
  GithubAppManifestInputSchema,
  type GithubAppView,
  GithubRepoAccessPutSchema,
  GithubRepoPatchSchema,
  GithubRepoPutSchema,
  type GithubRepoView,
  parseGithubLogin,
  parseGithubRepoFullName,
} from "../github.js";
import { R } from "../routes.js";
import type { Member, Role } from "../schemas.js";

export type GithubMockOptions = {
  app?: Partial<GithubAppView>;
  repos?: GithubRepoView[];
};

type Deps = {
  hosted: boolean;
  getRole: () => Role;
  getMembers: () => readonly Member[];
  err: (code: ErrorCode, message: string, details?: unknown) => Response;
  body: <T extends z.ZodType>(
    request: Request,
    schema: T,
  ) => Promise<
    | { data: z.infer<T>; error?: undefined }
    | { error: Response; data?: undefined }
  >;
};

const EMPTY_APP: Omit<GithubAppView, "connectedRepoCount"> = {
  configured: false,
  readReady: false,
  appId: null,
  slug: null,
  permissionsOk: false,
  permissionsError: null,
  permissionsCheckedAt: null,
  hasPrivateKey: false,
};

const iso = () => new Date().toISOString();

function normalizeLogins(raw: readonly string[] | undefined): {
  logins: string[];
  error?: string;
} {
  if (!raw) return { logins: [] };
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    const parsed = parseGithubLogin(item);
    if (!parsed) return { logins: [], error: `Invalid GitHub login: ${item}` };
    if (!seen.has(parsed)) {
      seen.add(parsed);
      out.push(parsed);
    }
  }
  return { logins: out };
}

export function createGithubMock(
  opts: GithubMockOptions | undefined,
  deps: Deps,
): { handlers: HttpHandler[] } {
  let app: Omit<GithubAppView, "connectedRepoCount"> = {
    ...EMPTY_APP,
    ...(opts?.app ?? {}),
  };
  const repos: GithubRepoView[] = structuredClone(opts?.repos ?? []);

  const appView = (): GithubAppView => ({
    ...app,
    connectedRepoCount: repos.length,
  });

  const requireAdmin = () => {
    const role = deps.getRole();
    if (role !== "owner" && role !== "admin") {
      return deps.err("not_found", "Not found");
    }
    return null;
  };

  const validateAllowedUsers = (
    userIds: readonly string[],
  ): { ids: string[]; error?: Response } => {
    const activeNonGuests = new Set(
      deps
        .getMembers()
        .filter((m) => m.role !== "guest")
        .map((m) => m.id),
    );
    const ids: string[] = [];
    const seen = new Set<string>();
    for (const id of userIds) {
      if (!activeNonGuests.has(id)) {
        return {
          ids: [],
          error: deps.err(
            "bad_request",
            "Only active non-guest members can access private repositories",
          ),
        };
      }
      if (!seen.has(id)) {
        seen.add(id);
        ids.push(id);
      }
    }
    return { ids };
  };

  const repoParam = (
    params: Record<string, string | readonly string[] | undefined>,
  ) =>
    parseGithubRepoFullName(
      `${String(params.owner ?? "")}/${String(params.name ?? "")}`,
    );

  return {
    handlers: [
      http.get(`*${R.githubApp}`, () => {
        const denied = requireAdmin();
        if (denied) return denied;
        return HttpResponse.json(appView());
      }),
      http.post(`*${R.githubAppManifest}`, async ({ request }) => {
        const denied = requireAdmin();
        if (denied) return denied;
        if (deps.hosted) {
          return deps.err(
            "github_unavailable",
            "GitHub App manifest setup is only available on self-hosted instances",
          );
        }
        const r = await deps.body(request, GithubAppManifestInputSchema);
        if (r.error) return r.error;
        let org: string | null = null;
        if (r.data.organization && r.data.organization.trim() !== "") {
          org = parseGithubLogin(r.data.organization);
          if (!org || org.includes("[")) {
            return deps.err("bad_request", "Invalid GitHub organization");
          }
        }
        const origin = new URL(request.url).origin;
        const manifest = JSON.stringify({
          name: r.data.name?.trim() || "Open Artifacts Reader",
          url: origin,
          hook_attributes: {
            url: `${origin}/webhooks/github`,
            active: true,
          },
          redirect_url: `${origin}${R.githubAppCallback}`,
          public: false,
          default_permissions: GITHUB_APP_READ_PERMISSIONS,
          default_events: GITHUB_APP_EVENTS,
        });
        const actionUrl = org
          ? `https://github.com/organizations/${encodeURIComponent(org)}/settings/apps/new`
          : "https://github.com/settings/apps/new";
        return HttpResponse.json({
          actionUrl,
          manifest,
          state: "mock-manifest-state-12345",
        });
      }),
      http.post(`*${R.githubAppVerify}`, () => {
        const denied = requireAdmin();
        if (denied) return denied;
        if (deps.hosted || !app.hasPrivateKey || !app.appId) {
          return deps.err(
            "github_unavailable",
            "GitHub App credentials are not configured",
          );
        }
        app = {
          ...app,
          configured: true,
          permissionsOk: true,
          permissionsError: null,
          permissionsCheckedAt: iso(),
          readReady: true,
        };
        return HttpResponse.json(appView());
      }),
      http.delete(`*${R.githubApp}`, () => {
        const denied = requireAdmin();
        if (denied) return denied;
        app = {
          ...EMPTY_APP,
          hasPrivateKey: app.hasPrivateKey,
        };
        return new HttpResponse(null, { status: 204 });
      }),
      http.get(`*${R.githubRepos}`, () => {
        const denied = requireAdmin();
        if (denied) return denied;
        return HttpResponse.json(
          [...repos].sort((a, b) => a.repo.localeCompare(b.repo)),
        );
      }),
      http.put(`*${R.githubRepos}`, async ({ request }) => {
        const denied = requireAdmin();
        if (denied) return denied;
        const r = await deps.body(request, GithubRepoPutSchema);
        if (r.error) return r.error;
        const parsedRepo = parseGithubRepoFullName(r.data.repo);
        if (!parsedRepo) {
          return deps.err("bad_request", "Invalid GitHub repository");
        }
        const logins = normalizeLogins(r.data.insiderLogins);
        if (logins.error) return deps.err("bad_request", logins.error);
        const users = validateAllowedUsers(r.data.allowedUserIds ?? []);
        if (users.error) return users.error;
        const now = iso();
        const existing = repos.find((x) => x.repo === parsedRepo);
        if (existing) {
          existing.visibility = r.data.visibility;
          if (r.data.installationId !== undefined) {
            existing.installationId = r.data.installationId;
          }
          if (r.data.allowedUserIds !== undefined) {
            existing.allowedUserIds = users.ids;
          }
          if (r.data.insiderLogins !== undefined) {
            existing.insiderLogins = logins.logins;
          }
          existing.updatedAt = now;
          return HttpResponse.json(existing);
        }
        const created: GithubRepoView = {
          repo: parsedRepo,
          visibility: r.data.visibility,
          installationId: r.data.installationId ?? null,
          suspendedAt: null,
          allowedUserIds: users.ids,
          insiderLogins: logins.logins,
          createdAt: now,
          updatedAt: now,
        };
        repos.push(created);
        return HttpResponse.json(created);
      }),
      http.get(
        "*/api/v1/integrations/github/repos/:owner/:name",
        ({ params }) => {
          const denied = requireAdmin();
          if (denied) return denied;
          const parsed = repoParam(params);
          if (!parsed)
            return deps.err("bad_request", "Invalid GitHub repository");
          const found = repos.find((x) => x.repo === parsed);
          return found
            ? HttpResponse.json(found)
            : deps.err("not_found", "Not found");
        },
      ),
      http.patch(
        "*/api/v1/integrations/github/repos/:owner/:name",
        async ({ request, params }) => {
          const denied = requireAdmin();
          if (denied) return denied;
          const parsed = repoParam(params);
          if (!parsed)
            return deps.err("bad_request", "Invalid GitHub repository");
          const found = repos.find((x) => x.repo === parsed);
          if (!found) return deps.err("not_found", "Not found");
          const r = await deps.body(request, GithubRepoPatchSchema);
          if (r.error) return r.error;
          if (r.data.insiderLogins !== undefined) {
            const logins = normalizeLogins(r.data.insiderLogins);
            if (logins.error) return deps.err("bad_request", logins.error);
            found.insiderLogins = logins.logins;
          }
          if (r.data.visibility !== undefined) {
            found.visibility = r.data.visibility;
          }
          if (r.data.installationId !== undefined) {
            found.installationId = r.data.installationId;
          }
          found.updatedAt = iso();
          return HttpResponse.json(found);
        },
      ),
      http.put(
        "*/api/v1/integrations/github/repos/:owner/:name/access",
        async ({ request, params }) => {
          const denied = requireAdmin();
          if (denied) return denied;
          const parsed = repoParam(params);
          if (!parsed)
            return deps.err("bad_request", "Invalid GitHub repository");
          const found = repos.find((x) => x.repo === parsed);
          if (!found) return deps.err("not_found", "Not found");
          const r = await deps.body(request, GithubRepoAccessPutSchema);
          if (r.error) return r.error;
          const users = validateAllowedUsers(r.data.userIds);
          if (users.error) return users.error;
          found.allowedUserIds = users.ids;
          found.updatedAt = iso();
          return HttpResponse.json(found);
        },
      ),
      http.delete(
        "*/api/v1/integrations/github/repos/:owner/:name",
        ({ params }) => {
          const denied = requireAdmin();
          if (denied) return denied;
          const parsed = repoParam(params);
          if (!parsed)
            return deps.err("bad_request", "Invalid GitHub repository");
          const idx = repos.findIndex((x) => x.repo === parsed);
          if (idx < 0) return deps.err("not_found", "Not found");
          repos.splice(idx, 1);
          return new HttpResponse(null, { status: 204 });
        },
      ),
    ],
  };
}
