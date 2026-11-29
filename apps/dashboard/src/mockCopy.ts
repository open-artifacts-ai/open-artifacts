// Mock-only (#3461): persist copied artifacts across tabs in localStorage so
// opening a new copy tab in Vite mock mode (e2e / ProofShot) loads the copy.
import { getResponse, HttpResponse, http, type RequestHandler } from "msw";

const STORAGE_KEY = "oa:mock:copies";

type StoredCopy = {
  summary: Record<string, unknown>;
  versions: unknown[];
  contentUrl: Record<string, unknown>;
  shares: unknown[];
  comments: Record<string, unknown>;
  hosted: string | null;
};

function readCopies(): Record<string, StoredCopy> {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return {};
    return JSON.parse(raw) as Record<string, StoredCopy>;
  } catch {
    return {};
  }
}

function writeCopy(id: string, entry: StoredCopy): void {
  try {
    const all = readCopies();
    all[id] = entry;
    localStorage.setItem(STORAGE_KEY, JSON.stringify(all));
  } catch {
    // Ignore quota/storage errors in restricted browsers.
  }
}

/** Hosted param inherited by a newly opened copy tab in Vite mock mode. */
export function copiedHostedParam(pathname: string): string | null {
  const m = /^\/a\/([^/]+)/.exec(pathname);
  if (!m?.[1]) return null;
  return readCopies()[m[1]]?.hosted ?? null;
}

export function copyMockHandlers(
  mainHandlers: RequestHandler[],
  hostedParam: string | null,
): RequestHandler[] {
  const fetchJson = async (url: string, headers: Headers) => {
    const r = await getResponse(mainHandlers, new Request(url, { headers }));
    return r?.ok ? r.json() : null;
  };
  return [
    http.post("*/api/v1/artifacts/:id/copy", async ({ request }) => {
      const res = await getResponse(mainHandlers, request);
      if (!res?.ok) return res;
      const summary = (await res.clone().json()) as Record<string, unknown>;
      const id = typeof summary.id === "string" ? summary.id : "";
      if (id) {
        const origin = new URL(request.url).origin;
        const [versions, contentUrl, shares, comments] = await Promise.all([
          fetchJson(
            `${origin}/api/v1/artifacts/${id}/versions`,
            request.headers,
          ),
          fetchJson(
            `${origin}/api/v1/artifacts/${id}/content-url`,
            request.headers,
          ),
          fetchJson(`${origin}/api/v1/artifacts/${id}/shares`, request.headers),
          fetchJson(
            `${origin}/api/v1/artifacts/${id}/comments?status=all`,
            request.headers,
          ),
        ]);
        writeCopy(id, {
          summary,
          versions: Array.isArray(versions) ? versions : [],
          contentUrl: (contentUrl as Record<string, unknown>) ?? {
            url: `${origin}/mock-content/${id}/1`,
            version: 1,
            expiresAt: null,
          },
          shares: Array.isArray(shares) ? shares : [],
          comments: (comments as Record<string, unknown>) ?? {
            threads: [],
            openCount: 0,
            resolvedCount: 0,
          },
          hosted: hostedParam,
        });
      }
      return res;
    }),
    http.get("*/api/v1/artifacts/:id", ({ params }) => {
      const entry = readCopies()[String(params.id)];
      return entry ? HttpResponse.json(entry.summary) : undefined;
    }),
    http.get("*/api/v1/artifacts/:id/versions", ({ params }) => {
      const entry = readCopies()[String(params.id)];
      return entry ? HttpResponse.json(entry.versions) : undefined;
    }),
    http.get("*/api/v1/artifacts/:id/content-url", ({ params }) => {
      const entry = readCopies()[String(params.id)];
      return entry ? HttpResponse.json(entry.contentUrl) : undefined;
    }),
    http.get("*/api/v1/artifacts/:id/shares", ({ params }) => {
      const entry = readCopies()[String(params.id)];
      return entry ? HttpResponse.json(entry.shares) : undefined;
    }),
    http.get("*/api/v1/artifacts/:id/comments", ({ params }) => {
      const entry = readCopies()[String(params.id)];
      return entry ? HttpResponse.json(entry.comments) : undefined;
    }),
  ];
}
