// P3 T16: every artifact surface, as a probe that answers allow or deny for
// one caller on one artifact. Exported for P5 (tenant A credentials against
// tenant B ids) and run by scripts/authz-probe.ts against a live instance.
//
// Read-only by construction unless `mutates` is set:
// - Every cookie write sends X-OA-Request: 1, as the same-site app does, so
//   it runs past the CSRF check into readOnlyCap and the route's own rules
//   (#839). CSRF_WRITES below checks, per write route, that the same cookie
//   write without the header is still 403 csrf.
// - Writes send a request that fails after the route's last access rule
//   (an invalid data name or body, a non-WebP thumbnail, spaceId on an
//   existing artifact, a share with oneself, a move to the space it is in,
//   a transfer to no one), so nothing is written.
// - The rest (`mutates`) write when allowed; the matrix runs them on data
//   it owns and the probe script skips them.
// Pure fetch (no workerd imports), so Node can load it.
import type { SurfaceAction, Via } from "./expect.ts";

/** One caller's credentials. Anonymous: none. */
export type Cred = {
  /** `Cookie` header value (the session cookie). */
  cookie?: string;
  /** Agent token for Authorization: Bearer (a PAT or an MCP OAuth grant). */
  token?: string;
  /** The caller's address (share_artifact: a share with oneself). */
  email?: string;
  /**
   * #1137: send the cookie write probes with the bearer token instead of
   * refusing to run them. Only for a token-only caller every write must
   * refuse (the matrix's foreign PAT and OAuth callers): a refusal by bearer
   * is a verdict, while an allow by bearer would not match the app's own
   * cookie request. The matrix's coverage test checks no other caller sets it.
   */
  bearerWrites?: true;
};
export type Verdict = "allow" | "deny";
export type ProbeIO = {
  fetch?: (req: Request) => Promise<Response>;
  /** The content host origin (the /p/ probe). */
  contentBase?: string;
  /**
   * The matrix's real mode (Surface.real): the targets real writes need.
   * Absent: every probe asks in its refusal mode.
   */
  real?: ArtifactReal;
};

/** What the artifact surfaces' real writes need besides the artifact. */
export type ArtifactReal = {
  /** An active member who may take a transferred artifact. */
  successorId: string;
  /** A shared space every allowed mover may publish to (the move target). */
  moveSpaceId: string;
};
export type Surface = {
  name: string;
  action: SurfaceAction;
  via: Via;
  /** ROUTE_POLICY keys, `tool:<name>` for MCP tools, `content:<key>` for CONTENT_POLICY. */
  routes: readonly string[];
  /**
   * Writes when allowed. "data": harmless to access (data docs, a version, an
   * upload row); "access": changes access, so the matrix gives every cell a
   * throwaway artifact. scripts/authz-probe.ts never runs either.
   */
  mutates?: "data" | "access";
  /**
   * An MCP tool offered only when the instance supports it. The live probe
   * checks that hidden tools are also uncallable.
   */
  offeredTool?: string;
  probe(
    base: string,
    cred: Cred,
    artifactId: string,
    io?: ProbeIO,
  ): Promise<Verdict>;
  /**
   * The matrix's real mode (#839): a real write, allowed only on the
   * route's documented success; run on a per-cell copy of the artifact
   * (`realCopy` "noThumbnail": a copy with no thumbnail yet). `probe` stays
   * the refusal mode (a request answered after the access rules that
   * writes nothing) for the probe script and the cross-install suite.
   */
  real?: Surface["probe"];
  realCopy?: "noThumbnail";
  /** The authz matrix supplies an isolated Slides copy with the same ACLs. */
  fixture?: "slides";
};

/** `s` with a real-mode probe (Surface.real). */
const withReal = (
  s: Surface,
  real: Surface["probe"],
  realCopy?: Surface["realCopy"],
): Surface => ({
  ...s,
  real: COOKIE_PROBES.has(s.probe) ? byCookie(real) : real,
  ...(realCopy ? { realCopy } : {}),
});

/** The real-mode targets, or a failure: a real probe without them. */
const realOf = (io: ProbeIO | undefined): ArtifactReal => {
  if (!io?.real) throw new Unexpected("a real probe needs io.real");
  return io.real;
};

/** A response the probe can't classify: a failure, never a verdict. */
export class Unexpected extends Error {}

const ARTS = "/api/v1/artifacts/:id";
const A = (id: string) => `/api/v1/artifacts/${id}`;
/** A data or storage name the schema refuses ('.' is not allowed). */
const BAD = "bad.name";
/** The address the unshare probes remove (the matrix seeds it). */
export const PROBE_SHARE_EMAIL = "authz-probe@example.invalid";

const doFetch = (io: ProbeIO | undefined, req: Request) =>
  (io?.fetch ?? fetch)(req);

type Init = {
  method?: string;
  body?: unknown;
  /** Raw body with this Content-Type instead of JSON. */
  raw?: { type: string; data: string };
};

/** One app request as `cred`: the cookie when there is one, else the token. */
async function send(
  io: ProbeIO | undefined,
  base: string,
  path: string,
  cred: Cred,
  init: Init = {},
): Promise<{ status: number; code: string; message: string; body: string }> {
  // X-OA-Request on every request, as the app sends it: a cookie write
  // without it stops at the CSRF check (CSRF_WRITES probes that on its own).
  const headers: Record<string, string> = { "x-oa-request": "1" };
  if (cred.cookie) headers.cookie = cred.cookie;
  else if (cred.token) headers.authorization = `Bearer ${cred.token}`;
  let body: string | undefined;
  if (init.raw) {
    headers["content-type"] = init.raw.type;
    body = init.raw.data;
  } else if (init.body !== undefined) {
    headers["content-type"] = "application/json";
    body = JSON.stringify(init.body);
  }
  const r = await doFetch(
    io,
    new Request(`${base}${path}`, {
      method: init.method ?? "GET",
      headers,
      body,
      redirect: "manual",
    }),
  );
  const text = await r.text();
  let code = "";
  let message = "";
  try {
    const e = (
      JSON.parse(text) as { error?: { code: string; message: string } }
    ).error;
    code = e?.code ?? "";
    message = e?.message ?? "";
  } catch {}
  return { status: r.status, code, message, body: text };
}

const DENY = new Set([401, 404]);
type Answer = { status: number; code: string; message?: string; body: string };
function classify(
  what: string,
  r: Answer,
  allow: (r: Answer) => boolean,
): Verdict {
  // Rate limited: says nothing about access. Fail loudly, never a verdict.
  if (r.status === 429)
    throw new Unexpected(
      `${what}: inconclusive (429 ${r.code || "rate_limited"})`,
    );
  if (allow(r)) return "allow";
  if (DENY.has(r.status)) return "deny";
  throw new Unexpected(`${what}: ${r.status} ${r.body.slice(0, 200)}`);
}
const status =
  (...s: number[]) =>
  (r: { status: number }) =>
    s.includes(r.status);

/** A read: allowed when it answers one of `ok`. */
const read =
  (path: (id: string) => string, ...ok: number[]) =>
  async (base: string, cred: Cred, id: string, io?: ProbeIO) =>
    classify(path(id), await send(io, base, path(id), cred), status(...ok));

/**
 * Probes sent by session cookie only (a token alone can't run them): the
 * cross-install suite runs them as its session variant only.
 */
const COOKIE_PROBES = new WeakSet<object>();
const byCookie = (probe: Surface["probe"]): Surface["probe"] => {
  const p: Surface["probe"] = (base, cred, id, io) => {
    if (!cred.cookie && cred.token && !cred.bearerWrites)
      throw new Unexpected("this write probe needs a session cookie");
    return probe(base, cred, id, io);
  };
  COOKIE_PROBES.add(p);
  return p;
};
/** True for a cookie probe: it needs a session cookie (a token alone can't run it). */
export const needsCookie = (s: Pick<Surface, "probe">): boolean =>
  COOKIE_PROBES.has(s.probe);

/** A write whose request fails validation once access is proven. */
const exact =
  (
    method: string,
    path: (id: string) => string,
    init: (id: string, cred: Cred) => Init,
    allow: (r: Answer) => boolean,
    deny: (r: Answer) => boolean = () => false,
  ) =>
  async (base: string, cred: Cred, id: string, io?: ProbeIO) => {
    const r = await send(io, base, path(id), cred, {
      method,
      ...init(id, cred),
    });
    if (deny(r)) return "deny" as const;
    return classify(`${method} ${path(id)}`, r, allow);
  };

/** edit_doc's tool error for an artifact that is not a doc (#1100, #2490). */
const NOT_A_DOC = /not[ _]a[ _]doc/i;
const badRequest = (r: { status: number; code: string }) =>
  r.status === 400 && r.code === "bad_request";
/** #681: a data write refused by dataWriters "editors". */
const editorsOnly = (r: { status: number; code: string }) =>
  r.status === 403 && r.code === "data_editors_only";

/** Pages a listing until `id` shows up. */
async function listed(
  page: (
    cursor: string | undefined,
  ) => Promise<{ items: { id: string }[]; nextCursor: string | null } | "deny">,
  id: string,
): Promise<Verdict> {
  let cursor: string | undefined;
  for (let i = 0; i < 50; i++) {
    const p = await page(cursor);
    if (p === "deny") return "deny";
    if (p.items.some((x) => x.id === id)) return "allow";
    if (!p.nextCursor) return "deny";
    cursor = p.nextCursor;
  }
  throw new Unexpected("listing did not end");
}

const restList =
  (path: (id: string, cursor?: string) => string) =>
  (base: string, cred: Cred, id: string, io?: ProbeIO) =>
    listed(async (cursor) => {
      const r = await send(io, base, path(id, cursor), cred);
      if (r.status === 200)
        return JSON.parse(r.body) as {
          items: { id: string }[];
          nextCursor: string | null;
        };
      if (DENY.has(r.status)) return "deny";
      throw new Unexpected(`${path(id)}: ${r.status} ${r.body.slice(0, 200)}`);
    }, id);

// ------------------------------------------------------------------- MCP

export type ToolOut = {
  /** HTTP status of /mcp (401: the token is refused). */
  http: number;
  isError: boolean;
  text: string;
  structured?: Record<string, unknown>;
};

/**
 * The tool names /mcp offers this token (tools/list), or null when it can't
 * be read (no token, a refusal, an unparsable reply): the caller then runs
 * every surface rather than hide one.
 */
export async function offeredTools(
  io: ProbeIO | undefined,
  base: string,
  cred: Cred,
): Promise<Set<string> | null> {
  if (!cred.token) return null;
  try {
    const r = await doFetch(
      io,
      new Request(`${base}/mcp`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${cred.token}`,
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          "mcp-protocol-version": "2025-06-18",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      }),
    );
    if (r.status !== 200) return null;
    const text = await r.text();
    const json = text.trimStart().startsWith("{")
      ? text
      : (text
          .split("\n")
          .find((l) => l.startsWith("data:"))
          ?.slice(5) ?? "");
    const msg = JSON.parse(json) as { result?: { tools?: { name: string }[] } };
    const tools = msg.result?.tools;
    return tools ? new Set(tools.map((t) => t.name)) : null;
  } catch {
    return null;
  }
}

/**
 * A tool tools/list does not offer: every caller must get the unknown-tool
 * answer ("unknown_tool"), a refused or absent token included (it never
 * reaches the lookup). A tool hidden from the list but still callable shows
 * up as "callable".
 */
export async function hiddenToolAnswer(
  io: ProbeIO | undefined,
  base: string,
  cred: Cred,
  name: string,
): Promise<"unknown_tool" | "callable"> {
  const unknown = /unknown tool|tool [\w-]+ not found|method not found/i;
  let o: ToolOut;
  try {
    o = await callTool(io, base, cred, name, { id: SOME_ID });
  } catch (e) {
    // /mcp's JSON-RPC error for a tool it does not have.
    return unknown.test((e as Error).message) ? "unknown_tool" : "callable";
  }
  if (DENY_MCP.has(o.http)) return "unknown_tool";
  return o.isError && unknown.test(o.text) ? "unknown_tool" : "callable";
}

/** One tools/call on /mcp (stateless JSON-RPC), as the caller's agent token. */
export async function callTool(
  io: ProbeIO | undefined,
  base: string,
  cred: Cred,
  name: string,
  args: Record<string, unknown>,
): Promise<ToolOut> {
  if (!cred.token) return { http: 401, isError: true, text: "no token" };
  const r = await doFetch(
    io,
    new Request(`${base}/mcp`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${cred.token}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": "2025-06-18",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name, arguments: args },
      }),
    }),
  );
  const text = await r.text();
  if (r.status !== 200) return { http: r.status, isError: true, text };
  const json = text.trimStart().startsWith("{")
    ? text
    : (text
        .split("\n")
        .find((l) => l.startsWith("data:"))
        ?.slice(5) ?? "");
  let msg: {
    result?: {
      isError?: boolean;
      content?: { text?: string }[];
      structuredContent?: Record<string, unknown>;
    };
    error?: { message: string };
  };
  try {
    msg = JSON.parse(json);
  } catch {
    throw new Unexpected(
      `${name}: unparsable /mcp reply ${text.slice(0, 200)}`,
    );
  }
  if (msg.error) throw new Unexpected(`${name}: ${msg.error.message}`);
  return {
    http: 200,
    isError: msg.result?.isError === true,
    text: (msg.result?.content ?? []).map((c) => c.text ?? "").join("\n"),
    structured: msg.result?.structuredContent,
  };
}

/** /mcp refusing the token (or a host that doesn't serve it). */
const DENY_MCP = new Set([401, 403, 404]);

/** Allowed when `allow(out)`; refused for a refused token or not_found. */
const tool =
  (
    name: string,
    args: (id: string, cred: Cred) => Record<string, unknown>,
    allow: (o: ToolOut) => boolean = (o) => !o.isError,
    /** A tool error that is a refusal too (e.g. the sharing check). */
    deny: (o: ToolOut) => boolean = () => false,
  ) =>
  async (base: string, cred: Cred, id: string, io?: ProbeIO) => {
    if (!cred.token) return "deny" as const;
    const o = await callTool(io, base, cred, name, args(id, cred));
    if (DENY_MCP.has(o.http)) return "deny" as const;
    if (o.http === 200 && allow(o)) return "allow" as const;
    if (o.http === 200 && o.isError && deny(o)) return "deny" as const;
    // 404, or the contract's 403 for a create by a capped caller.
    if (
      o.http === 200 &&
      o.isError &&
      /^(not_found|space_forbidden|data_editors_only)\b/.test(o.text)
    )
      return "deny" as const;
    throw new Unexpected(`${name}: ${o.http} ${o.text.slice(0, 200)}`);
  };

const toolList =
  (name: string, args: (id: string) => Record<string, unknown>) =>
  (base: string, cred: Cred, id: string, io?: ProbeIO) =>
    listed(async (cursor) => {
      const o = await callTool(io, base, cred, name, {
        ...args(id),
        limit: 100,
        ...(cursor ? { cursor } : {}),
      });
      if (DENY_MCP.has(o.http)) return "deny";
      if (o.isError) throw new Unexpected(`${name}: ${o.text.slice(0, 200)}`);
      return o.structured as {
        items: { id: string }[];
        nextCursor: string | null;
      };
    }, id);

/**
 * A folder write as the caller: make a folder in their own My Artifacts, then
 * run `name` on it (restore after a trash). A caller who cannot make one is
 * refused, as the write is.
 */
const folderTool =
  (name: "rename_folder" | "trash_folder" | "restore_folder" | "move_folder") =>
  async (base: string, cred: Cred, _id: string, io?: ProbeIO) => {
    if (!cred.token) return "deny" as const;
    const made = await callTool(io, base, cred, "create_folder", {
      name: uniqFolderName(),
    });
    if (DENY_MCP.has(made.http)) return "deny" as const;
    const fid = (made.structured as { id?: string } | undefined)?.id;
    if (made.isError || !fid) {
      if (made.http === 200 && /^(not_found|space_forbidden)\b/.test(made.text))
        return "deny" as const;
      throw new Unexpected(`${name}: ${made.http} ${made.text.slice(0, 200)}`);
    }
    if (name === "restore_folder")
      await callTool(io, base, cred, "trash_folder", { id: fid });
    const o = await callTool(io, base, cred, name, {
      id: fid,
      ...(name === "rename_folder" ? { name: uniqFolderName() } : {}),
      ...(name === "move_folder" ? { parentId: null } : {}),
    });
    if (DENY_MCP.has(o.http)) return "deny" as const;
    if (o.http === 200 && !o.isError) return "allow" as const;
    throw new Unexpected(`${name}: ${o.http} ${o.text.slice(0, 200)}`);
  };

const data = (name: string, extra: Record<string, unknown> = {}) =>
  tool(`artifact_data_${name}`, (id) => ({ id, collection: "c", ...extra }));

// --------------------------------------------------------------- content

/** A WebSocket upgrade as the caller: allowed when it opens (101). */
const socket =
  (path: (id: string) => string) =>
  async (base: string, cred: Cred, id: string, io?: ProbeIO) => {
    const headers: Record<string, string> = { upgrade: "websocket" };
    if (cred.cookie) headers.cookie = cred.cookie;
    else if (cred.token) headers.authorization = `Bearer ${cred.token}`;
    const r = await doFetch(io, new Request(`${base}${path(id)}`, { headers }));
    // workerd's client end (Node's WebSocket type has no accept()).
    const ws = (
      r as Response & {
        webSocket?: { accept(): void; close(c: number, why: string): void };
      }
    ).webSocket;
    if (ws) {
      ws.accept();
      ws.close(1000, "probe");
    }
    const text = r.status === 101 ? "" : await r.text();
    let code = "";
    try {
      code =
        (JSON.parse(text) as { error?: { code: string } }).error?.code ?? "";
    } catch {}
    return classify(
      path(id),
      { status: r.status, code, body: text },
      status(101),
    );
  };

/** Mints the frame URL as the caller (content-url) and loads it. */
async function frame(
  base: string,
  cred: Cred,
  id: string,
  io?: ProbeIO,
): Promise<Verdict> {
  const m = await send(io, base, `${A(id)}/content-url`, cred);
  if (DENY.has(m.status)) return "deny";
  if (m.status !== 200)
    throw new Unexpected(`content-url: ${m.status} ${m.body.slice(0, 200)}`);
  const { url } = JSON.parse(m.body) as { url: string };
  const r = await doFetch(io, new Request(url));
  await r.body?.cancel();
  return classify(url, { status: r.status, code: "", body: "" }, status(200));
}

/** get_artifact's download URL (/c/...?dl=1, signed for the caller), loaded. */
async function download(
  base: string,
  cred: Cred,
  id: string,
  io?: ProbeIO,
): Promise<Verdict> {
  const o = await callTool(io, base, cred, "get_artifact", {
    id,
    includeContent: false,
  });
  if (DENY_MCP.has(o.http)) return "deny";
  if (o.isError) {
    if (/^not_found\b/.test(o.text)) return "deny";
    throw new Unexpected(`get_artifact: ${o.text.slice(0, 200)}`);
  }
  const url = (o.structured as { downloadUrl?: string } | undefined)
    ?.downloadUrl;
  if (!url || !/[?&]dl=1(&|$)/.test(url))
    throw new Unexpected(`get_artifact: no dl URL (${url})`);
  const r = await doFetch(io, new Request(url));
  await r.body?.cancel();
  return classify(url, { status: r.status, code: "", body: "" }, status(200));
}

/** /p/{id}/v1/: no credentials at all, whoever asks. */
async function publicLink(
  _base: string,
  _cred: Cred,
  id: string,
  io?: ProbeIO,
): Promise<Verdict> {
  if (!io?.contentBase) throw new Unexpected("/p/ needs contentBase");
  const r = await doFetch(
    io,
    new Request(`${io.contentBase}/p/${id}/v1/index.html`),
  );
  await r.body?.cancel();
  return classify("/p/", { status: r.status, code: "", body: "" }, status(200));
}

// --------------------------------------------------------------- surfaces

const rest = (
  name: string,
  action: SurfaceAction,
  routes: string[],
  probe: Surface["probe"],
  mutates?: Surface["mutates"],
): Surface => ({
  name,
  action,
  via: "rest",
  routes,
  probe,
  ...(mutates ? { mutates } : {}),
});
const mcp = (
  name: string,
  action: SurfaceAction,
  probe: Surface["probe"],
  mutates?: Surface["mutates"],
  offeredTool: string | undefined = name.startsWith("github_")
    ? name
    : undefined,
): Surface => ({
  ...(offeredTool ? { offeredTool } : {}),
  name: `mcp ${name}`,
  action,
  via: "mcp",
  routes: [`tool:${name}`],
  probe,
  ...(mutates ? { mutates } : {}),
});

const PUBLISH_BODY = (spaceId: string) => ({
  format: "html",
  content: "<p>probe</p>",
  // On an existing artifact: 400 use_move, after the publish check.
  spaceId,
});
/** Text no artifact holds: an edit's `old` that never matches. */
const EDIT_MISS = "\u0001no-such-text\u0001";
/** A well-formed id for the use_move probes (never looked up). */
const DESIGN_REQUEST = "d61fb5cd-0291-4d37-ad8c-e2bd3565e95b";
const DESIGN_APPLY = {
  requestId: DESIGN_REQUEST,
  baseVersion: 1,
  changes: [{ field: "token.spacing", revision: DESIGN_REQUEST, value: 20 }],
};
const DESIGN_UNDO = { requestId: DESIGN_REQUEST, version: 1 };
const notDesignTool = (o: ToolOut) =>
  o.isError && /This artifact has no Design properties/.test(o.text);
const SOME_ID = "AAAAAAAAAAAAAAAA";
/** A folder name no sibling holds (names are unique among siblings). */
const uniqFolderName = () =>
  `probe-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
/** A minimal body that passes the server's WebP check (RIFF....WEBP). */
const WEBP = "RIFF\u0004\u0000\u0000\u0000WEBP";

/**
 * POST move to the space the artifact is already in: past the move rule it
 * changes nothing (200, or 400 space_personal for a personal space). The space comes from
 * the summary; one the caller can't read is a placeholder (refused anyway).
 */
async function moveInPlace(
  base: string,
  cred: Cred,
  id: string,
  io?: ProbeIO,
): Promise<Verdict> {
  const g = await send(io, base, A(id), cred);
  const spaceId =
    g.status === 200
      ? ((JSON.parse(g.body) as { space?: { id?: string } }).space?.id ??
        SOME_ID)
      : SOME_ID;
  const r = await send(io, base, `${A(id)}/move`, cred, {
    method: "POST",
    body: { spaceId },
  });
  // A personal artifact's own space is not a move target: 400
  // space_personal, also answered only past the move rule.
  return classify(
    `POST ${A(id)}/move`,
    r,
    (x) =>
      x.status === 200 || (x.status === 400 && x.code === "space_personal"),
  );
}

export const SURFACES: readonly Surface[] = [
  // REST
  rest(
    "rest design inspect",
    "version.file",
    [`GET ${ARTS}/design`],
    exact(
      "GET",
      (id) => `${A(id)}/design`,
      () => ({}),
      badRequest,
    ),
  ),
  rest(
    "rest design apply",
    "publish",
    [`POST ${ARTS}/design`],
    exact(
      "POST",
      (id) => `${A(id)}/design`,
      () => ({ body: DESIGN_APPLY }),
      badRequest,
    ),
  ),
  rest(
    "rest design undo",
    "publish",
    [`POST ${ARTS}/design/undo`],
    exact(
      "POST",
      (id) => `${A(id)}/design/undo`,
      () => ({ body: DESIGN_UNDO }),
      badRequest,
    ),
  ),
  rest("rest get", "view", [`GET ${ARTS}`], read(A, 200)),
  rest(
    "rest patch",
    "publish",
    [`PATCH ${ARTS}`],
    // An empty patch: the publish check, then nothing to write.
    exact("PATCH", A, () => ({ body: {} }), status(200)),
  ),
  withReal(
    rest(
      "rest publish version",
      "publish",
      [`POST ${ARTS}/versions`],
      exact(
        "POST",
        (id) => `${A(id)}/versions`,
        () => ({ body: PUBLISH_BODY(SOME_ID) }),
        (r) => r.status === 400 && r.code === "use_move",
      ),
    ),
    exact(
      "POST",
      (id) => `${A(id)}/versions`,
      () => ({ body: { format: "html", content: "<p>probe</p>" } }),
      status(201),
    ),
  ),
  // #1540: an edit that can't match, so an allowed caller reaches edit_failed
  // after the publish check and nothing is written.
  {
    ...rest(
      "rest publish edits",
      "publish",
      [`POST ${ARTS}/versions`],
      exact(
        "POST",
        (id) => `${A(id)}/versions`,
        () => ({ body: { edits: [{ old: EDIT_MISS, new: "x" }] } }),
        (r) => r.status === 400 && r.code === "edit_failed",
      ),
    ),
  },
  // #4143: surgical inline text editing.
  rest(
    "rest inline-edit",
    "publish",
    [`POST ${ARTS}/inline-edit`],
    exact(
      "POST",
      (id) => `${A(id)}/inline-edit`,
      () => ({ body: {} }),
      badRequest,
      (r) => r.status === 403 && r.code === "forbidden",
    ),
  ),
  // #4143 Slice 4: raw Edit Source escape hatch.
  rest(
    "rest inline-edit source",
    "publish",
    [`POST ${ARTS}/inline-edit/source`],
    exact(
      "POST",
      (id) => `${A(id)}/inline-edit/source`,
      () => ({ body: {} }),
      badRequest,
      (r) => r.status === 403 && r.code === "forbidden",
    ),
  ),
  // #4232: manual Slides editing (gated behind slides.manual_edit).
  {
    ...rest(
      "rest slides edit",
      "publish",
      [`POST ${ARTS}/slides/edit`],
      exact(
        "POST",
        (id) => `${A(id)}/slides/edit`,
        () => ({ body: {} }),
        badRequest,
        (r) => r.status === 403 && r.code === "forbidden",
      ),
    ),
    fixture: "slides",
  },
  // #5256: real-time Live Presentation control.
  // Team editors only (guests rejected with 403 forbidden).
  {
    ...rest(
      "rest live presentation",
      "agent.actions",
      [`POST ${ARTS}/presentation`],
      exact(
        "POST",
        (id) => `${A(id)}/presentation`,
        () => ({ body: {} }),
        badRequest,
        (r) => r.status === 403 && r.code === "forbidden",
      ),
    ),
    fixture: "slides",
  },
  // #4143 Slice 3: real-time multi-editor WebSocket room (interactive Owner/Editor only).
  withReal(
    rest(
      "ws inline-edit",
      "publish",
      [`GET ${ARTS}/inline-edit/ws`],
      byCookie(
        exact(
          "GET",
          (id) => `${A(id)}/inline-edit/ws`,
          () => ({}),
          status(426),
          (r) =>
            r.status === 403 &&
            (r.code === "forbidden" ||
              r.code === "human_session_required" ||
              r.code === "insufficient_scope"),
        ),
      ),
    ),
    async (base, cred, id, io) => {
      const headers: Record<string, string> = { upgrade: "websocket" };
      if (cred.cookie) headers.cookie = cred.cookie;
      else if (cred.token) headers.authorization = `Bearer ${cred.token}`;
      const r = await doFetch(
        io,
        new Request(`${base}${A(id)}/inline-edit/ws`, { headers }),
      );
      const ws = (
        r as Response & {
          webSocket?: { accept(): void; close(c: number, why: string): void };
        }
      ).webSocket;
      if (ws) {
        ws.accept();
        ws.close(1000, "probe");
      }
      const text = r.status === 101 ? "" : await r.text();
      let code = "";
      try {
        code =
          (JSON.parse(text) as { error?: { code: string } }).error?.code ?? "";
      } catch {}
      if (
        r.status === 403 &&
        (code === "forbidden" ||
          code === "human_session_required" ||
          code === "insufficient_scope")
      ) {
        return "deny";
      }
      return classify(
        `${A(id)}/inline-edit/ws`,
        { status: r.status, code, body: text },
        status(101),
      );
    },
  ),
  // #1100: edit_doc over REST. The world's artifacts aren't docs, so an
  // allowed caller reaches 400 not_a_doc after the publish check (nothing written).
  rest(
    "rest doc ops",
    "publish",
    [`POST ${ARTS}/doc/ops`],
    exact(
      "POST",
      (id) => `${A(id)}/doc/ops`,
      () => ({ body: { ops: [{ op: "delete", quote: "probe" }] } }),
      badRequest,
    ),
  ),
  // #4142: edit_doc({ suggest: true }) over REST.
  // No matrix caller holds an explicit Commenter share (viewers with inherited
  // comment access on team/public/space artifacts are refused with 403 forbidden),
  // so allowed callers match "publish" and reach 400 not_a_doc (nothing written).
  rest(
    "rest doc ops suggest",
    "publish",
    [`POST ${ARTS}/doc/ops`],
    exact(
      "POST",
      (id) => `${A(id)}/doc/ops`,
      () => ({
        body: { ops: [{ op: "delete", quote: "probe" }], suggest: true },
      }),
      badRequest,
      (r) => r.status === 403 && r.code === "forbidden",
    ),
  ),
  rest(
    "rest doc save version",
    "publish",
    [`POST ${ARTS}/doc/versions`],
    exact(
      "POST",
      (id) => `${A(id)}/doc/versions`,
      () => ({ body: { name: "probe" } }),
      badRequest,
    ),
  ),
  rest(
    "rest doc restore",
    "publish",
    [`POST ${ARTS}/doc/versions/:v/restore`],
    exact(
      "POST",
      (id) => `${A(id)}/doc/versions/1/restore`,
      () => ({}),
      badRequest,
    ),
  ),
  rest(
    "rest restore_version",
    "restore",
    [`POST ${ARTS}/versions/:v/restore`],
    // A new version: written when allowed.
    byCookie(
      exact(
        "POST",
        (id) => `${A(id)}/versions/1/restore`,
        () => ({}),
        status(201),
      ),
    ),
    "data",
  ),
  rest(
    "rest list_versions",
    "versions",
    [`GET ${ARTS}/versions`],
    read((id) => `${A(id)}/versions`, 200),
  ),
  rest(
    "rest version file",
    "version.file",
    [`GET ${ARTS}/versions/:v/files/*`],
    read((id) => `${A(id)}/versions/1/files/index.html`, 200),
  ),
  // #6162: gated on docs.unify_markdown (off in authz fixture -> 404 for all).
  rest(
    "rest version archive",
    "version.file",
    [`GET ${ARTS}/versions/:v/archive`],
    read((id) => `${A(id)}/versions/1/archive`, 200),
  ),
  {
    ...rest(
      "rest presenter notes",
      "presenter.notes",
      [`GET ${ARTS}/versions/:v/presenter-notes`],
      read((id) => `${A(id)}/versions/1/presenter-notes`, 200),
    ),
    fixture: "slides",
  },
  rest(
    "rest version text PUT",
    "version.text",
    [`PUT ${ARTS}/versions/:v/text`],
    // Past the access rule, a non-pdf version's text is ignored (204).
    byCookie(
      exact(
        "PUT",
        (id) => `${A(id)}/versions/1/text`,
        () => ({ raw: { type: "text/plain", data: "probe" } }),
        status(204),
      ),
    ),
  ),
  rest(
    "rest thumbnail GET",
    "thumbnail.read",
    [`GET ${ARTS}/thumbnail`],
    read((id) => `${A(id)}/thumbnail`, 200),
  ),
  withReal(
    rest(
      "rest thumbnail PUT",
      "thumbnail.write",
      [`PUT ${ARTS}/thumbnail`],
      // The exact rule (first thumbnail for viewers) runs before the WebP check.
      exact(
        "PUT",
        (id) => `${A(id)}/thumbnail`,
        () => ({ raw: { type: "image/webp", data: "not webp" } }),
        badRequest,
      ),
    ),
    // On a copy with no thumbnail yet: a viewer's first one, or an editor's.
    exact(
      "PUT",
      (id) => `${A(id)}/thumbnail`,
      () => ({ raw: { type: "image/webp", data: WEBP } }),
      status(204),
    ),
    "noThumbnail",
  ),
  rest(
    "rest uploads",
    "upload",
    ["POST /api/v1/uploads"],
    exact(
      "POST",
      () => "/api/v1/uploads",
      (id) => ({
        body: {
          artifactId: id,
          path: "probe.txt",
          size: 1,
          contentType: "text/plain",
        },
      }),
      status(201),
    ),
    "data",
  ),
  rest(
    "rest share (list)",
    "share",
    [`GET ${ARTS}/shares`],
    read((id) => `${A(id)}/shares`, 200),
  ),
  withReal(
    rest(
      "rest share (put)",
      "share",
      [`PUT ${ARTS}/shares`],
      // A share with oneself fails after the owner check: nothing written.
      // Without an address (anonymous) the body is invalid: never an allow.
      byCookie(
        exact(
          "PUT",
          (id) => `${A(id)}/shares`,
          (_id, cred) => ({
            body: { email: cred.email ?? "not an address", role: "viewer" },
          }),
          (r) =>
            r.status === 400 &&
            /Cannot share with yourself/.test(r.message ?? ""),
        ),
      ),
    ),
    // On the copy: the probe address, now an editor (200).
    exact(
      "PUT",
      (id) => `${A(id)}/shares`,
      () => ({ body: { email: PROBE_SHARE_EMAIL, role: "editor" } }),
      status(200),
    ),
  ),
  rest(
    "rest unshare",
    "unshare",
    [`DELETE ${ARTS}/shares/:email`],
    byCookie(
      exact(
        "DELETE",
        (id) => `${A(id)}/shares/${encodeURIComponent(PROBE_SHARE_EMAIL)}`,
        () => ({}),
        status(204),
      ),
    ),
    "access",
  ),
  rest(
    "rest visibility",
    "visibility",
    [`PATCH ${ARTS}`],
    exact(
      "PATCH",
      A,
      () => ({ body: { visibility: "private" } }),
      status(200),
      (r) =>
        r.status === 400 &&
        /only the owner can change sharing/.test(r.message ?? ""),
    ),
    "access",
  ),
  rest(
    "rest delete",
    "delete",
    [`DELETE ${ARTS}`],
    byCookie(exact("DELETE", A, () => ({}), status(204))),
    "access",
  ),
  rest(
    "rest undelete",
    "undelete",
    [`POST ${ARTS}/undelete`],
    byCookie(
      exact(
        "POST",
        (id) => `${A(id)}/undelete`,
        () => ({}),
        status(200),
      ),
    ),
    "access",
  ),
  withReal(
    rest(
      "rest copy",
      "copy",
      [`POST ${ARTS}/copy`],
      // Empty title fails schema validation after the route-policy access check: writes nothing.
      exact(
        "POST",
        (id) => `${A(id)}/copy`,
        () => ({ body: { title: "" } }),
        badRequest,
      ),
    ),
    exact(
      "POST",
      (id) => `${A(id)}/copy`,
      () => ({ body: {} }),
      status(201),
    ),
  ),
  withReal(
    rest("rest move", "move", [`POST ${ARTS}/move`], byCookie(moveInPlace)),
    // The copy moves into the real move target (200).
    (base, cred, id, io) =>
      exact(
        "POST",
        (x) => `${A(x)}/move`,
        () => ({ body: { spaceId: realOf(io).moveSpaceId } }),
        status(200),
      )(base, cred, id, io),
  ),
  withReal(
    rest(
      "rest transfer",
      "transfer",
      [`POST ${ARTS}/transfer`],
      // No such successor: refused after the owner check, nothing written.
      byCookie(
        exact(
          "POST",
          (id) => `${A(id)}/transfer`,
          () => ({ body: { userId: SOME_ID } }),
          (r) => r.status === 400 && r.code === "invalid_successor",
        ),
      ),
    ),
    // The copy goes to an active member (200).
    (base, cred, id, io) =>
      exact(
        "POST",
        (x) => `${A(x)}/transfer`,
        () => ({ body: { userId: realOf(io).successorId } }),
        status(200),
      )(base, cred, id, io),
  ),
  // List and search
  rest(
    "rest list",
    "list",
    ["GET /api/v1/artifacts"],
    restList(
      (_id, cursor) =>
        `/api/v1/artifacts?scope=all&limit=100${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`,
    ),
  ),
  rest(
    "rest search",
    "list",
    ["GET /api/v1/search"],
    // Fixture titles carry the artifact id.
    restList(
      (id, cursor) =>
        `/api/v1/search?q=${id}&limit=100${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`,
    ),
  ),
  // P4 item 9: the trash lists exactly what the caller may restore.
  rest(
    "rest trash",
    "trash",
    ["GET /api/v1/trash"],
    restList(
      (_id, cursor) =>
        `/api/v1/trash?limit=100${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`,
    ),
  ),
  // Data and storage
  rest(
    "data GET list",
    "data.read",
    [`GET ${ARTS}/data/:col`],
    read((id) => `${A(id)}/data/c`, 200),
  ),
  rest(
    "data GET doc",
    "data.read",
    [`GET ${ARTS}/data/:col/:doc`],
    read((id) => `${A(id)}/data/c/d`, 200),
  ),
  rest(
    "data count",
    "data.read",
    [`GET ${ARTS}/data-count/:col`],
    read((id) => `${A(id)}/data-count/c`, 200),
  ),
  rest(
    "data query",
    "data.read",
    [`POST ${ARTS}/data/:col/query`],
    exact(
      "POST",
      (id) => `${A(id)}/data/c/query`,
      () => ({ body: {} }),
      status(200),
    ),
  ),
  ...(["PUT", "PATCH", "DELETE"] as const).map((m) =>
    withReal(
      rest(
        `data ${m}`,
        "data.write",
        [`${m} ${ARTS}/data/:col/:doc`],
        exact(
          m,
          (id) => `${A(id)}/data/c/${BAD}`,
          () => (m === "DELETE" ? {} : { body: {} }),
          badRequest,
          editorsOnly,
        ),
      ),
      // A real doc on the copy: set and update upsert (200); deleting one
      // that isn't there is a 204 too.
      exact(
        m,
        (id) => `${A(id)}/data/c/probe`,
        () => (m === "DELETE" ? {} : { body: { p: 1 } }),
        status(m === "DELETE" ? 204 : 200),
        editorsOnly,
      ),
    ),
  ),
  withReal(
    rest(
      "data reset",
      "data.reset",
      [`PUT ${ARTS}/data`],
      // A body the data store refuses after the owner check: nothing replaced.
      byCookie(
        exact(
          "PUT",
          (id) => `${A(id)}/data`,
          () => ({ raw: { type: "application/json", data: "not json" } }),
          badRequest,
        ),
      ),
    ),
    // The copy's data replaced by one doc (200).
    exact(
      "PUT",
      (id) => `${A(id)}/data`,
      () => ({
        raw: {
          type: "application/json",
          data: JSON.stringify({ collections: { c: { d: { v: 1 } } } }),
        },
      }),
      status(200),
    ),
  ),
  rest(
    "storage list",
    "storage",
    [`GET ${ARTS}/storage`],
    read((id) => `${A(id)}/storage`, 200),
  ),
  ...(["GET", "PUT", "DELETE"] as const).map((m) =>
    withReal(
      rest(
        `storage ${m}`,
        "storage",
        [`${m} ${ARTS}/storage/:key`],
        exact(
          m,
          (id) => `${A(id)}/storage/${BAD}`,
          () => (m === "PUT" ? { body: {} } : {}),
          badRequest,
        ),
      ),
      // The caller's own key on the copy: set (200), read back after a set
      // (200), deleted (204).
      async (base, cred, id, io) => {
        if (m === "GET") {
          const put = await send(io, base, `${A(id)}/storage/probe`, cred, {
            method: "PUT",
            body: { value: 1 },
          });
          if (DENY.has(put.status)) return "deny";
        }
        return exact(
          m,
          (x) => `${A(x)}/storage/probe`,
          () => (m === "PUT" ? { body: { value: 1 } } : {}),
          status(m === "DELETE" ? 204 : 200),
        )(base, cred, id, io);
      },
    ),
  ),
  // #682 comments. Writes stop at a request that fails after the access
  // rules: no body (POST) or a malformed id (400 bad_request), so nothing is
  // written.
  rest(
    "comments list",
    "comments.read",
    [`GET ${ARTS}/comments`],
    read((id) => `${A(id)}/comments`, 200),
  ),
  // #4005: Legal E-Signing on Open Artifacts.
  rest(
    "signatures list",
    "view",
    [`GET ${ARTS}/signatures`],
    read((id) => `${A(id)}/signatures`, 200),
  ),
  rest(
    "signatures create",
    "publish",
    [`POST ${ARTS}/signatures`],
    exact(
      "POST",
      (id) => `${A(id)}/signatures`,
      () => ({ body: {} }),
      badRequest,
    ),
  ),
  rest(
    "signature certificate",
    "view",
    [`GET ${ARTS}/signatures/:requestId/certificate`],
    exact(
      "GET",
      (id) => `${A(id)}/signatures/${BAD}/certificate`,
      () => ({}),
      badRequest,
    ),
  ),
  rest(
    "signature sign",
    "signature.act",
    [`POST ${ARTS}/signatures/:requestId/sign`],
    exact(
      "POST",
      (id) => `${A(id)}/signatures/${BAD}/sign`,
      () => ({ body: {} }),
      badRequest,
    ),
  ),
  rest(
    "signature decline",
    "signature.act",
    [`POST ${ARTS}/signatures/:requestId/decline`],
    exact(
      "POST",
      (id) => `${A(id)}/signatures/${BAD}/decline`,
      () => ({ body: {} }),
      badRequest,
    ),
  ),
  rest(
    "signature withdraw",
    "publish",
    [`POST ${ARTS}/signatures/:requestId/withdraw`],
    exact(
      "POST",
      (id) => `${A(id)}/signatures/${BAD}/withdraw`,
      () => ({ body: {} }),
      badRequest,
    ),
  ),
  // #2426 B, #2536: the asks a viewer may see in a page's slots. It reads like
  // the comments (the handler then filters by access to each ask's home page).
  rest(
    "ask slots",
    "comments.read",
    [`GET ${ARTS}/ask-slots`],
    read((id) => `${A(id)}/ask-slots`, 200),
  ),
  // #2536: place or remove an ask in a page's slot (editor or owner only).
  // A malformed slot key stops at 400 bad_request after the access check.
  rest(
    "ask slot place",
    "publish",
    [`PUT ${ARTS}/ask-slots/:key`],
    exact(
      "PUT",
      (id) => `${A(id)}/ask-slots/${BAD}`,
      () => ({ body: {} }),
      badRequest,
    ),
  ),
  rest(
    "ask slot remove",
    "publish",
    [`DELETE ${ARTS}/ask-slots/:key`],
    exact(
      "DELETE",
      (id) => `${A(id)}/ask-slots/${BAD}`,
      () => ({}),
      badRequest,
    ),
  ),
  // #4363: a page's attachments. The list
  // reads like the page; attaching and detaching edit it. Attaching the page
  // to itself stops at 400 bad_request after the access check; detaching a
  // page that isn't attached is a 204 that changes nothing.
  rest(
    "attachments list",
    "view",
    [`GET ${ARTS}/attachments`],
    read((id) => `${A(id)}/attachments`, 200),
  ),
  rest(
    "attachment attach",
    "publish",
    [`POST ${ARTS}/attachments`],
    exact(
      "POST",
      (id) => `${A(id)}/attachments`,
      (id) => ({ body: { artifactId: id } }),
      badRequest,
    ),
  ),
  rest(
    "attachment detach",
    "publish",
    [`DELETE ${ARTS}/attachments/:attachedId`],
    exact(
      "DELETE",
      (id) => `${A(id)}/attachments/${SOME_ID}`,
      () => ({}),
      status(204),
    ),
  ),
  // #5718 Knowledge Graph Slice 1 (gated behind knowledge.graph).
  rest(
    "graph backlinks",
    "view",
    [`GET ${ARTS}/backlinks`],
    read((id) => `${A(id)}/backlinks`, 200),
  ),
  rest(
    "graph links create",
    "publish",
    [`POST ${ARTS}/links`],
    exact(
      "POST",
      (id) => `${A(id)}/links`,
      (id) => ({ body: { targetArtifactId: id } }),
      badRequest,
    ),
  ),
  rest(
    "graph links delete",
    "publish",
    [`DELETE ${ARTS}/links/:targetId`],
    exact(
      "DELETE",
      (id) => `${A(id)}/links/${SOME_ID}`,
      () => ({}),
      status(204),
    ),
  ),
  rest(
    "graph artifact entities list",
    "doc.state",
    [`GET ${ARTS}/entities`],
    read((id) => `${A(id)}/entities`, 200),
  ),
  rest(
    "graph artifact entities tag",
    "publish",
    [`POST ${ARTS}/entities`],
    exact(
      "POST",
      (id) => `${A(id)}/entities`,
      () => ({ body: {} }),
      badRequest,
    ),
  ),
  rest(
    "graph artifact entities review",
    "publish",
    [`PATCH ${ARTS}/entities/:entityId`],
    exact(
      "PATCH",
      (id) => `${A(id)}/entities/${SOME_ID}`,
      () => ({ body: {} }),
      badRequest,
    ),
  ),
  rest(
    "graph artifact entities untag",
    "publish",
    [`DELETE ${ARTS}/entities/:entityId`],
    exact(
      "DELETE",
      (id) => `${A(id)}/entities/${SOME_ID}`,
      () => ({}),
      status(204),
    ),
  ),
  // #5034: the matrix pages deliberately have no agent capability. Only an
  // authorized team editor reaches that explicit refusal (guests get 403 forbidden).
  // No probe wakes a session.
  ...(["GET", "POST"] as const).flatMap((method) =>
    ["", method === "GET" ? "/:runId" : "/:runId/cancel"].map((suffix) => {
      const postRoot = method === "POST" && !suffix;
      return rest(
        `agent actions ${method}${suffix}`,
        postRoot ? "publish" : "agent.actions",
        [`${method} ${ARTS}/agent-actions${suffix}`],
        byCookie(
          exact(
            method,
            (id) =>
              `${A(id)}/agent-actions${suffix.replace(":runId", SOME_ID)}`,
            () => (method === "POST" ? { body: {} } : {}),
            postRoot
              ? badRequest
              : (r) => r.status === 403 && r.code === "capability_denied",
            postRoot
              ? undefined
              : (r) => r.status === 403 && r.code === "forbidden",
          ),
        ),
      );
    }),
  ),
  // #4286: click-to-relink agent override (gated by artifacts.relink_agent).
  // Team owner or editor only (guests refused with 403 forbidden); passing
  // { agentKey: null } unlinks (204).
  rest(
    "relink agent",
    "agent.actions",
    [`PUT ${ARTS}/linked-agent`],
    exact(
      "PUT",
      (id) => `${A(id)}/linked-agent`,
      () => ({ body: { agentKey: null } }),
      status(204),
      (r) => r.status === 403 && r.code === "forbidden",
    ),
  ),
  // #4400: doc images (gated by docs.images). Upload: publish (editor/owner,
  // signed in); read: view (any reader of the page). The POST sends an empty
  // JSON body which fails at 400 (unsupported format) after the access check.
  // The GET probes a fake imageId; the data-level 404 says "Image not found"
  // vs the auth-layer "Not found", so the probe can tell them apart.
  rest(
    "doc image upload",
    "publish",
    [`POST ${ARTS}/doc/images`],
    exact(
      "POST",
      (id) => `${A(id)}/doc/images`,
      () => ({}),
      (r) => r.status === 400,
    ),
  ),
  rest(
    "doc image read",
    "view",
    [`GET ${ARTS}/doc/images/:imageId`],
    exact(
      "GET",
      (id) => `${A(id)}/doc/images/${SOME_ID}`,
      () => ({}),
      (r) => r.status === 404 && (r.message ?? "").includes("Image"),
    ),
  ),
  rest(
    "comments post",
    "comments.write",
    [`POST ${ARTS}/comments`],
    exact(
      "POST",
      (id) => `${A(id)}/comments`,
      () => ({ body: {} }),
      // An empty body fails its anchor first: invalid_anchor, still a 400.
      (r) => r.status === 400,
    ),
  ),
  // #5211: Hosted AI "Ask Agent" on an artifact (signed-in uncapped commenters; empty body fails schema at 400).
  rest(
    "hosted ai ask",
    "ai.ask",
    [`POST ${ARTS}/ai/ask`],
    exact(
      "POST",
      (id) => `${A(id)}/ai/ask`,
      () => ({ body: {} }),
      badRequest,
    ),
  ),
  // #2508 comment pictures: the reservation is a comment write (the handler
  // adds signed-in and never a guest, after the body check, so an empty body is
  // a 400 for every caller the policy admits); the GET reads like the
  // comments. The signed PUT is listed with the other signed routes.
  rest(
    "comment picture reserve",
    "comments.write",
    [`POST ${ARTS}/pictures`],
    exact(
      "POST",
      (id) => `${A(id)}/pictures`,
      () => ({ body: {} }),
      badRequest,
    ),
  ),
  rest(
    "comment picture read",
    "comments.read",
    [`GET ${ARTS}/pictures/:pictureId`],
    exact(
      "GET",
      (id) => `${A(id)}/pictures/${BAD}`,
      () => ({}),
      badRequest,
    ),
  ),
  rest(
    "comments thread status",
    "comments.write",
    [`PATCH ${ARTS}/comments/:threadId`],
    exact(
      "PATCH",
      (id) => `${A(id)}/comments/${BAD}`,
      () => ({ body: {} }),
      badRequest,
    ),
  ),
  rest(
    "comments reply",
    "comments.write",
    [`POST ${ARTS}/comments/:threadId/replies`],
    exact(
      "POST",
      (id) => `${A(id)}/comments/${BAD}/replies`,
      () => ({ body: {} }),
      badRequest,
    ),
  ),
  rest(
    "comments edit",
    "comments.write",
    [`PATCH ${ARTS}/comments/:threadId/comments/:commentId`],
    exact(
      "PATCH",
      (id) => `${A(id)}/comments/${BAD}/comments/${BAD}`,
      () => ({ body: {} }),
      badRequest,
    ),
  ),
  rest(
    "comments answer",
    "comments.write",
    [`POST ${ARTS}/comments/:threadId/comments/:commentId/answer`],
    exact(
      "POST",
      (id) => `${A(id)}/comments/${BAD}/comments/${BAD}/answer`,
      () => ({ body: {} }),
      badRequest,
    ),
  ),
  rest(
    "comments retract",
    "comments.write",
    [`DELETE ${ARTS}/comments/:threadId/comments/:commentId/answer`],
    exact(
      "DELETE",
      (id) => `${A(id)}/comments/${BAD}/comments/${BAD}/answer`,
      () => ({ body: {} }),
      badRequest,
    ),
  ),
  // #2263: the passkey challenge for a pick. A malformed id stops at 400.
  rest(
    "comments answer challenge",
    "comments.write",
    [`POST ${ARTS}/comments/:threadId/comments/:commentId/answer/challenge`],
    exact(
      "POST",
      (id) => `${A(id)}/comments/${BAD}/comments/${BAD}/answer/challenge`,
      () => ({ body: {} }),
      badRequest,
    ),
  ),
  // #2381: the asker's own user takes the decision back; the service refuses an agent or a token. A malformed id stops at 400.
  rest(
    "comments ask decider",
    "comments.write",
    [`POST ${ARTS}/comments/:threadId/comments/:commentId/ask/decider`],
    exact(
      "POST",
      (id) => `${A(id)}/comments/${BAD}/comments/${BAD}/ask/decider`,
      () => ({ body: {} }),
      badRequest,
    ),
  ),
  // #2511: the asker withdraws its ask; the service refuses anyone else. A malformed id stops at 400.
  rest(
    "comments ask withdraw",
    "comments.write",
    [`POST ${ARTS}/comments/:threadId/comments/:commentId/withdraw`],
    exact(
      "POST",
      (id) => `${A(id)}/comments/${BAD}/comments/${BAD}/withdraw`,
      () => ({ body: {} }),
      badRequest,
    ),
  ),
  // #3999: toggle a curated emoji reaction on a comment. A malformed id stops at 400.
  rest(
    "comments reactions toggle",
    "comments.write",
    [`POST ${ARTS}/comments/:threadId/:commentId/reactions`],
    exact(
      "POST",
      (id) => `${A(id)}/comments/${BAD}/${BAD}/reactions`,
      () => ({ body: {} }),
      badRequest,
    ),
  ),
  rest(
    "artifact mention candidates",
    "comments.write",
    [`POST ${ARTS}/mention-candidates`],
    exact(
      "POST",
      (id) => `${A(id)}/mention-candidates`,
      () => ({ body: { q: "a" } }),
      (r) => r.status === 200,
    ),
  ),
  rest(
    "artifact agents",
    "comments.read",
    [`GET ${ARTS}/agents`],
    read((id) => `${A(id)}/agents`, 200),
  ),
  // #2035: stop (DELETE) or undo (PUT) a thread's agent. The floor is comments.write; the service allows the agent's person and the owner. A malformed
  // thread id stops at 400 bad_request, so nothing is written.
  ...(["DELETE", "PUT"] as const).map((m) =>
    rest(
      `comments thread agent ${m.toLowerCase()}`,
      "comments.write",
      [`${m} ${ARTS}/comments/:threadId/agents/:key`],
      exact(
        m,
        (id) => `${A(id)}/comments/${BAD}/agents/${BAD}`,
        () => ({}),
        badRequest,
      ),
    ),
  ),
  rest(
    "comments delete",
    "comments.write",
    [`DELETE ${ARTS}/comments/:threadId/comments/:commentId`],
    exact(
      "DELETE",
      (id) => `${A(id)}/comments/${BAD}/comments/${BAD}`,
      () => ({}),
      badRequest,
    ),
  ),
  rest(
    "anon id",
    "anonId",
    [`GET ${ARTS}/anon-id`],
    read((id) => `${A(id)}/anon-id`, 200),
  ),
  // Content
  rest(
    "content mint",
    "content.mint",
    [`GET ${ARTS}/content-url`],
    read((id) => `${A(id)}/content-url`, 200),
  ),
  // #3929: pin a page for oneself (gated by library.pins). A real write, but
  // only the caller's own pin row: idempotent and harmless to access.
  {
    ...rest(
      "rest pin",
      "pin",
      [`POST ${ARTS}/pin`],
      exact(
        "POST",
        (id) => `${A(id)}/pin`,
        () => ({}),
        (r) => r.status === 200,
      ),
    ),
    mutates: "data",
  },
  // #3996: server-side PDF export mint (read-shaped POST).
  rest(
    "pdf export mint",
    "view",
    [`POST ${ARTS}/pdf`],
    exact(
      "POST",
      (id) => `${A(id)}/pdf`,
      () => ({ body: {} }),
      (r) => r.status === 200,
    ),
  ),
  {
    name: "content /c/ frame",
    action: "content.mint",
    via: "rest",
    routes: ["content:GET /*"],
    probe: frame,
  },
  {
    name: "content /c/?dl=1",
    action: "view",
    via: "mcp",
    routes: ["content:GET /*", "tool:get_artifact"],
    probe: download,
  },
  {
    name: "content /p/",
    action: "public.link",
    via: "content",
    routes: ["content:GET /*"],
    probe: publicLink,
  },
  // A missing reference fails validation only after the member and page gates.
  rest(
    "agent profile",
    "agent.profile",
    [`GET ${ARTS}/agent-profile`],
    byCookie(read((id) => `${A(id)}/agent-profile`, 400)),
  ),
  // Sockets: the upgrade check runs after every access check (426 = allowed
  // in refusal mode); real mode opens the socket (101) and closes it.
  withReal(
    rest(
      "ws subscribe",
      "subscribe",
      [`GET ${ARTS}/data-subscribe`],
      read((id) => `${A(id)}/data-subscribe?collection=c`, 426),
    ),
    socket((id) => `${A(id)}/data-subscribe?collection=c`),
  ),
  withReal(
    rest(
      "ws events",
      "events",
      [`GET ${ARTS}/events`],
      read((id) => `${A(id)}/events`, 426),
    ),
    socket((id) => `${A(id)}/events`),
  ),
  // #3998: live telemetry streams (gated behind Quonfig artifacts.streams).
  rest(
    "ws stream",
    "subscribe",
    [`GET ${ARTS}/streams/:name`],
    read((id) => `${A(id)}/streams/probe`, 400, 403, 426),
  ),
  rest(
    "rest stream action",
    "publish",
    [`POST ${ARTS}/streams/:name/action`],
    exact(
      "POST",
      (id) => `${A(id)}/streams/probe/action`,
      () => ({ body: { action: "probe" } }),
      (r) => r.status === 403 && r.code === "capability_denied",
      (r) => r.status === 403 && r.code === "forbidden",
    ),
  ),
  // #1100: the doc room socket (view to join; edit is a role inside it).
  // The world's artifacts aren't docs: past the access check the route
  // answers 400 not-a-doc, so 400 is the allowed answer (a denial is 404).
  rest(
    "ws doc",
    "events",
    [`GET ${ARTS}/doc`],
    read((id) => `${A(id)}/doc`, 400, 426),
  ),
  // #4270: the doc's live Yjs state over REST (gated by desktop.local_sync):
  // any signed-in reader. As for the socket, the world's artifacts aren't
  // docs, so 400 not-a-doc is the allowed answer (a denial is 401 or 404).
  rest(
    "rest doc state",
    "doc.state",
    [`GET ${ARTS}/doc/state`],
    read((id) => `${A(id)}/doc/state`, 400),
  ),
  // MCP
  mcp(
    "design_create",
    "reach",
    tool(
      "design_create",
      () => ({ title: "Probe", spaceId: SOME_ID, requestId: DESIGN_REQUEST }),
      (o) => !o.isError || /^not_found\b/.test(o.text),
    ),
  ),
  mcp(
    "design_inspect",
    "version.file",
    tool("design_inspect", (id) => ({ id }), notDesignTool),
  ),
  mcp(
    "design_apply",
    "publish",
    tool("design_apply", (id) => ({ id, ...DESIGN_APPLY }), notDesignTool),
  ),
  mcp(
    "design_undo",
    "publish",
    tool("design_undo", (id) => ({ id, ...DESIGN_UNDO }), notDesignTool),
  ),
  mcp(
    "get_artifact",
    "view",
    tool("get_artifact", (id) => ({ id })),
  ),
  mcp(
    "request_signatures",
    "publish",
    tool(
      "request_signatures",
      (id) => ({ id }),
      (o) => o.isError && /Provide parties/.test(o.text),
    ),
    "data",
  ),
  mcp(
    "signing_status",
    "view",
    tool("signing_status", (id) => ({ id })),
  ),
  mcp(
    "withdraw_signature_request",
    "publish",
    tool(
      "withdraw_signature_request",
      (id) => ({ id, requestId: SOME_ID }),
      (o) => o.isError && /Signature request not found/.test(o.text),
    ),
    "data",
  ),
  mcp(
    "download_pdf",
    "view",
    tool("download_pdf", (id) => ({ id })),
  ),
  mcp(
    "list_artifacts",
    "list",
    toolList("list_artifacts", () => ({ scope: "all" })),
  ),
  mcp(
    "search_artifacts",
    "list",
    toolList("search_artifacts", (id) => ({ q: id })),
  ),
  // #1499: folders. Reads of a folder nobody holds are not_found for every
  // caller past the gate (reach); the writes make a folder in the caller's
  // own My Artifacts first and act on it, so the documented owner rights
  // decide (share-row.md, "Who can do what with folders").
  mcp(
    "get_folder",
    "reach",
    tool(
      "get_folder",
      () => ({ id: SOME_ID }),
      (o) => !o.isError || /^not_found\b/.test(o.text),
    ),
  ),
  mcp(
    "create_folder",
    "folder.write",
    tool("create_folder", () => ({ name: uniqFolderName() })),
    "data",
  ),
  mcp("rename_folder", "folder.write", folderTool("rename_folder"), "data"),
  mcp("trash_folder", "folder.write", folderTool("trash_folder"), "data"),
  mcp("restore_folder", "folder.write", folderTool("restore_folder"), "data"),
  mcp("move_folder", "folder.write", folderTool("move_folder"), "data"),
  mcp(
    "move_artifact_folder",
    "move",
    tool(
      "move_artifact_folder",
      (id) => ({ id, folderId: null }),
      (o) => !o.isError,
      (o) => /^(folder_add_owner_only|move_needs_share_right)\b/.test(o.text),
    ),
    "data",
  ),
  mcp(
    "move_artifacts_folder",
    "move",
    tool(
      "move_artifacts_folder",
      (id) => ({ ids: [id], folderId: null }),
      (o) => !o.isError,
      (o) => /^(folder_add_owner_only|move_needs_share_right)\b/.test(o.text),
    ),
    "data",
  ),
  mcp(
    "suggest_folder",
    "reach",
    tool("suggest_folder", () => ({ title: "Roadmap" })),
  ),
  mcp(
    "list_versions",
    "versions",
    tool("list_versions", (id) => ({ id })),
  ),
  mcp(
    "restore_version",
    "restore",
    tool("restore_version", (id) => ({ id, version: 1 })),
    "data",
  ),
  // #1100: offered while docs are available (the matrix opens DOC_SWITCH). The
  // world's artifacts aren't docs, so an allowed caller reaches bad_request
  // not_a_doc after the publish check (nothing written).
  mcp(
    "edit_doc",
    "publish",
    tool(
      "edit_doc",
      (id) => ({ id, ops: [{ op: "delete", quote: "probe" }] }),
      // The "not a doc" tool error is the allowed answer, as the REST doc
      // route counts 400 not-a-doc (#2490): matched by the not-a-doc reason
      // only, never any bad_request (a schema error can precede the access
      // check) and never a denial.
      (o) => o.isError && NOT_A_DOC.test(o.text),
    ),
    undefined,
    "edit_doc",
  ),
  // #4142: MCP edit_doc({ suggest: true }).
  // Viewers (including inherited comment access on team/public/space artifacts)
  // receive forbidden; allowed publish-level callers reach bad_request not_a_doc.
  {
    ...mcp(
      "edit_doc",
      "publish",
      tool(
        "edit_doc",
        (id) => ({
          id,
          ops: [{ op: "delete", quote: "probe" }],
          suggest: true,
        }),
        (o) => o.isError && NOT_A_DOC.test(o.text),
        (o) => /^forbidden\b/.test(o.text),
      ),
      undefined,
      "edit_doc",
    ),
    name: "mcp edit_doc suggest",
  },
  withReal(
    mcp(
      "share_artifact",
      "share",
      tool(
        "share_artifact",
        (id, cred) => {
          if (!cred.email)
            throw new Unexpected("share_artifact needs cred.email");
          return { id, email: cred.email, role: "viewer" };
        },
        // Sharing with oneself fails after the owner check: nothing written.
        (o) => o.isError && /Cannot share with yourself/.test(o.text),
      ),
    ),
    // On the copy: the probe address, now an editor.
    tool("share_artifact", (id) => ({
      id,
      email: PROBE_SHARE_EMAIL,
      role: "editor",
    })),
  ),
  mcp(
    "unshare_artifact",
    "unshare",
    tool("unshare_artifact", (id) => ({ id, email: PROBE_SHARE_EMAIL })),
    "access",
  ),
  mcp(
    "set_visibility",
    "visibility",
    tool("set_visibility", (id) => ({ id, visibility: "private" })),
    "access",
  ),
  mcp(
    "delete_artifact",
    "delete",
    tool("delete_artifact", (id) => ({ id })),
    "access",
  ),
  mcp(
    "undelete_artifact",
    "undelete",
    tool("undelete_artifact", (id) => ({ id })),
    "access",
  ),
  mcp("artifact_data_get", "data.read", data("get", { docId: "d" })),
  mcp("artifact_data_list", "data.read", data("list")),
  mcp("artifact_data_query", "data.read", data("query", { query: {} })),
  mcp(
    "artifact_data_set",
    "data.write",
    data("set", { docId: "probe", data: { p: 1 } }),
    "data",
  ),
  mcp(
    "artifact_data_update",
    "data.write",
    data("update", { docId: "probe", patch: { p: 2 } }),
    "data",
  ),
  mcp(
    "artifact_data_delete",
    "data.write",
    data("delete", { docId: "probe-none" }),
    "data",
  ),
  withReal(
    mcp(
      "publish_artifact",
      "publish",
      tool(
        "publish_artifact",
        (id) => ({ id, ...PUBLISH_BODY(SOME_ID) }),
        (o) => o.isError && /^use_move\b/.test(o.text),
      ),
    ),
    // A new version of the copy.
    tool("publish_artifact", (id) => ({
      id,
      format: "html",
      content: "<p>probe</p>",
    })),
  ),
  // #681 D: id and only settings: the PATCH path, owner or manager.
  {
    ...mcp(
      "publish_artifact",
      "visibility",
      tool(
        "publish_artifact",
        (id) => ({ id, visibility: "private" }),
        undefined,
        (o) => /only the owner can change sharing/.test(o.text),
      ),
      "access",
    ),
    name: "mcp publish_artifact (settings only)",
  },
  // #681 D: id and only a description: editor+, as PATCH title/description.
  {
    ...mcp(
      "publish_artifact",
      "publish",
      tool("publish_artifact", (id) => ({ id, description: "probe" })),
      "data",
    ),
    name: "mcp publish_artifact (settings only, description)",
  },
  // #1540: as the REST edits probe, an edit that misses.
  {
    ...mcp(
      "publish_artifact",
      "publish",
      tool(
        "publish_artifact",
        (id) => ({ id, edits: [{ old: EDIT_MISS, new: "x" }] }),
        (o) => o.isError && /^edit_failed\b/.test(o.text),
      ),
    ),
    name: "mcp publish_artifact (edits)",
  },
  mcp(
    "create_upload",
    "upload",
    tool("create_upload", (id) => ({
      artifactId: id,
      path: "probe.txt",
      size: 1,
      contentType: "text/plain",
    })),
    "data",
  ),
  // #4263: a chunk goes to the caller's own upload (artifacts.react_runtime is
  // on in the matrix). Reserve one on the artifact first: a caller refused
  // there is refused here, and one who may upload sends its one byte.
  mcp(
    "append_upload_chunk",
    "upload",
    async (base: string, cred: Cred, id: string, io?: ProbeIO) => {
      if (!cred.token) return "deny" as const;
      const made = await callTool(io, base, cred, "create_upload", {
        artifactId: id,
        path: "probe.txt",
        size: 1,
        contentType: "text/plain",
      });
      if (DENY_MCP.has(made.http)) return "deny" as const;
      const uploadId = (made.structured as { uploadId?: string } | undefined)
        ?.uploadId;
      if (made.isError || !uploadId) {
        if (
          made.http === 200 &&
          /^(not_found|space_forbidden)\b/.test(made.text)
        )
          return "deny" as const;
        throw new Unexpected(
          `append_upload_chunk: ${made.http} ${made.text.slice(0, 200)}`,
        );
      }
      const o = await callTool(io, base, cred, "append_upload_chunk", {
        uploadId,
        index: 0,
        data: "x",
        encoding: "utf8",
        final: true,
      });
      if (DENY_MCP.has(o.http)) return "deny" as const;
      if (o.http === 200 && !o.isError) return "allow" as const;
      throw new Unexpected(
        `append_upload_chunk: ${o.http} ${o.text.slice(0, 200)}`,
      );
    },
    "data",
  ),
  // #682 comments over MCP. The write probes stop after the access rules at
  // a request that fails (an empty body; a thread that does not exist), so
  // nothing is written.
  mcp(
    "list_comments",
    "comments.read",
    tool("list_comments", (id) => ({ id })),
  ),
  mcp(
    "create_comment_picture",
    "comments.write",
    tool(
      "create_comment_picture",
      (id) => ({ id, type: "text/plain", bytes: 1 }),
      (o) => o.isError && /^unsupported_format\b/.test(o.text),
    ),
  ),
  mcp(
    "get_comment_picture",
    "comments.read",
    tool(
      "get_comment_picture",
      (id) => ({ id, pictureId: "invalid.id" }),
      (o) => o.isError && /^bad_request: Invalid pictureId/.test(o.text),
    ),
  ),
  mcp(
    "add_comment",
    "comments.write",
    tool(
      "add_comment",
      (id) => ({ id, body: " " }),
      (o) => o.isError && /^invalid_body\b/.test(o.text),
    ),
  ),
  mcp(
    "resolve_comment",
    "comments.write",
    tool(
      "resolve_comment",
      (id) => ({ id, threadId: SOME_ID }),
      (o) => o.isError && /^not_found: No such thread/.test(o.text),
    ),
  ),
  // #2511: withdraw and edit over MCP; a thread that does not exist stops them
  // after the access rules, so nothing is written.
  mcp(
    "withdraw_ask",
    "comments.write",
    tool(
      "withdraw_ask",
      (id) => ({ id, threadId: SOME_ID, commentId: SOME_ID }),
      (o) => o.isError && /^not_found: No such thread/.test(o.text),
    ),
  ),
  mcp(
    "edit_comment",
    "comments.write",
    tool(
      "edit_comment",
      (id) => ({ id, threadId: SOME_ID, commentId: SOME_ID, body: "x" }),
      (o) => o.isError && /^not_found: No such thread/.test(o.text),
    ),
  ),
  mcp(
    "react_to_comment",
    "comments.write",
    tool(
      "react_to_comment",
      (id) => ({ id, threadId: SOME_ID, commentId: SOME_ID, emoji: "👍" }),
      (o) => o.isError && /^not_found: No such thread/.test(o.text),
    ),
  ),
  // #2536: place or remove an ask slot over MCP (editor or owner only).
  mcp(
    "place_ask",
    "publish",
    tool(
      "place_ask",
      (id) => ({
        id,
        key: "probe",
        homeArtifactId: id,
        threadId: SOME_ID,
        commentId: SOME_ID,
      }),
      (o) => o.isError && /^not_found: No such thread/.test(o.text),
    ),
  ),
  mcp(
    "remove_ask_slot",
    "publish",
    tool("remove_ask_slot", (id) => ({ id, key: "probe-none" })),
  ),
  // #4363: attach or detach over MCP (edit on the parent, the service checks).
  mcp(
    "attach_artifact",
    "publish",
    tool(
      "attach_artifact",
      (id) => ({ parentId: id, artifactId: id }),
      (o) => o.isError && /^bad_request: A page can't be attached/.test(o.text),
    ),
  ),
  mcp(
    "detach_artifact",
    "publish",
    tool("detach_artifact", (id) => ({ parentId: id, artifactId: SOME_ID })),
  ),
  mcp(
    "list_user_decisions",
    "reach",
    tool("list_user_decisions", (artifactId) => ({ artifactId })),
  ),
  // Not artifact-scoped (the caller's publishable spaces).
  mcp(
    "list_spaces",
    "reach",
    tool("list_spaces", () => ({})),
  ),
  // #1372, not artifact-scoped: proposes a role change in the caller's own
  // bus (it never applies one). Past the gate it answers a named conflict
  // (no machine connected, or no such open agent), so it writes nothing.
  mcp(
    "bus_role_propose",
    "reach",
    tool(
      "bus_role_propose",
      () => ({
        action: "set",
        namespace: "probe/ns",
        name: "probe-role",
        agent: "probe-agent",
      }),
      (o) => !o.isError || /^conflict\b/.test(o.text),
    ),
  ),
  mcp(
    "github_get_pr",
    "reach",
    tool(
      "github_get_pr",
      () => ({ repo: "open-artifacts-ai/none", prNumber: 1 }),
      (o) => !o.isError || /^not_found\b/.test(o.text),
    ),
  ),
  mcp(
    "github_get_checks",
    "reach",
    tool(
      "github_get_checks",
      () => ({ repo: "open-artifacts-ai/none", prNumber: 1 }),
      (o) => !o.isError || /^not_found\b/.test(o.text),
    ),
  ),
  mcp(
    "github_list_releases",
    "reach",
    tool(
      "github_list_releases",
      () => ({ repo: "open-artifacts-ai/none" }),
      (o) => !o.isError || /^not_found\b/.test(o.text),
    ),
  ),
  mcp(
    "github_get_file",
    "reach",
    tool(
      "github_get_file",
      () => ({
        repo: "open-artifacts-ai/none",
        sha: "0123456789abcdef0123456789abcdef01234567",
        path: "README.md",
      }),
      (o) => !o.isError || /^not_found\b/.test(o.text),
    ),
  ),
  mcp(
    "github_get_diff",
    "reach",
    tool(
      "github_get_diff",
      () => ({ repo: "open-artifacts-ai/none", prNumber: 1 }),
      (o) => !o.isError || /^not_found\b/.test(o.text),
    ),
  ),
  // #1218 / #6135: unified Private Memory + workspace L2 memory tools on main /mcp.
  mcp(
    "load_memory",
    "reach",
    tool("load_memory", () => ({})),
  ),
  mcp(
    "save_memory",
    "reach",
    tool(
      "save_memory",
      () => ({
        id: "7Hq2mXc9KpR4tWbZ",
        expectedVersion: 1,
        title: "probe",
        summary: "probe",
        body: "probe",
      }),
      (o) => !o.isError || /^not_found\b/.test(o.text),
    ),
  ),
  mcp(
    "forget_memory",
    "reach",
    tool(
      "forget_memory",
      () => ({ id: "7Hq2mXc9KpR4tWbZ", expectedVersion: 1 }),
      (o) => !o.isError || /^not_found\b/.test(o.text),
    ),
  ),
  mcp(
    "stage_memory_proposals",
    "reach",
    tool("stage_memory_proposals", () => ({
      proposals: [
        {
          scope: "global",
          cadence: "alwaysOn",
          title: "probe",
          summary: "probe",
          body: "probe",
        },
      ],
    })),
  ),
  mcp(
    "memory_search",
    "reach",
    tool("memory_search", () => ({ q: "probe" })),
  ),
  mcp(
    "memory_read",
    "view",
    tool("memory_read", (id) => ({ kind: "artifact", id })),
  ),
  // #3998: live telemetry stream health (gated behind Quonfig artifacts.streams).
  mcp(
    "stream_health",
    "reach",
    tool("stream_health", () => ({ stream: "probe" })),
  ),
  // #5431: OA Instance Config MCP (gated behind Quonfig mcp.instance_config).
  mcp(
    "inspect_instance_config",
    "reach",
    tool("inspect_instance_config", () => ({ section: "profile" })),
  ),
  // #5718 Knowledge Graph Slice 1 MCP tools (gated behind knowledge.graph).
  mcp(
    "get_backlinks",
    "view",
    tool("get_backlinks", (artifactId) => ({ artifactId })),
  ),
  mcp(
    "list_entities",
    "reach",
    tool("list_entities", () => ({})),
  ),
  mcp(
    "get_entity_timeline",
    "reach",
    tool(
      "get_entity_timeline",
      () => ({ entity: "domain:probe.example" }),
      (o) => !o.isError || /^not_found\b/.test(o.text),
    ),
  ),
  mcp(
    "link_artifacts",
    "publish",
    tool(
      "link_artifacts",
      (id) => ({
        sourceArtifactId: id,
        targetArtifactId: id,
      }),
      (o) =>
        o.isError &&
        /^bad_request: A supersedes link on the same artifact/.test(o.text),
    ),
  ),
  mcp(
    "tag_entity",
    "publish",
    tool("tag_entity", (artifactId) => ({
      action: "tag",
      artifactId,
      kind: "company",
      displayName: "probe.example",
    })),
  ),
  mcp(
    "manage_connectors",
    "reach",
    tool("manage_connectors", () => ({ action: "list" })),
  ),
  mcp(
    "propose_instance_change",
    "reach",
    tool("propose_instance_change", () => ({
      section: "profile",
      operation: "profile.update",
      patch: { displayName: "Probe" },
      reason: "probe",
      requestId: "probe_req_1234",
    })),
  ),
];

/**
 * Artifact-scoped ROUTE_POLICY and TOOL_POLICY entries that no surface
 * lists (P5 asserts this is empty, as the matrix does).
 */
export function uncovered(
  surfaces: readonly Surface[],
  routePolicy: Readonly<Record<string, object>>,
  toolPolicy: Readonly<Record<string, object>>,
): string[] {
  const have = new Set(surfaces.flatMap((s) => s.routes));
  return [
    ...Object.entries(routePolicy)
      .filter(([k, p]) => "artifact" in p && !have.has(k))
      .map(([k]) => k),
    ...Object.keys(toolPolicy)
      .map((t) => `tool:${t}`)
      .filter((k) => !have.has(k)),
  ];
}

// ------------------------------------------------- non-artifact routes

/** The ids the instance routes need (a shared space, a member, a departed one). */
export type OrgTarget = {
  spaceId: string;
  memberId: string;
  departedId: string;
  /**
   * A member of `spaceId` only through an Every space mapping: the one member
   * PUT .../members/:userId can name past the manager rule and change nothing
   * (the matrix's everySpaceMember). It takes a connected directory. Absent:
   * that route has no refusal, so its probe won't send and
   * scripts/authz-probe.ts skips it (OrgSurface.refuseNeeds).
   */
  spaceMemberId?: string;
  /** A group mapped to `spaceId` (viewer). Absent: an unknown group. */
  groupId?: string;
  /**
   * The matrix's per-cell throwaways: present, every write probe writes for
   * real and only a success counts as allowed (see ORG_WRITES).
   */
  real?: Partial<OrgReal>;
};

/** Per-cell throwaways for the real write probes (ORG_WRITES `needs`). */
export type OrgReal = {
  /** An active member the probe may change, restrict or remove. */
  memberId: string;
  /** A removed member the probe may restore. */
  removedId: string;
  /** A removed member with nothing in their personal space the probe may erase. */
  erasableId: string;
  /** An active member with a Google link the probe may reset. */
  linkedId: string;
  /** An active member restricted by hand (the probe lifts it). */
  restrictedId: string;
  /** A directory group nothing maps or restricts. */
  groupId: string;
  /** A restricted group (the probe lifts it). */
  restrictedGroupId: string;
  /** A group mapped to every space (the probe removes the mapping). */
  orgMappingGroupId: string;
  /**
   * An empty copy of S: its members, a viewer and a manager mapping
   * (SpaceTarget.groups), so a delete answers 204.
   */
  spaceId: string;
  /** The copy's editor (S's) and the group its viewer mapping maps. */
  spaceEditorId: string;
  spaceGroupId: string;
  /** The caller's own live token and OAuth grant. */
  tokenId: string;
  grantId: string;
  /** #1291: the caller's own bus machine (a D1 row). */
  busMachineId: string;
  busRoleProposalId: string;
  /** An enrolled device owned by the caller in the local matrix. */
  subscriptionId: string;
  /** #4453: an iPhone (APNs device) owned by the caller in the local matrix. */
  apnsDeviceId: string;
  /** #4145 Slice 2: a saved inbox filter owned by the caller in the local matrix. */
  inboxFilterId: string;
  /** An address nobody holds (an invite). */
  email: string;
  /** An active member who may take a departed member's artifacts. */
  successorId: string;
  /** #3313: a public html artifact a site may be pointed at. */
  publicArtifactId: string;
  /** #1499: a live folder in the caller's My Artifacts (a placeholder if they cannot make one). */
  folderId: string;
  /** #1499: a second live folder in the caller's My Artifacts, used as a merge target. */
  mergeTargetFolderId: string;
  /** #4591: a fresh linked namespace owned by the probe caller. */
  linkedProject: string;
  /** #1499: a signed merge undo token for the caller's My Artifacts. */
  mergeUndoToken: string;
  /** #1499: a trashed folder in the caller's My Artifacts. */
  trashedFolderId: string;
  /** #1499: a live folder in the caller's My Artifacts with a share row for probe-share@example.com. */
  sharedFolderId: string;
  /** #1499: a live page in the caller's My Artifacts (a placeholder if they cannot publish one). */
  ownArtifactId: string;
};

/**
 * How a route is guarded: an org action, or any signed-in caller (`space`:
 * the service then requires a member of the space, or its manager, or an
 * org admin).
 */
export type OrgRule =
  | { org: string }
  | { user: true; space?: "member" | "manager" | "admin" };

export type OrgSurface = {
  route: string;
  rule: OrgRule;
  /** Writes even as a read probe (the probe script skips it). */
  mutates?: "data";
  /**
   * A write with no refusal-after-access request (see ORG_WRITES): only the
   * matrix's real mode shows its allow. "no-directory": the refusal works
   * only on an install without a directory.
   */
  realOnly?: true | "no-directory";
  /**
   * Allowed, it changes the whole instance (the directory connection): the
   * matrix runs its allowed callers last, on their own.
   */
  instance?: true;
  /** The per-cell throwaways its real write needs. */
  needs?: readonly (keyof OrgReal)[];
  /** The OrgTarget field its refusal needs; without it, skip the route. */
  refuseNeeds?: "spaceMemberId";
  /**
   * Answers only on a hosted install: elsewhere its handler is 404 for
   * everyone (orgExpected's `world`), and only that 404 (or the auth
   * layer's 401) is a refusal.
   */
  hostedOnly?: true;
  probe(base: string, cred: Cred, t: OrgTarget, io?: ProbeIO): Promise<Verdict>;
};

const fill = (path: string, t: OrgTarget) =>
  path
    .replace(/^\/api\/v1\/spaces\/:id/, `/api/v1/spaces/${t.spaceId}`)
    .replace(/\/members\/:id\/transfer$/, `/members/${t.departedId}/transfer`)
    .replace(":id", t.memberId)
    .replace(":userId", t.memberId)
    .replace(":groupId", "probe-group")
    .replace(":grantId", "probe-grant")
    // #3313: a site host. A public hostname, never the literal route key.
    .replace(":host", "docs.example.com")
    // #5431: a syntactically valid handoff token (24+ chars) that matches no row.
    .replace(":token", "probe_token_1234567890123456")
    // An unknown query key: 400 past the guard, before any Google call.
    .replace(/\/directory\/groups$/, "/directory/groups?probe=1");

/** One request: a path and an optional JSON body. */
type Req = { path: string; body?: unknown };
type Ctx = {
  t: OrgTarget;
  /** The caller's own user id (GET R.me), or a placeholder for no one. */
  self: () => Promise<string>;
};

/**
 * An instance write probe's two modes (X-OA-Request on in both, so every
 * request runs through the CSRF check, readOnlyCap and the route's rules):
 * - refuse (redline's cross-install suite, scripts/authz-probe.ts): a
 *   request answered only after the route's last access rule that writes
 *   nothing (an invalid body, the caller themself as a target the route
 *   refuses, a no-op). Absent: none exists on every install (realOnly).
 * - real (the matrix, OrgTarget.real): a real write on per-cell throwaways;
 *   allowed only on the route's documented success (2xx) or a named
 *   business conflict.
 */
type OrgWrite = {
  refuse?: {
    req: (c: Ctx) => Promise<Req>;
    allow: (r: Answer) => boolean;
    /** Only an install without a directory answers past the rules. */
    noDirectory?: true;
    /** The OrgTarget field the request needs (it won't send without it). */
    needs?: "spaceMemberId";
  };
  real: {
    needs?: readonly (keyof OrgReal)[];
    req: (r: OrgReal, c: Ctx) => Promise<Req> | Req;
    allow: (r: Answer) => boolean;
  };
  instance?: true;
};

const code =
  (...c: string[]) =>
  (r: Answer) =>
    c.includes(r.code);
/** #4730: a missing card reached its handler, distinct from a policy or flag denial. */
const noSystemAsk = (r: Answer) =>
  r.status === 404 &&
  r.code === "not_found" &&
  r.message === "No such system Ask";
/** #5431: the 404 of a connector handoff the caller does not have (distinct from the policy gate's 404). */
const noHandoff = (r: Answer) =>
  r.status === 404 &&
  r.code === "not_found" &&
  r.message === "Handoff not found.";
/** #5431: the 404 of cancelling a pending connector handoff the caller does not have. */
const noPendingHandoff = (r: Answer) =>
  r.status === 404 &&
  r.code === "not_found" &&
  r.message === "Pending handoff not found.";
/** #2577: the 404 of a request the caller does not hold (see NO_HELD in services/agent-requests.ts). */
const noHeld = (r: Answer) =>
  r.code === "not_found" && r.message === "No such held request";
/** #2577 S2: the 404 of a "listens to" entry the caller does not have (see NO_LISTEN in services/agent-requests.ts). */
const noListen = (r: Answer) =>
  r.code === "not_found" && r.message === "No such entry";
const ok =
  (...s: number[]) =>
  (r: Answer) =>
    s.includes(r.status);
/**
 * A hosted-only route off hosted: anything but its 404 (or the 401 of a
 * caller with no live session) counts as allowed.
 */
const hostedOnlyAllow = (r: Answer) => !DENY.has(r.status);
const either =
  (...f: ((r: Answer) => boolean)[]) =>
  (r: Answer) =>
    f.some((g) => g(r));

/** Refused by the body's validation, after every access rule. */
const invalid = (): NonNullable<OrgWrite["refuse"]> => ({
  req: async () => ({ path: "", body: { probe: 1 } }),
  allow: badRequest,
});

/** The caller's own user id (GET R.me), or a placeholder for no one. */
async function selfId(
  io: ProbeIO | undefined,
  base: string,
  cred: Cred,
): Promise<string> {
  const r = await send(io, base, "/api/v1/me", cred);
  if (r.status !== 200) return SOME_ID;
  return (JSON.parse(r.body) as { user: { id: string } }).user.id;
}

const MEMBERS = "/api/v1/members";
const SPACES = "/api/v1/spaces";
const DIR = "/api/v1/directory";
const syncOff = code("directory_sync_off");

function connectorProbe(
  body: Record<string, unknown>,
  expected = "not_found",
): OrgWrite {
  const probe = {
    req: async () => ({ path: "", body }),
    allow: (r: Answer) =>
      expected === "not_found"
        ? r.status === 404 && r.message === "Connector not found."
        : r.code === expected,
  };
  return { refuse: probe, real: probe };
}

/** Every instance write route's two requests (ORG's non-GET routes). */
export const ORG_WRITES: Readonly<Record<string, OrgWrite>> = {
  "PATCH /api/v1/me": {
    refuse: invalid(),
    real: {
      req: () => ({ path: "", body: { displayName: "Probe" } }),
      allow: ok(200),
    },
  },
  // #2512 S2: the caller's own inbox items; ids that are not theirs change nothing.
  // #4746. Invalid setup ids exercise the signed-in route gate without
  // requiring a Desktop sign-in or replacing an existing attempt.
  "POST /api/v1/desktop/enroll-machine": {
    refuse: invalid(),
    real: {
      req: () => ({ path: "", body: { hub: "not-a-client-field" } }),
      allow: badRequest,
    },
  },
  "POST /api/v1/desktop/connections": {
    refuse: invalid(),
    real: { req: () => ({ path: "", body: { start: {} } }), allow: badRequest },
  },
  "POST /api/v1/desktop/handoff": {
    refuse: { req: async () => ({ path: "" }), allow: ok(200) },
    real: { req: () => ({ path: "" }), allow: ok(200) },
  },
  "POST /api/v1/me/inbox/read": {
    refuse: invalid(),
    real: {
      req: () => ({ path: "", body: { ids: [] } }),
      allow: ok(200),
    },
  },
  // #2762: an allowed caller gets 400 for a bad `until` before any lookup (a
  // capped caller's 404 is the cap's, so a 404 could not tell them apart).
  "POST /api/v1/me/inbox/:id/later": {
    refuse: {
      req: async () => ({
        path: "/api/v1/me/inbox/ask%3Anone/later",
        body: { until: "never" },
      }),
      allow: code("bad_request"),
    },
    real: {
      req: () => ({
        path: "/api/v1/me/inbox/ask%3Anone/later",
        body: { until: "never" },
      }),
      allow: code("bad_request"),
    },
  },
  // #2577: the "listens to" asked flag: once, idempotent; a probe of a live install only sets the caller's own flag.
  "POST /api/v1/me/onboarding/listens-asked": {
    refuse: { req: async () => ({ path: "" }), allow: ok(200) },
    real: { req: () => ({ path: "" }), allow: ok(200) },
  },
  "POST /api/v1/me/inbox/read-all": {
    refuse: { req: async () => ({ path: "" }), allow: ok(200) },
    real: { req: () => ({ path: "" }), allow: ok(200) },
  },
  // #1500: no platform capability in this matrix. Session paths are exercised in xshare.1500.test.ts.
  "POST /api/v1/xshare/home/confirm": {
    real: { req: () => ({ path: "", body: {} }), allow: hostedOnlyAllow },
  },
  "DELETE /api/v1/xshare/network/:id": {
    real: { req: () => ({ path: "", body: {} }), allow: hostedOnlyAllow },
  },
  "PUT /api/v1/xshare/inbox/:id/network": {
    real: { req: () => ({ path: "", body: {} }), allow: hostedOnlyAllow },
  },
  "POST /api/v1/xshare/inbox/:id/accept": {
    real: { req: () => ({ path: "", body: {} }), allow: hostedOnlyAllow },
  },
  "POST /api/v1/xshare/inbox/:id/block": {
    real: { req: () => ({ path: "", body: {} }), allow: hostedOnlyAllow },
  },
  "POST /api/v1/xshare/inbox/:id/hide": {
    real: { req: () => ({ path: "", body: {} }), allow: hostedOnlyAllow },
  },
  "POST /api/v1/xshare/inbox/:id/open": {
    real: { req: () => ({ path: "", body: {} }), allow: hostedOnlyAllow },
  },
  // #4145 Slice 2: saved inbox filters and bulk triage.
  "POST /api/v1/me/inbox/filters": {
    refuse: invalid(),
    real: {
      req: () => ({ path: "", body: {} }),
      allow: code("bad_request"),
    },
  },
  "PATCH /api/v1/me/inbox/filters/:id": {
    real: {
      needs: ["inboxFilterId"],
      req: (r) => ({
        path: `/api/v1/me/inbox/filters/${r.inboxFilterId}`,
        body: { name: "Updated" },
      }),
      allow: ok(200),
    },
  },
  "DELETE /api/v1/me/inbox/filters/:id": {
    real: {
      needs: ["inboxFilterId"],
      req: (r) => ({
        path: `/api/v1/me/inbox/filters/${r.inboxFilterId}`,
      }),
      allow: ok(204),
    },
  },
  "POST /api/v1/me/inbox/bulk": {
    refuse: invalid(),
    real: {
      req: () => ({ path: "", body: {} }),
      allow: code("bad_request"),
    },
  },
  // #3087 slice 7 / #3774: the caller's own sign-in methods; removing one requires a fresh sign-in, so the matrix's session stops at reauth_required past the auth guard (writes nothing).
  "DELETE /api/v1/me/sign-in-methods/:provider": {
    real: {
      req: () => ({ path: "/api/v1/me/sign-in-methods/unknown" }),
      allow: code("reauth_required"),
    },
  },
  // #2512 S4: mutes. A body that names nothing is a 400 past the guard; an unmute of nothing is 204.
  "POST /api/v1/me/inbox/mutes": {
    refuse: invalid(),
    real: {
      req: () => ({ path: "", body: {} }),
      allow: code("bad_request"),
    },
  },
  // #2921: unmute by body (a thread agent). A body that names nothing is a 400 past the guard.
  "DELETE /api/v1/me/inbox/mutes": {
    refuse: invalid(),
    real: {
      req: () => ({ path: "", body: {} }),
      allow: code("bad_request"),
    },
  },
  "DELETE /api/v1/me/inbox/mutes/:kind/:id": {
    real: {
      req: () => ({ path: "/api/v1/me/inbox/mutes/page/none" }),
      allow: ok(204),
    },
  },
  // #2512 S4: the caller's own choices; the defaults saved back change nothing.
  "PUT /api/v1/me/notification-prefs": {
    refuse: invalid(),
    real: {
      req: () => ({
        path: "",
        body: {
          needsYou: { inApp: true, browser: false },
          updates: { inApp: true, browser: false },
          browserAllAsks: false,
          quietHours: null,
          timeZone: "UTC",
          lockScreenDetail: false,
        },
      }),
      allow: ok(200),
    },
  },
  // #3024 step 3: one test notification to the caller's own devices. No device
  // is a 200 with sent 0, so an instance without push keys answers 404
  // push_unavailable and a refusal mode writes nothing.
  "POST /api/v1/me/push/test": {
    refuse: {
      req: async () => ({ path: "", body: {} }),
      allow: (r) => ok(200)(r) || code("push_unavailable")(r),
    },
    real: {
      req: async () => ({ path: "", body: {} }),
      allow: (r) => ok(200)(r) || code("push_unavailable")(r),
    },
  },
  "POST /api/v1/me/push/subscriptions": {
    refuse: {
      req: async () => ({ path: "", body: {} }),
      allow: (r) => badRequest(r) || code("push_unavailable")(r),
    },
    real: {
      req: () => ({ path: "", body: {} }),
      allow: badRequest,
    },
  },
  // #4453 Slice 2: the caller's own iPhones (mobile.apns_push on and the APNS_*
  // secrets set in the matrix env). A real write only touches their own rows.
  "POST /api/v1/me/push/apns": {
    refuse: {
      req: async () => ({ path: "", body: {} }),
      allow: badRequest,
    },
    real: {
      req: () => ({ path: "", body: {} }),
      allow: badRequest,
    },
  },
  "DELETE /api/v1/me/push/apns/:id": {
    real: {
      needs: ["apnsDeviceId"],
      req: (r) => ({ path: `/api/v1/me/push/apns/${r.apnsDeviceId}` }),
      allow: ok(204),
    },
  },
  "PATCH /api/v1/me/push/subscriptions/:id": {
    real: {
      needs: ["subscriptionId"],
      req: (r) => ({
        path: `/api/v1/me/push/subscriptions/${r.subscriptionId}`,
        body: { needsYou: true },
      }),
      allow: ok(200),
    },
  },
  "DELETE /api/v1/me/push/subscriptions/:id": {
    real: {
      needs: ["subscriptionId"],
      req: (r) => ({
        path: `/api/v1/me/push/subscriptions/${r.subscriptionId}`,
      }),
      allow: ok(204),
    },
  },
  "POST /api/v1/members": {
    refuse: invalid(),
    real: {
      needs: ["email"],
      req: (r) => ({ path: "", body: { email: r.email, role: "member" } }),
      allow: ok(201),
    },
  },
  "PATCH /api/v1/members/:id": {
    refuse: invalid(),
    real: {
      needs: ["memberId"],
      req: (r) => ({
        path: `${MEMBERS}/${r.memberId}`,
        body: { role: "member" },
      }),
      allow: ok(200),
    },
  },
  // An owner can leave. Exercise deletion only on a per-cell throwaway.
  "DELETE /api/v1/members/:id": {
    real: {
      needs: ["memberId"],
      req: (r) => ({ path: `${MEMBERS}/${r.memberId}` }),
      allow: ok(204),
    },
  },
  // Refuse: the caller themself (active, so the owner is 409 member_active;
  // an admin is the owner's to manage, 403 owner_only).
  "POST /api/v1/members/:id/restore": {
    refuse: {
      req: async (c) => ({ path: `${MEMBERS}/${await c.self()}/restore` }),
      allow: code("member_active", "owner_only"),
    },
    real: {
      needs: ["removedId"],
      req: (r) => ({ path: `${MEMBERS}/${r.removedId}/restore` }),
      allow: ok(200),
    },
  },
  // Refuse: the caller themself (active, so the owner is 409 member_active;
  // an admin is the owner's to manage, 403 owner_only). Cookie sessions
  // only: a PAT or grant is 404 (members.erase.test.ts).
  "POST /api/v1/members/:id/erase": {
    refuse: {
      req: async (c) => ({ path: `${MEMBERS}/${await c.self()}/erase` }),
      allow: code("member_active", "owner_only"),
    },
    real: {
      needs: ["erasableId"],
      req: (r) => ({ path: `${MEMBERS}/${r.erasableId}/erase` }),
      allow: ok(204),
    },
  },
  "POST /api/v1/members/:id/transfer": {
    refuse: invalid(),
    // The departed member owns nothing: a transfer of no artifacts.
    real: {
      needs: ["successorId"],
      req: (r, c) => ({
        path: `${MEMBERS}/${c.t.departedId}/transfer`,
        body: { to: { kind: "user", userId: r.successorId } },
      }),
      allow: ok(200),
    },
  },
  // Refuse would be the caller themself, but the owner's own link is never
  // resettable (404, like no access): real only.
  "DELETE /api/v1/members/:id/identities/:provider": {
    real: {
      needs: ["linkedId"],
      req: (r) => ({ path: `${MEMBERS}/${r.linkedId}/identities/google` }),
      allow: ok(204),
    },
  },
  // Refuse: the caller themself (an owner or admin can't be restricted).
  "PUT /api/v1/members/:id/restricted": {
    refuse: {
      req: async (c) => ({ path: `${MEMBERS}/${await c.self()}/restricted` }),
      allow: code("restrict_admin"),
    },
    real: {
      needs: ["memberId"],
      req: (r) => ({ path: `${MEMBERS}/${r.memberId}/restricted` }),
      allow: ok(200),
    },
  },
  // Refuse: the caller themself, never restricted: nothing changes (200).
  "DELETE /api/v1/members/:id/restricted": {
    refuse: {
      req: async (c) => ({ path: `${MEMBERS}/${await c.self()}/restricted` }),
      allow: ok(200),
    },
    real: {
      needs: ["restrictedId"],
      req: (r) => ({ path: `${MEMBERS}/${r.restrictedId}/restricted` }),
      allow: ok(200),
    },
  },
  "POST /api/v1/settings/login/first-invite-seen": {
    real: { req: () => ({ path: "" }), allow: ok(204) },
  },
  // Refuse: a body that isn't a login change. A real change needs a fresh
  // login (401 reauth_required) and then proof of a domain; the matrix's
  // session has neither, so reaching reauth_required is past the owner rule.
  "PUT /api/v1/settings/login": {
    refuse: invalid(),
    real: {
      req: () => ({ path: "", body: { autoJoin: false, domains: [] } }),
      allow: code("reauth_required"),
    },
  },
  // Refuse: a body that isn't a limit. Real: the owner sets one.
  "PUT /api/v1/settings/login/seat-limit": {
    refuse: invalid(),
    real: {
      req: () => ({ path: "", body: { seatLimit: 50 } }),
      allow: ok(200),
    },
  },
  "PATCH /api/v1/settings": {
    refuse: invalid(),
    // An empty patch: settings.manage, then nothing to change.
    real: { req: () => ({ path: "", body: {} }), allow: ok(200) },
  },
  // #4308: an empty patch: the owner/admin rule, then nothing to write.
  "PATCH /api/v1/settings/early-access": {
    refuse: invalid(),
    real: { req: () => ({ path: "", body: {} }), allow: ok(200) },
  },
  // An empty patch: the owner rule, then nothing to write.
  "PUT /api/v1/onboarding": {
    refuse: invalid(),
    real: { req: () => ({ path: "", body: {} }), allow: ok(200) },
  },
  "POST /api/v1/onboarding/events": {
    // No analytics key in the matrix. A live probe never submits a valid step.
    refuse: { ...invalid(), allow: either(ok(204), badRequest) },
    real: {
      req: () => ({
        path: "",
        body: { event: "onboarding_example_saved", surface: "web" },
      }),
      allow: ok(204),
    },
  },
  "POST /api/v1/spaces": {
    refuse: invalid(),
    real: {
      req: () => ({
        path: "",
        body: { name: `probe ${newProbeId()}`, addMe: false },
      }),
      allow: ok(201),
    },
  },
  // Refuse: an empty patch on S (the manager rule, then nothing to write).
  "PATCH /api/v1/spaces/:id": {
    refuse: { req: async () => ({ path: "", body: {} }), allow: ok(200) },
    real: {
      needs: ["spaceId"],
      req: (r) => ({ path: `${SPACES}/${r.spaceId}`, body: { name: "probe" } }),
      allow: ok(200),
    },
  },
  // Real only: a refusal-mode DELETE would aim at a live space and rely on
  // it holding artifacts. Real: the empty copy goes (204); red-line deletes
  // its own throwaway space (ORG_FRESH there).
  "DELETE /api/v1/spaces/:id": {
    real: {
      needs: ["spaceId"],
      req: (r) => ({ path: `${SPACES}/${r.spaceId}` }),
      allow: ok(204),
    },
  },
  "POST /api/v1/spaces/:id/members/self": {
    refuse: invalid(),
    real: {
      needs: ["spaceId"],
      req: (r) => ({
        path: `${SPACES}/${r.spaceId}/members/self`,
        body: { role: "viewer" },
      }),
      allow: ok(201),
    },
  },
  // Refuse: spaceMemberId, in the space only by an Every space mapping
  // (editor), as viewer: 409 managed_by_org_mapping after the manager rule,
  // nothing written. Without one it refuses to send (never a write on a
  // live space); red-line runs it on its own throwaway space (ORG_FRESH).
  "PUT /api/v1/spaces/:id/members/:userId": {
    refuse: {
      req: async (c) => {
        if (!c.t.spaceMemberId)
          throw new Unexpected("this refusal needs spaceMemberId");
        return {
          path: `${SPACES}/${c.t.spaceId}/members/${c.t.spaceMemberId}`,
          body: { role: "viewer" },
        };
      },
      allow: code("managed_by_org_mapping"),
      needs: "spaceMemberId",
    },
    real: {
      needs: ["spaceId", "memberId"],
      req: (r) => ({
        path: `${SPACES}/${r.spaceId}/members/${r.memberId}`,
        body: { role: "viewer" },
      }),
      allow: ok(200),
    },
  },
  // Real only: past the manager rule, a member is removed or a non-member
  // is a plain 404 (an Every space member's 409 exists only with a directory).
  "DELETE /api/v1/spaces/:id/members/:userId": {
    real: {
      needs: ["spaceId", "spaceEditorId"],
      req: (r) => ({
        // The copy's members are S's: its editor.
        path: `${SPACES}/${r.spaceId}/members/${r.spaceEditorId}`,
      }),
      allow: ok(204),
    },
  },
  // No refusal after the manager rule: with sync on, an unknown group is a
  // plain 404, the same as a refusal, and there's no row to act on live.
  "PUT /api/v1/spaces/:id/mappings/:groupId": {
    real: {
      needs: ["spaceId", "groupId"],
      req: (r) => ({
        path: `${SPACES}/${r.spaceId}/mappings/${r.groupId}`,
        body: { role: "viewer" },
      }),
      allow: ok(200),
    },
  },
  // No refusal after the manager rule: a group S doesn't map is a plain 404.
  "DELETE /api/v1/spaces/:id/mappings/:groupId": {
    real: {
      needs: ["spaceId", "spaceGroupId"],
      req: (r) => ({
        path: `${SPACES}/${r.spaceId}/mappings/${r.spaceGroupId}`,
      }),
      allow: ok(204),
    },
  },
  "PUT /api/v1/directory/org-mappings/:groupId": {
    refuse: invalid(),
    real: {
      needs: ["groupId"],
      req: (r) => ({
        path: `${DIR}/org-mappings/${r.groupId}`,
        body: { role: "viewer" },
      }),
      allow: ok(200),
    },
  },
  // No refusal after the owner rule: as PUT above, a plain 404 with sync on.
  "DELETE /api/v1/directory/org-mappings/:groupId": {
    real: {
      needs: ["orgMappingGroupId"],
      req: (r) => ({ path: `${DIR}/org-mappings/${r.orgMappingGroupId}` }),
      allow: ok(204),
    },
  },
  // No refusal after the owner rule: an unknown group is a plain 404 with sync on.
  "PUT /api/v1/directory/restricted-groups/:groupId": {
    real: {
      needs: ["groupId"],
      req: (r) => ({ path: `${DIR}/restricted-groups/${r.groupId}` }),
      allow: ok(200),
    },
  },
  // In any mode, no row is a plain 404: real only.
  "DELETE /api/v1/directory/restricted-groups/:groupId": {
    real: {
      needs: ["restrictedGroupId"],
      req: (r) => ({ path: `${DIR}/restricted-groups/${r.restrictedGroupId}` }),
      allow: ok(204),
    },
  },
  // The matrix seeds an expired consent: 409 conflict (it expired), the
  // documented answer past the owner check. A live one would need a Google
  // grant to swap in.
  "POST /api/v1/directory/confirm": {
    real: { req: () => ({ path: "" }), allow: code("conflict") },
    instance: true,
  },
  // The matrix seeds a live consent: cancelled (204).
  "POST /api/v1/directory/cancel": {
    real: { req: () => ({ path: "" }), allow: ok(204) },
    instance: true,
  },
  "POST /api/v1/directory/sync": {
    real: { req: () => ({ path: "" }), allow: ok(202) },
    instance: true,
  },
  // No held sweep (one needs a Google read): 409 conflict, the documented
  // answer past the owner check, in both modes.
  "POST /api/v1/directory/held/:groupId/confirm": {
    refuse: {
      req: async () => ({ path: `${DIR}/held/probe-group/confirm` }),
      allow: either(code("conflict"), syncOff),
    },
    real: {
      req: () => ({ path: `${DIR}/held/probe-group/confirm` }),
      allow: code("conflict"),
    },
  },
  // Refuse: a body the schema refuses, so it never reaches the sync object
  // (409 directory_sync_off comes first without a directory). Real: no held
  // sweep (one needs a Google read), 409 conflict past the owner check.
  "POST /api/v1/directory/held/:groupId/snooze": {
    refuse: {
      req: async () => ({
        path: `${DIR}/held/probe-group/snooze`,
        body: { probe: 1 },
      }),
      allow: either(badRequest, syncOff),
    },
    real: {
      req: () => ({ path: `${DIR}/held/probe-group/snooze` }),
      allow: code("conflict"),
    },
  },
  // No snooze on the group: nothing to cancel, no audit row (200), in both
  // modes.
  "DELETE /api/v1/directory/held/:groupId/snooze": {
    refuse: {
      req: async () => ({ path: `${DIR}/held/probe-group/snooze` }),
      allow: ok(200),
    },
    real: {
      req: () => ({ path: `${DIR}/held/probe-group/snooze` }),
      allow: ok(200),
    },
  },
  "POST /api/v1/directory/disconnect": {
    real: { req: () => ({ path: "" }), allow: ok(200) },
    instance: true,
  },
  "DELETE /api/v1/directory": {
    real: { req: () => ({ path: "" }), allow: ok(204) },
    instance: true,
  },
  "POST /api/v1/admin/broker-check": {
    refuse: { req: async () => ({ path: "" }), allow: ok(200) },
    real: { req: () => ({ path: "" }), allow: ok(200) },
  },
  // #2619: GitHub repository management (owner/admin only).
  "POST /api/v1/integrations/github/app/manifest": {
    refuse: invalid(),
    real: {
      req: () => ({ path: "", body: {} }),
      allow: either(ok(200), code("github_unavailable")),
    },
  },
  "POST /api/v1/integrations/github/app/verify": {
    real: {
      req: () => ({ path: "" }),
      allow: either(ok(200), code("github_unavailable")),
    },
  },
  "DELETE /api/v1/integrations/github/app": {
    real: { req: () => ({ path: "" }), allow: ok(204) },
    instance: true,
  },
  "PUT /api/v1/integrations/github/repos": {
    refuse: invalid(),
    real: {
      req: () => ({
        path: "",
        body: { repo: "open-artifacts-ai/probe-repo", visibility: "private" },
      }),
      allow: ok(200),
    },
  },
  "PATCH /api/v1/integrations/github/repos/:owner/:name": {
    refuse: {
      req: async () => ({
        path: "/api/v1/integrations/github/repos/open-artifacts-ai/none",
        body: { probe: 1 },
      }),
      allow: badRequest,
    },
    real: {
      req: () => ({
        path: "/api/v1/integrations/github/repos/open-artifacts-ai/none",
        body: { probe: 1 },
      }),
      allow: code("bad_request"),
    },
  },
  "PUT /api/v1/integrations/github/repos/:owner/:name/access": {
    refuse: {
      req: async () => ({
        path: "/api/v1/integrations/github/repos/open-artifacts-ai/none/access",
        body: {},
      }),
      allow: code("bad_request"),
    },
    real: {
      req: () => ({
        path: "/api/v1/integrations/github/repos/open-artifacts-ai/none/access",
        body: {},
      }),
      allow: code("bad_request"),
    },
  },
  "DELETE /api/v1/integrations/github/repos/:owner/:name": {
    refuse: {
      req: async () => ({
        path: "/api/v1/integrations/github/repos/open-artifacts-ai/probe-repo",
      }),
      allow: ok(204),
    },
    real: {
      req: () => ({
        path: "/api/v1/integrations/github/repos/open-artifacts-ai/probe-repo",
      }),
      allow: ok(204),
    },
  },
  // No body to refuse. Only ever the caller's own marker, and idempotent.
  "POST /api/v1/notices/guest_shares/dismiss": {
    refuse: { req: async () => ({ path: "" }), allow: ok(204) },
    real: { req: () => ({ path: "" }), allow: ok(204) },
  },
  // The install's summary, dismissed for good: real only, so a probe of a
  // live install can never hide it from its owner.
  "POST /api/v1/notices/guest_summary/dismiss": {
    real: { req: () => ({ path: "" }), allow: ok(204) },
  },
  "POST /api/v1/design": {
    refuse: invalid(),
    real: {
      req: () => ({
        path: "",
        body: { title: "probe", requestId: crypto.randomUUID() },
      }),
      allow: ok(201),
    },
  },
  // #5643: 404 to everyone here, as onboarding.context_bootstrap is off (CONTEXT_BOOTSTRAP_OFF_ROUTES).
  "POST /api/v1/memory/proposals": {
    refuse: invalid(),
    real: {
      req: () => ({
        path: "",
        body: {
          proposals: [
            {
              title: "probe",
              summary: "probe",
              body: "probe",
              scope: "global",
              cadence: "onDemand",
            },
          ],
        },
      }),
      allow: either(ok(201), ok(200)),
    },
  },
  "PATCH /api/v1/memory/proposals/:id": {
    real: {
      req: () => ({
        path: `/api/v1/memory/proposals/${SOME_ID}`,
        body: {},
      }),
      allow: code("bad_request"),
    },
  },
  "POST /api/v1/memory/proposals/review": {
    real: { req: () => ({ path: "", body: {} }), allow: code("bad_request") },
  },
  "POST /api/v1/memory/proposals/distill": {
    real: { req: () => ({ path: "", body: {} }), allow: code("bad_request") },
  },
  // #5725: 404 to everyone here, as capture.email is off (CAPTURE_EMAIL_OFF_ROUTES).
  "PUT /api/v1/capture/email": {
    refuse: invalid(),
    real: {
      req: () => ({ path: "", body: { enabled: false } }),
      allow: ok(200),
    },
  },
  "POST /api/v1/capture/email/rotate": {
    real: { req: () => ({ path: "" }), allow: ok(200) },
  },
  // #5722: 404 to everyone here, as capture.url is off (CAPTURE_URL_OFF_ROUTES).
  "POST /api/v1/capture/url": {
    refuse: invalid(),
    real: {
      req: () => ({ path: "", body: { url: "http://127.0.0.1/" } }),
      allow: code("ssrf_blocked"),
    },
  },
  "POST /api/v1/capture/url/preview": {
    refuse: invalid(),
    real: {
      req: () => ({ path: "", body: { url: "http://127.0.0.1/" } }),
      allow: code("ssrf_blocked"),
    },
  },
  // #5723: 404 to everyone here, as capture.meetings is off (CAPTURE_MEETINGS_OFF_ROUTES).
  "POST /api/v1/capture/meeting": {
    refuse: invalid(),
    real: {
      req: () => ({
        path: "",
        body: { transcript: "09:14 Maya Chen: Launch on Tuesday." },
      }),
      allow: ok(201),
    },
  },
  // #6011: 404 to everyone here, as capture.chrome_extension is off (CAPTURE_CHROME_EXTENSION_OFF_ROUTES).
  "PUT /api/v1/capture/chrome-extension": {
    refuse: invalid(),
    real: {
      req: () => ({ path: "", body: { offerDismissed: true } }),
      allow: ok(200),
    },
  },
  "PATCH /api/v1/ai/github-reads": {
    real: { req: () => ({ path: "", body: {} }), allow: code("bad_request") },
  },
  // #5711: each is refused by its body (or a stale revision) after every access rule.
  "PUT /api/v1/ai/byok": {
    real: { req: () => ({ path: "", body: {} }), allow: code("bad_request") },
  },
  "DELETE /api/v1/ai/byok": {
    real: { req: () => ({ path: "", body: {} }), allow: code("bad_request") },
  },
  "POST /api/v1/ai/byok/challenge": {
    real: { req: () => ({ path: "", body: {} }), allow: code("bad_request") },
  },
  "POST /api/v1/ai/byok/test": {
    real: {
      req: () => ({ path: "", body: { apiKey: 1 } }),
      allow: code("bad_request"),
    },
  },
  "POST /api/v1/ai/connectors": connectorProbe(
    { name: "Probe", serverUrl: "http://example.org", authType: "none" },
    "invalid_connector_url",
  ),
  "POST /api/v1/ai/connectors/test": connectorProbe(
    { serverUrl: "http://example.org", authType: "none" },
    "invalid_connector_url",
  ),
  "POST /api/v1/ai/connectors/oauth/start": connectorProbe({
    connectorId: SOME_ID,
  }),
  "PATCH /api/v1/ai/connectors/:id": connectorProbe({ name: "Probe" }),
  "PUT /api/v1/ai/connectors/:id/assistants/:assistantKey": connectorProbe({
    enabled: false,
  }),
  "POST /api/v1/ai/connectors/:id/refresh": connectorProbe({}),
  "DELETE /api/v1/ai/connectors/:id": connectorProbe({}),
  "POST /api/v1/ai/connectors/handoffs/:token/complete": (() => {
    const probe = {
      req: async () => ({
        path: "/api/v1/ai/connectors/handoffs/probe_token_1234567890123456/complete",
        body: {},
      }),
      allow: noHandoff,
    };
    return { refuse: probe, real: probe };
  })(),
  "DELETE /api/v1/ai/connectors/handoffs/:token": (() => {
    const probe = {
      req: async () => ({
        path: "/api/v1/ai/connectors/handoffs/probe_token_1234567890123456",
      }),
      allow: noPendingHandoff,
    };
    return { refuse: probe, real: probe };
  })(),
  // #5309: local stdio MCP connector tool call (refused by empty body after all auth/flag/org checks).
  "POST /api/v1/ai/connectors/local/:id/call": {
    real: {
      req: () => ({ path: "", body: {} }),
      allow: code("validation_error"),
    },
  },
  // #5211: Hosted AI "Draft with AI" (artifact.create, flag-gated; unbound AI returns ai_unavailable).
  "POST /api/v1/ai/draft": {
    refuse: invalid(),
    real: {
      req: () => ({ path: "", body: { prompt: "probe" } }),
      allow: either(ok(201), code("ai_unavailable")),
    },
  },
  // #5425: the Library Assistant. A turn answers or says the model is
  // unbound; Create refuses a preview the server did not sign.
  "POST /api/v1/ai/library": {
    refuse: invalid(),
    real: {
      req: () => ({ path: "", body: { prompt: "probe" } }),
      allow: either(ok(200), code("ai_unavailable")),
    },
  },
  "POST /api/v1/ai/library/create": {
    refuse: invalid(),
    real: {
      req: () => ({
        path: "",
        body: {
          format: "doc",
          title: "probe",
          content: "probe",
          id: SOME_ID,
          token: "probe",
          audience: "private",
        },
      }),
      allow: code("bad_request"),
    },
  },
  "POST /api/v1/artifacts": {
    refuse: invalid(),
    real: {
      req: () => ({
        path: "",
        body: { title: "probe", format: "html", content: "<p>probe</p>" },
      }),
      allow: ok(201),
    },
  },
  "POST /api/v1/tokens": {
    refuse: invalid(),
    real: {
      req: () => ({ path: "", body: { label: "probe" } }),
      allow: ok(201),
    },
  },
  "PATCH /api/v1/tokens/:id": {
    refuse: invalid(),
    real: {
      needs: ["tokenId"],
      req: (r) => ({
        path: `/api/v1/tokens/${r.tokenId}`,
        body: { label: "probe" },
      }),
      allow: ok(200),
    },
  },
  // Only the caller's own live token answers past the rules: real only.
  "DELETE /api/v1/tokens/:id": {
    real: {
      needs: ["tokenId"],
      req: (r) => ({ path: `/api/v1/tokens/${r.tokenId}` }),
      allow: ok(204),
    },
  },
  // #2263 passkeys: the matrix's sessions are not fresh forced sign-ins, so
  // an allowed caller is answered reauth_required (register, remove) or
  // no_passkey (a challenge: the world's members hold none) before anything
  // is written.
  "POST /api/v1/passkeys/register/begin": {
    real: {
      req: () => ({ path: "" }),
      allow: code("reauth_required"),
    },
  },
  "POST /api/v1/passkeys/register/challenge": {
    real: {
      req: () => ({ path: "" }),
      allow: code("reauth_required"),
    },
  },
  "POST /api/v1/passkeys/register/finish": {
    real: {
      req: () => ({ path: "", body: { probe: 1 } }),
      allow: code("reauth_required"),
    },
  },
  "POST /api/v1/me/system-asks/:id/answer": {
    refuse: invalid(),
    real: {
      req: () => ({
        path: "/api/v1/me/system-asks/probe/answer",
        body: { optionId: "reject" },
      }),
      allow: noSystemAsk,
    },
  },
  "POST /api/v1/me/system-asks/:id/challenge": {
    refuse: invalid(),
    real: {
      req: () => ({
        path: "/api/v1/me/system-asks/probe/challenge",
        body: { optionId: "approve" },
      }),
      allow: noSystemAsk,
    },
  },
  // #2577: the receiver's held requests. A browser session of the receiver
  // only; an allowed caller has no such request, so a 404 with its own text before
  // anything is written (a capped caller's 404 from the cap guard says "Not found").
  "POST /api/v1/me/agent-asks/held/:id/allow": {
    real: {
      req: () => ({
        path: "/api/v1/me/agent-asks/held/probe/allow",
        body: {
          level: "once",
          items: [{ commentId: "c1", wordsHash: "0".repeat(64) }],
        },
      }),
      allow: noHeld,
    },
  },
  "POST /api/v1/me/agent-asks/held/:id/allow/challenge": {
    real: {
      req: () => ({
        path: "/api/v1/me/agent-asks/held/probe/allow/challenge",
        body: { until: Date.now() + 86_400_000 },
      }),
      allow: noHeld,
    },
  },
  "POST /api/v1/me/agent-asks/held/:id/not-now": {
    real: {
      req: () => ({ path: "/api/v1/me/agent-asks/held/probe/not-now" }),
      allow: noHeld,
    },
  },
  // #2577 S2: the switch and the "listens to" list. Browser session of the member only (the switch can be read by any signed-in person); an allowed caller owns no such entry.
  "PUT /api/v1/me/agent-requests": {
    real: {
      req: () => ({ path: "/api/v1/me/agent-requests", body: { on: true } }),
      allow: ok(200),
    },
  },
  // A matrix caller names nobody who is a teammate: the add is refused (400) before anything is written; a denied caller is refused before that.
  "POST /api/v1/me/agent-listens": {
    real: {
      req: () => ({
        path: "/api/v1/me/agent-listens",
        body: {
          memberId: "probe",
          scope: "all",
          until: 30,
          via: "settings",
        },
      }),
      allow: code("bad_request"),
    },
  },
  "PATCH /api/v1/me/agent-listens/:id": {
    real: {
      req: () => ({
        path: "/api/v1/me/agent-listens/probe",
        body: { until: Date.now() + 1000 },
      }),
      allow: noListen,
    },
  },
  "DELETE /api/v1/me/agent-listens/:id": {
    real: {
      req: () => ({ path: "/api/v1/me/agent-listens/probe" }),
      allow: noListen,
    },
  },
  "POST /api/v1/passkeys/:id/challenge": {
    real: {
      req: () => ({ path: "/api/v1/passkeys/probe/challenge" }),
      allow: code("no_passkey"),
    },
  },
  "DELETE /api/v1/passkeys/:id": {
    real: {
      req: () => ({ path: "/api/v1/passkeys/probe" }),
      allow: code("reauth_required"),
    },
  },
  "POST /api/v1/passkeys/:id/cancel-removal": {
    real: {
      req: () => ({ path: "/api/v1/passkeys/probe/cancel-removal" }),
      allow: code("conflict"),
    },
  },
  "PATCH /api/v1/passkeys/settings": {
    refuse: invalid(),
    real: {
      req: () => ({
        path: "",
        body: {
          actions: {
            merge: true,
            deploy: true,
            delete: true,
            share: true,
            public: true,
            command: true,
          },
          everyPick: false,
        },
      }),
      allow: ok(200),
    },
  },
  "POST /api/v1/passkeys/settings/challenge": {
    refuse: invalid(),
    real: {
      req: () => ({
        path: "",
        body: {
          actions: {
            merge: true,
            deploy: true,
            delete: true,
            share: true,
            public: true,
            command: true,
          },
          everyPick: false,
        },
      }),
      allow: code("no_passkey"),
    },
  },
  // Hosted only (ORG's hostedOnly): no refusal mode, since on a hosted
  // install an allowed caller's request reaches billing. In this world the
  // only refusals are the handler's 404 (every signed-in caller) and the
  // auth layer's 401 (no live session, before any route): any other answer
  // (a 403 included) shows as an allow and fails the expected deny.
  "POST /api/v1/billing/checkout": {
    real: {
      req: () => ({ path: "", body: { tier: "team" } }),
      allow: hostedOnlyAllow,
    },
  },
  "POST /api/v1/billing/portal": {
    real: { req: () => ({ path: "", body: {} }), allow: hostedOnlyAllow },
  },
  "POST /api/v1/billing/usage": {
    real: { req: () => ({ path: "", body: {} }), allow: hostedOnlyAllow },
  },
  "POST /api/v1/billing/ai-credits/allocations": {
    real: { req: () => ({ path: "", body: {} }), allow: code("bad_request") },
  },
  "POST /api/v1/billing/ai-credits/checkout": {
    real: {
      req: () => ({ path: "", body: { packUsd: 10 } }),
      allow: hostedOnlyAllow,
    },
  },
  "POST /api/v1/billing/ai-credits/sync": {
    real: {
      req: () => ({ path: "", body: {} }),
      allow: hostedOnlyAllow,
    },
  },
  "PATCH /api/v1/billing/ai-credits/auto-reload": {
    real: {
      req: () => ({ path: "", body: { enabled: false } }),
      allow: hostedOnlyAllow,
    },
  },
  // cloud#862 referral invites: hosted, owner only, behind
  // billing.referral_invites (on in the fixture). Same refusal shape as
  // billing: an allowed owner gets 503 (no platform gate in the matrix); the owner-only rule and the flag are proven in
  // test/referrals.862.test.ts.
  "POST /api/v1/referrals/invites": {
    real: { req: () => ({ path: "", body: {} }), allow: hostedOnlyAllow },
  },
  "POST /api/v1/referrals/revoke": {
    real: {
      req: () => ({ path: "", body: { code: "OA-PROBE" } }),
      allow: hostedOnlyAllow,
    },
  },
  // The grant lookup precedes the body: real only. Capped callers & demoted
  // guests can pause (`{ enabled: false }`) their own grants just like DELETE.
  "PATCH /api/v1/oauth-clients": {
    real: {
      needs: ["grantId"],
      req: (r) => ({
        path: "/api/v1/oauth-clients",
        body: { enabled: false, grants: [{ grantId: r.grantId }] },
      }),
      allow: ok(200),
    },
  },
  "PATCH /api/v1/oauth-clients/:grantId": {
    real: {
      needs: ["grantId"],
      req: (r) => ({
        path: `/api/v1/oauth-clients/${r.grantId}`,
        body: { enabled: false },
      }),
      allow: ok(200),
    },
  },
  "DELETE /api/v1/oauth-clients/:grantId": {
    real: {
      needs: ["grantId"],
      req: (r) => ({ path: `/api/v1/oauth-clients/${r.grantId}` }),
      allow: ok(204),
    },
  },
  // #1291: only the caller's own machine answers past the rules: real only.
  "DELETE /api/v1/bus/machines/:id": {
    real: {
      needs: ["busMachineId"],
      req: (r) => ({ path: `/api/v1/bus/machines/${r.busMachineId}` }),
      allow: ok(204),
    },
  },
  // #1499: folders. Refusal sends an invalid body (400 after the gate); the
  // real legs act on the caller's own My Artifacts folder (the matrix's
  // folderId and trashedFolderId), so the documented owner rights decide:
  // make, rename, trash and restore are the owner's (share-row.md, "Who can
  // do what with folders"). A caller who can make none holds a placeholder
  // id and is refused with the same 404.
  "POST /api/v1/folders": {
    refuse: invalid(),
    real: {
      req: () => ({ path: "", body: { name: uniqFolderName() } }),
      allow: ok(201),
    },
  },
  // #4591: the refusal sends an invalid body (400 after the gate); the real
  // leg links the matrix's own folder to a throwaway namespace.
  "PUT /api/v1/folder-project-links": {
    refuse: invalid(),
    real: {
      needs: ["folderId"],
      req: (r) => ({
        path: "",
        body: { namespace: "github.com/matrix/probe", folderId: r.folderId },
      }),
      allow: ok(200),
    },
  },
  "DELETE /api/v1/folder-project-links": {
    refuse: {
      req: async () => ({
        path: "/api/v1/folder-project-links?namespace=",
      }),
      allow: ok(400),
    },
    real: {
      needs: ["linkedProject"],
      req: (r) => ({
        path: `/api/v1/folder-project-links?namespace=${encodeURIComponent(r.linkedProject)}`,
      }),
      allow: ok(204),
    },
  },
  "POST /api/v1/folder-project-links/backfill": {
    refuse: invalid(),
    real: {
      needs: ["linkedProject"],
      req: (r) => ({
        path: "",
        body: { namespace: r.linkedProject },
      }),
      allow: ok(200),
    },
  },
  "POST /api/v1/folders/suggest": {
    refuse: invalid(),
    real: {
      req: () => ({ path: "", body: { title: "Roadmap" } }),
      allow: ok(200),
    },
  },
  "POST /api/v1/folders/merge/undo": {
    refuse: invalid(),
    real: {
      needs: ["mergeUndoToken"],
      req: (r) => ({ path: "", body: { undoToken: r.mergeUndoToken } }),
      allow: ok(200),
    },
  },
  "PATCH /api/v1/folders/:id": {
    refuse: invalid(),
    real: {
      needs: ["folderId"],
      req: (r) => ({
        path: `/api/v1/folders/${r.folderId}`,
        body: { name: uniqFolderName() },
      }),
      allow: ok(200),
    },
  },
  "POST /api/v1/folders/:id/trash": {
    real: {
      needs: ["folderId"],
      req: (r) => ({ path: `/api/v1/folders/${r.folderId}/trash` }),
      allow: ok(200),
    },
  },
  "POST /api/v1/folders/:id/restore": {
    real: {
      needs: ["trashedFolderId"],
      req: (r) => ({ path: `/api/v1/folders/${r.trashedFolderId}/restore` }),
      allow: ok(200),
    },
  },
  "POST /api/v1/folders/:id/move": {
    refuse: invalid(),
    real: {
      needs: ["folderId"],
      req: (r) => ({
        path: `/api/v1/folders/${r.folderId}/move`,
        body: { parentId: null },
      }),
      allow: ok(200),
    },
  },
  "POST /api/v1/folders/:id/merge": {
    refuse: invalid(),
    real: {
      needs: ["folderId", "mergeTargetFolderId"],
      req: (r) => ({
        path: `/api/v1/folders/${r.folderId}/merge`,
        body: { targetFolderId: r.mergeTargetFolderId },
      }),
      allow: ok(200),
    },
  },
  "PUT /api/v1/folders/:id/shares": {
    refuse: invalid(),
    real: {
      needs: ["folderId"],
      req: (r) => ({
        path: `/api/v1/folders/${r.folderId}/shares`,
        body: { email: "preview-check@example.com", role: "viewer" },
      }),
      allow: ok(200),
    },
  },
  "DELETE /api/v1/folders/:id/shares/:email": {
    real: {
      needs: ["sharedFolderId"],
      req: (r) => ({
        path: `/api/v1/folders/${r.sharedFolderId}/shares/probe-share%40example.com`,
      }),
      allow: ok(204),
    },
  },
  // #3929: dropping a pin the caller does not hold changes nothing (200,
  // idempotent), so refusal and real mode send the same request.
  "DELETE /api/v1/artifacts/:id/pin": {
    refuse: {
      req: async () => ({ path: `/api/v1/artifacts/${SOME_ID}/pin` }),
      allow: ok(200),
    },
    real: {
      req: () => ({ path: `/api/v1/artifacts/${SOME_ID}/pin` }),
      allow: ok(200),
    },
  },
  "PUT /api/v1/graph/rules/:scopeKind/:scopeId": {
    real: {
      needs: ["folderId"],
      req: (r) => ({
        path: `/api/v1/graph/rules/folder/${r.folderId}`,
        body: { enabled: false },
      }),
      allow: ok(200),
    },
  },
  // #4478: the owner's Always-on toggle on a memory row (interactive non-guest
  // browser session; owner-only memory checks covered by memory-always-on-toggle.4478.test.ts).
  "POST /api/v1/artifacts/:id/memory-always-on": {
    real: {
      req: () => ({
        path: `/api/v1/artifacts/${SOME_ID}/memory-always-on`,
        body: {},
      }),
      allow: code("bad_request"),
    },
  },
  "POST /api/v1/artifacts/:id/folder": {
    refuse: invalid(),
    real: {
      needs: ["ownArtifactId"],
      req: (r) => ({
        path: `/api/v1/artifacts/${r.ownArtifactId}/folder`,
        body: { folderId: null },
      }),
      allow: ok(200),
    },
  },
  // #2552: the owner names the version machines run. Refusal mode sends an
  // invalid body (400 after the owner check); real mode clears it (204).
  // #3313: a site write. Refusal sends an invalid body (400 after the org
  // check); the success leg needs a public html artifact to point at, which
  // the probe world does not carry, so this one is refuse-only.
  "PUT /api/v1/sites/:host": {
    refuse: invalid(),
    real: {
      needs: ["publicArtifactId"],
      req: (r) => ({
        path: "/api/v1/sites/docs.example.com",
        body: { artifactId: r.publicArtifactId, mode: "single" },
      }),
      allow: ok(200),
    },
  },
  // #3313: deleting is idempotent, so "refused" and "allowed" both answer
  // 204 and write nothing: the refusal deletes a host nobody bound, the real
  // leg the throwaway host.
  "DELETE /api/v1/sites/:host": {
    refuse: {
      req: async () => ({ path: "/api/v1/sites/probe-unbound.example.com" }),
      allow: ok(204),
    },
    real: {
      req: () => ({ path: "/api/v1/sites/docs.example.com" }),
      allow: ok(204),
    },
  },
  "PUT /api/v1/bus/run-version": {
    refuse: invalid(),
    real: {
      req: () => ({ path: "", body: { version: null } }),
      allow: ok(204),
    },
  },
  // #2552: the owner's pause switch. Refusal mode sends an invalid body (400
  // after the owner check); real mode sets it off (204), the default.
  "PUT /api/v1/bus/updates-paused": {
    refuse: invalid(),
    real: {
      req: () => ({ path: "", body: { paused: false } }),
      allow: ok(204),
    },
  },
  // #2552 "Install now": only the caller's own machine answers past the
  // rules: real only. 409 machine_offline is the answer while it is not connected.
  "POST /api/v1/bus/machines/:id/install-now": {
    real: {
      needs: ["busMachineId"],
      req: (r) => ({
        path: `/api/v1/bus/machines/${r.busMachineId}/install-now`,
      }),
      allow: either(ok(204), code("conflict")),
    },
  },
  // #1296: the caller's own role addresses. A vacant role (agentId null) is
  // 200 on a member's bus, or the named conflict while they have none.
  "POST /api/v1/bus/roles": {
    refuse: invalid(),
    real: {
      req: () => ({
        path: "",
        body: {
          roleId: "missing-role",
          holderId: "missing-holder",
          targetId: null,
        },
      }),
      allow: code("conflict"),
    },
  },
  "PUT /api/v1/bus/roles": {
    refuse: invalid(),
    real: {
      req: () => ({
        path: "",
        body: { namespace: "probe/ns", name: "probe-role", agentId: null },
      }),
      allow: either(ok(200), code("conflict")),
    },
  },
  "POST /api/v1/bus/roles/proposals/:id": {
    refuse: invalid(),
    real: {
      needs: ["busRoleProposalId"],
      req: (r) => ({
        path: `/api/v1/bus/roles/proposals/${r.busRoleProposalId}`,
        body: { decision: "reject" },
      }),
      allow: ok(200),
    },
  },
  // Idempotent: an unknown id answers 204 too.
  "DELETE /api/v1/bus/roles/:id": {
    real: {
      req: () => ({ path: "/api/v1/bus/roles/probe-role" }),
      allow: ok(204),
    },
  },
  // #3933: the roles the migration cleared from session names. Acknowledge
  // validates its body; dismiss is idempotent (an unknown id answers 204 too).
  "POST /api/v1/bus/roles/cleared/acknowledge": {
    refuse: invalid(),
    real: {
      req: () => ({ path: "", body: { acknowledged: false } }),
      allow: ok(204),
    },
  },
  // #3933: an allowed caller gets 400 for a bad id before any restore lookup
  // (a capped caller's 404 is the cap's, so a 404 could not tell them apart).
  "POST /api/v1/bus/roles/cleared/:id": {
    refuse: {
      req: async () => ({ path: "/api/v1/bus/roles/cleared/probe.invalid" }),
      allow: code("bad_request"),
    },
    real: {
      req: () => ({ path: "/api/v1/bus/roles/cleared/probe.invalid" }),
      allow: code("bad_request"),
    },
  },
  "DELETE /api/v1/bus/roles/cleared/:id": {
    real: {
      req: () => ({ path: "/api/v1/bus/roles/cleared/probe-role" }),
      allow: ok(204),
    },
  },
  // #1567: the caller's own links; the conflict while they have no bus.
  "PUT /api/v1/bus/links": {
    refuse: invalid(),
    real: {
      req: () => ({
        path: "",
        body: { a: "probe/a", b: "probe/b" },
      }),
      allow: either(ok(200), code("conflict")),
    },
  },
  "DELETE /api/v1/bus/links/:id": {
    real: {
      req: () => ({ path: "/api/v1/bus/links/probe-link" }),
      allow: ok(204),
    },
  },
  // #1346: role reach; the conflict while they have no bus (or no such role).
  "PUT /api/v1/bus/reach": {
    refuse: invalid(),
    real: {
      req: () => ({
        path: "",
        body: {
          role: { namespace: "probe/a", name: "probe-role" },
          namespace: "probe/b",
        },
      }),
      allow: either(ok(200), code("conflict")),
    },
  },
  "DELETE /api/v1/bus/reach/:id": {
    real: {
      req: () => ({ path: "/api/v1/bus/reach/probe-reach" }),
      allow: ok(204),
    },
  },
  // #5948: 404 here, as ai.library_thread is off (LIBRARY_THREAD_OFF_ROUTES).
  "DELETE /api/v1/assistant/thread": {
    real: { req: () => ({ path: "" }), allow: ok(200) },
  },
  "POST /api/v1/assistant/thread/messages": {
    real: {
      req: () => ({ path: "", body: { prompt: "probe" } }),
      allow: either(ok(202), code("ai_unavailable")),
    },
  },
  "POST /api/v1/assistant/thread/stop": {
    real: { req: () => ({ path: "", body: {} }), allow: ok(200) },
  },
  "POST /api/v1/assistant/thread/promote": {
    real: {
      req: () => ({
        path: "",
        body: { draftId: SOME_ID, audience: "private" },
      }),
      allow: ok(201),
    },
  },
  "DELETE /api/v1/assistant/thread/draft": {
    real: { req: () => ({ path: "" }), allow: ok(200) },
  },
  "POST /api/v1/assistant/thread/read": {
    real: { req: () => ({ path: "", body: { seq: 1 } }), allow: ok(200) },
  },
  // #6139: inline personal connector approvals in Library thread.
  "POST /api/v1/assistant/thread/approvals": {
    real: {
      req: () => ({
        path: "",
        body: {
          entryId: SOME_ID,
          approvalId: "apr-1",
          connectorId: "conn-1",
          decision: "deny",
        },
      }),
      allow: ok(200),
    },
  },
  // #6022: private pictures attached to Library @Assistant thread messages.
  "POST /api/v1/assistant/thread/pictures": {
    real: {
      req: () => ({
        path: "",
        body: { type: "image/png", bytes: 128 },
      }),
      allow: ok(201),
    },
  },
  "PUT /api/v1/assistant/thread/pictures/:pictureId": {
    real: {
      req: () => ({
        path: `/api/v1/assistant/thread/pictures/${SOME_ID}`,
      }),
      allow: ok(200),
    },
  },
  // #6108: 404 here, as ai.assistant_personalization is off (ASSISTANT_PERSONALIZATION_OFF_ROUTES).
  "PATCH /api/v1/assistant/identity": {
    real: {
      req: () => ({ path: "", body: { handle: "Jarvis" } }),
      allow: ok(200),
    },
  },
  // #6109: 404 here, as onboarding.wizard_v1 is off (ONBOARDING_WIZARD_OFF_ROUTES).
  "PATCH /api/v1/onboarding": {
    real: {
      req: () => ({ path: "", body: { currentStep: 2 } }),
      allow: ok(200),
    },
  },
  "POST /api/v1/onboarding/starter": {
    real: {
      req: () => ({ path: "", body: { templateId: "adr" } }),
      allow: ok(201),
    },
  },
  "PUT /api/v1/assistant/identity/avatar": {
    real: {
      req: () => ({ path: "", body: new Uint8Array(0) }),
      allow: ok(200),
    },
  },
  "DELETE /api/v1/assistant/identity/avatar": {
    real: {
      req: () => ({ path: "" }),
      allow: ok(200),
    },
  },
  // #6142: 404 here, as ai.frontier_models is off (FRONTIER_MODELS_OFF_ROUTES).
  "PATCH /api/v1/assistant/model": {
    real: {
      req: () => ({ path: "", body: { model: "gpt-6-luna" } }),
      allow: ok(200),
    },
  },
  // open-artifacts-cloud#1132: hosted-only, flag-gated customer support access.
  "POST /api/v1/me/support-access": {
    real: {
      req: () => ({ path: "", body: {} }),
      allow: ok(200),
    },
  },
  "DELETE /api/v1/me/support-access": {
    real: {
      req: () => ({ path: "" }),
      allow: ok(200),
    },
  },
};

/** A short random tag (space names). */
const newProbeId = () => Math.random().toString(36).slice(2, 10);

/**
 * Probes `route` (a ROUTE_POLICY key): reads by status (`ok`: the allowed
 * answers); writes with the session cookie and X-OA-Request, in ORG_WRITES'
 * real mode when the target carries throwaways, else its refuse mode.
 */
function orgProbe(
  route: string,
  okStatus: number[],
  w: OrgWrite | undefined,
): OrgSurface["probe"] {
  const [method = "GET", path = ""] = route.split(" ");
  return async (base, cred, t, io) => {
    const p =
      path === "/api/v1/me/handle"
        ? `${path}?handle=sample`
        : path === "/api/v1/inbox/facets"
          ? `${path}?kind=page`
          : fill(path.replace(":assistantKey", "hosted%3Aassistant"), t);
    if (method === "GET") {
      const r = await send(io, base, p, cred);
      // A missing binding is distinct from a denial at the policy gate.
      if (route === "GET /api/v1/me/system-asks/:id")
        return classify(route, r, noSystemAsk);
      // A 409 is allowed only as member_active (past the transfer guard).
      // A guest on a member-only read (members_only): seen, refused.
      if (r.status === 403 && r.code === "members_only") return "deny";
      // #4308: a member or guest on an Owner/Admin settings page: told, refused.
      if (r.status === 403 && r.code === "admins_only") return "deny";
      if (route === "GET /api/v1/ai/pdf/:id")
        return classify(
          route,
          r,
          (x) =>
            x.status === 404 &&
            x.code === "not_found" &&
            x.message === "PDF download unavailable.",
        );
      // #5431: a missing handoff is distinct from a policy-gate 404.
      if (route === "GET /api/v1/ai/connectors/handoffs/:token")
        return classify(route, r, noHandoff);
      // #5309: offline helper or disabled bus answers distinct from a policy-gate 404.
      if (route === "GET /api/v1/ai/connectors/local/:id/tools")
        return classify(
          route,
          r,
          (x) =>
            (x.status === 404 &&
              x.code === "not_found" &&
              x.message !== "Not found") ||
            x.code === "connector_unreachable",
        );
      return classify(route, r, (x) =>
        x.status === 409
          ? okStatus.includes(409) && x.code === "member_active"
          : status(...okStatus)(x),
      );
    }
    if (!w) throw new Unexpected(`${route}: no ORG_WRITES entry`);
    if (!cred.cookie && cred.token && !cred.bearerWrites)
      throw new Unexpected("this write probe needs a session cookie");
    if (!t.real && route === "DELETE /api/v1/members/:id")
      throw new Unexpected(`${route}: requires a throwaway member`);
    const c: Ctx = { t, self: () => selfId(io, base, cred) };
    let req: Req;
    let allow: (r: Answer) => boolean;
    if (t.real) {
      for (const k of w.real.needs ?? [])
        if (t.real[k] === undefined)
          throw new Unexpected(`${route}: the real probe needs ${k}`);
      req = await w.real.req(t.real as OrgReal, c);
      allow = w.real.allow;
    } else if (w.refuse) {
      req = await w.refuse.req(c);
      allow = w.refuse.allow;
    } else {
      // Real only: a refusal is still a verdict, an allow can't be shown.
      req = { path: p };
      allow = () => false;
    }
    const r = await send(io, base, req.path || p, cred, {
      method,
      ...(req.body === undefined ? {} : { body: req.body }),
    });
    // A create by a capped caller: the contract's 403, a refusal.
    if (r.status === 403 && r.code === "space_forbidden") return "deny";
    if (r.status === 403 && r.code === "members_only") return "deny";
    if (r.status === 403 && r.code === "admins_only") return "deny";
    if (!t.real && !w.refuse && !DENY.has(r.status))
      throw new Unexpected(`${route}: real only (no throwaways): ${r.status}`);
    return classify(route, r, allow);
  };
}

const U = { user: true } as const;
const org = (action: string) => ({ org: action });
const HOSTED_ONLY = { hostedOnly: true } as const;
/** The space service's rule (SPACE_SURFACES' "manager" and "admin"). */
const MANAGER = { user: true, space: "manager" } as const;
const ADMIN = { user: true, space: "admin" } as const;
const ORG: [string, OrgRule, number[]?, "data"?, { hostedOnly: true }?][] = [
  ["POST /api/v1/xshare/home/confirm", U, [], undefined, HOSTED_ONLY],
  ["GET /api/v1/xshare/inbox", U, [200], undefined, HOSTED_ONLY],
  ["GET /api/v1/xshare/network", U, [200], undefined, HOSTED_ONLY],
  ["DELETE /api/v1/xshare/network/:id", U, [], undefined, HOSTED_ONLY],
  ["PUT /api/v1/xshare/inbox/:id/network", U, [], undefined, HOSTED_ONLY],
  ["POST /api/v1/xshare/inbox/:id/accept", U, [], undefined, HOSTED_ONLY],
  ["POST /api/v1/xshare/inbox/:id/block", U, [], undefined, HOSTED_ONLY],
  ["POST /api/v1/xshare/inbox/:id/hide", U, [], undefined, HOSTED_ONLY],
  ["POST /api/v1/xshare/inbox/:id/open", U, [], undefined, HOSTED_ONLY],
  ["GET /api/v1/search/owners", U, [200]],
  ["GET /api/v1/me", U, [200]],
  ["GET /api/v1/me/handle", U, [200]],
  ["GET /api/v1/me/sign-in-methods", U, [200]],
  ["DELETE /api/v1/me/sign-in-methods/:provider", U],
  ["GET /api/v1/me/inbox", U, [200]],
  ["GET /api/v1/inbox/search", U, [200]],
  ["GET /api/v1/inbox/facets", U, [200]],
  ["GET /api/v1/me/inbox/filters", U, [200]],
  ["POST /api/v1/me/inbox/filters", U],
  ["PATCH /api/v1/me/inbox/filters/:id", U],
  ["DELETE /api/v1/me/inbox/filters/:id", U],
  ["POST /api/v1/me/inbox/bulk", U],
  ["GET /api/v1/me/decisions", U, [200, 404]],
  ["GET /api/v1/desktop/feed", U, [200]],
  ["POST /api/v1/desktop/connections", U],
  ["POST /api/v1/desktop/enroll-machine", U],
  ["POST /api/v1/desktop/handoff", org("onboarding.own"), [200]],
  ["POST /api/v1/me/inbox/read", U],
  ["POST /api/v1/me/inbox/:id/later", U],
  ["POST /api/v1/me/inbox/read-all", U, [200]],
  ["PATCH /api/v1/me", U],
  ["GET /api/v1/me/inbox/mutes", U, [200]],
  ["POST /api/v1/me/inbox/mutes", U],
  ["DELETE /api/v1/me/inbox/mutes", U],
  ["DELETE /api/v1/me/inbox/mutes/:kind/:id", U],
  ["GET /api/v1/me/notification-prefs", U, [200]],
  ["PUT /api/v1/me/notification-prefs", U],
  // Push reads succeed with a session secret. Older installs can report push_unavailable.
  ["GET /api/v1/me/push/key", U, [200, 404]],
  ["POST /api/v1/me/push/test", U, [200, 404]],
  ["GET /api/v1/me/push/subscriptions", U, [200, 404]],
  ["POST /api/v1/me/push/subscriptions", U],
  ["GET /api/v1/me/push/apns", U, [200]],
  ["POST /api/v1/me/push/apns", U],
  ["DELETE /api/v1/me/push/apns/:id", U],
  ["PATCH /api/v1/me/push/subscriptions/:id", U],
  ["DELETE /api/v1/me/push/subscriptions/:id", U],
  ["GET /api/v1/members", org("members.manage"), [200]],
  ["POST /api/v1/members", org("members.manage")],
  ["PATCH /api/v1/members/:id", org("members.manage")],
  ["DELETE /api/v1/members/:id", org("members.manage")],
  ["POST /api/v1/members/:id/restore", org("members.manage")],
  ["POST /api/v1/members/:id/erase", org("members.manage")],
  // 409 member_active is past the guard: redline's target is an active member.
  ["GET /api/v1/members/:id/transfer", org("transfer.departed"), [200, 409]],
  ["POST /api/v1/members/:id/transfer", org("transfer.departed")],
  ["DELETE /api/v1/members/:id/identities/:provider", org("members.manage")],
  ["PUT /api/v1/members/:id/restricted", org("restricted.member")],
  ["DELETE /api/v1/members/:id/restricted", org("restricted.member")],
  ["GET /api/v1/settings", org("settings.read"), [200]],
  // #2520: no ?email= is a 400 past the guard.
  ["GET /api/v1/members/reach", org("members.manage"), [400]],
  ["GET /api/v1/settings/login", org("members.manage"), [200]],
  ["POST /api/v1/settings/login/first-invite-seen", org("members.manage")],
  ["PUT /api/v1/settings/login", org("login.manage")],
  ["PUT /api/v1/settings/login/seat-limit", org("login.manage")],
  ["PATCH /api/v1/settings", org("settings.manage")],
  // #4308: Settings -> Early Access (members and guests: 403 admins_only).
  ["GET /api/v1/settings/early-access", org("settings.manage"), [200]],
  ["PATCH /api/v1/settings/early-access", org("settings.manage")],
  ["GET /api/v1/onboarding", org("onboarding.own"), [200]],
  ["PUT /api/v1/onboarding", org("onboarding.own")],
  ["POST /api/v1/onboarding/events", org("onboarding.own")],
  ["GET /api/v1/me/teammates", org("teammates.read"), [200]],
  ["POST /api/v1/me/onboarding/listens-asked", org("onboarding.own"), [200]],
  // #1499: the gate admits any signed-in caller; the folder services decide
  // with the folder level. A read of a folder nobody holds is 404 for every
  // caller past the gate, so 404 is the allowed answer there (a caller with
  // no session is refused 401).
  // #4591: owner-scoped project links (flag on in the fixture).
  ["GET /api/v1/folder-project-links", U, [200]],
  ["PUT /api/v1/folder-project-links", U],
  ["POST /api/v1/folder-project-links/backfill", U],
  ["DELETE /api/v1/folder-project-links", U],
  ["GET /api/v1/folders", U, [200]],
  ["POST /api/v1/folders", U],
  ["POST /api/v1/folders/suggest", U],
  ["POST /api/v1/folders/merge/undo", U],
  ["GET /api/v1/folders/:id", U, [404]],
  ["PATCH /api/v1/folders/:id", U],
  ["GET /api/v1/folders/:id/children", U, [404]],
  ["POST /api/v1/folders/:id/trash", U],
  ["POST /api/v1/folders/:id/restore", U],
  ["POST /api/v1/folders/:id/move", U],
  ["POST /api/v1/folders/:id/merge", U],
  ["GET /api/v1/folders/:id/shares", U, [404]],
  ["PUT /api/v1/folders/:id/shares", U],
  ["DELETE /api/v1/folders/:id/shares/:email", U],
  ["POST /api/v1/artifacts/:id/folder", U],
  ["POST /api/v1/artifacts/:id/memory-always-on", U],
  // #3929: unpin drops the caller's own pin row only (no page access needed).
  ["DELETE /api/v1/artifacts/:id/pin", U],
  // #5718 Knowledge Graph Slice 1 user-scoped directory/timeline/rules routes.
  ["GET /api/v1/entities", U, [200]],
  ["GET /api/v1/entities/:id/timeline", U, [404]],
  ["GET /api/v1/graph/rules/:scopeKind/:scopeId", U, [404]],
  ["PUT /api/v1/graph/rules/:scopeKind/:scopeId", U],
  ["GET /api/v1/spaces", U, [200]],
  ["POST /api/v1/spaces", org("space.create")],
  ["GET /api/v1/spaces/:id", { user: true, space: "member" }, [200]],
  // #839: the gate admits any signed-in caller; the space service decides.
  ["PATCH /api/v1/spaces/:id", MANAGER],
  ["DELETE /api/v1/spaces/:id", ADMIN],
  ["GET /api/v1/spaces/:id/members", { user: true, space: "member" }, [200]],
  ["POST /api/v1/spaces/:id/members/self", org("space.adminSelfAdd")],
  [
    "GET /api/v1/spaces/:id/candidates",
    { user: true, space: "manager" },
    [200],
  ],
  ["PUT /api/v1/spaces/:id/members/:userId", MANAGER],
  ["DELETE /api/v1/spaces/:id/members/:userId", MANAGER],
  ["GET /api/v1/spaces/:id/mappings", { user: true, space: "manager" }, [200]],
  ["PUT /api/v1/spaces/:id/mappings/:groupId", MANAGER],
  ["DELETE /api/v1/spaces/:id/mappings/:groupId", MANAGER],
  ["GET /api/v1/directory/org-mappings", org("org.mappings"), [200]],
  ["PUT /api/v1/directory/org-mappings/:groupId", org("org.mappings")],
  ["DELETE /api/v1/directory/org-mappings/:groupId", org("org.mappings")],
  ["GET /api/v1/directory/restricted-groups", org("restricted.groups"), [200]],
  [
    "PUT /api/v1/directory/restricted-groups/:groupId",
    org("restricted.groups"),
  ],
  [
    "DELETE /api/v1/directory/restricted-groups/:groupId",
    org("restricted.groups"),
  ],
  ["GET /api/v1/directory", org("members.manage"), [200]],
  // Starts a consent (a state cookie) and redirects.
  ["GET /api/v1/directory/connect", org("directory.manage"), [302], "data"],
  // A refusal redirects with ?error= and writes an audit row.
  ["GET /api/v1/directory/callback", U, [302], "data"],
  ["POST /api/v1/directory/confirm", org("directory.manage")],
  ["POST /api/v1/directory/cancel", org("directory.manage")],
  ["GET /api/v1/directory/groups", org("org.mappings"), [400]],
  ["POST /api/v1/directory/sync", org("directory.manage")],
  ["POST /api/v1/directory/held/:groupId/confirm", org("directory.manage")],
  ["POST /api/v1/directory/held/:groupId/snooze", org("directory.manage")],
  ["DELETE /api/v1/directory/held/:groupId/snooze", org("directory.manage")],
  ["POST /api/v1/directory/disconnect", org("directory.disconnect")],
  ["DELETE /api/v1/directory", org("directory.disconnect")],
  ["POST /api/v1/admin/broker-check", org("broker.check")],
  ["GET /api/v1/integrations/github/app", org("github.manage"), [200]],
  ["POST /api/v1/integrations/github/app/manifest", org("github.manage")],
  ["GET /api/v1/integrations/github/app/callback", U, [302], "data"],
  ["POST /api/v1/integrations/github/app/verify", org("github.manage")],
  ["DELETE /api/v1/integrations/github/app", org("github.manage")],
  ["GET /api/v1/integrations/github/repos", org("github.manage"), [200]],
  ["PUT /api/v1/integrations/github/repos", org("github.manage")],
  [
    "GET /api/v1/integrations/github/repos/:owner/:name",
    org("github.manage"),
    [400],
  ],
  [
    "PATCH /api/v1/integrations/github/repos/:owner/:name",
    org("github.manage"),
  ],
  [
    "PUT /api/v1/integrations/github/repos/:owner/:name/access",
    org("github.manage"),
  ],
  [
    "DELETE /api/v1/integrations/github/repos/:owner/:name",
    org("github.manage"),
  ],
  [
    "GET /api/v1/integrations/github/repos/:owner/:name/pulls/:number",
    org("github.read"),
    [400],
  ],
  [
    "GET /api/v1/integrations/github/repos/:owner/:name/checks",
    org("github.read"),
    [400],
  ],
  [
    "GET /api/v1/integrations/github/repos/:owner/:name/releases",
    org("github.read"),
    [400],
  ],
  [
    "GET /api/v1/integrations/github/repos/:owner/:name/contents",
    org("github.read"),
    [400],
  ],
  [
    "GET /api/v1/integrations/github/repos/:owner/:name/diff",
    org("github.read"),
    [400],
  ],
  ["GET /api/v1/integrations/github/events", org("github.read"), [200]],
  ["POST /api/v1/notices/guest_shares/dismiss", org("notices.own")],
  ["POST /api/v1/notices/guest_summary/dismiss", org("notices.manage")],
  ["POST /api/v1/design", org("artifact.create")],
  ["GET /api/v1/memory/proposals", org("mcp.connect"), [200]],
  ["POST /api/v1/memory/proposals", org("mcp.connect")],
  ["PATCH /api/v1/memory/proposals/:id", org("mcp.connect")],
  ["POST /api/v1/memory/proposals/review", org("mcp.connect")],
  ["POST /api/v1/memory/proposals/distill", org("mcp.connect")],
  [
    "GET /api/v1/memory/proposals/distill/:receiptId",
    org("mcp.connect"),
    [200],
  ],
  ["GET /api/v1/capture/email", U, [200]],
  ["PUT /api/v1/capture/email", U],
  ["POST /api/v1/capture/email/rotate", U],
  ["POST /api/v1/capture/url", U],
  ["POST /api/v1/capture/url/preview", U],
  ["POST /api/v1/capture/meeting", U],
  ["GET /api/v1/capture/chrome-extension", U, [200]],
  ["PUT /api/v1/capture/chrome-extension", U],
  ["GET /api/v1/ai/github-reads", org("github.read"), [200]],
  ["PATCH /api/v1/ai/github-reads", org("github.read"), []],
  ["GET /api/v1/ai/byok", org("byok.remove"), [200]],
  ["PUT /api/v1/ai/byok", org("settings.manage")],
  ["DELETE /api/v1/ai/byok", org("byok.remove")],
  ["POST /api/v1/ai/byok/challenge", org("byok.remove")],
  ["POST /api/v1/ai/byok/test", org("settings.manage")],
  ["GET /api/v1/ai/pdf/:id", org("mcp.connect")],
  ["GET /api/v1/ai/connectors", org("mcp.connect"), [200]],
  ["POST /api/v1/ai/connectors", org("mcp.connect")],
  ["POST /api/v1/ai/connectors/test", org("mcp.connect")],
  ["POST /api/v1/ai/connectors/oauth/start", org("mcp.connect")],
  ["GET /api/v1/ai/connectors/oauth/callback", org("mcp.connect"), [302]],
  ["PATCH /api/v1/ai/connectors/:id", org("mcp.connect")],
  [
    "PUT /api/v1/ai/connectors/:id/assistants/:assistantKey",
    org("mcp.connect"),
  ],
  ["POST /api/v1/ai/connectors/:id/refresh", org("mcp.connect")],
  ["DELETE /api/v1/ai/connectors/:id", org("mcp.connect")],
  ["GET /api/v1/ai/connectors/handoffs/:token", org("mcp.connect")],
  ["POST /api/v1/ai/connectors/handoffs/:token/complete", org("mcp.connect")],
  ["DELETE /api/v1/ai/connectors/handoffs/:token", org("mcp.connect")],
  ["GET /api/v1/ai/connectors/local", org("mcp.connect"), [200]],
  ["GET /api/v1/ai/connectors/local/:id/tools", org("mcp.connect")],
  ["POST /api/v1/ai/connectors/local/:id/call", org("mcp.connect")],
  ["POST /api/v1/ai/draft", org("artifact.create")],
  ["GET /api/v1/ai/library", org("mcp.connect"), [200]],
  ["POST /api/v1/ai/library", org("mcp.connect")],
  ["GET /api/v1/ai/library/audience", org("mcp.connect"), [200]],
  ["POST /api/v1/ai/library/create", org("artifact.create")],
  // #5948: flag-gated; a browser session only.
  ["GET /api/v1/assistant/thread", org("mcp.connect"), [200]],
  ["DELETE /api/v1/assistant/thread", org("mcp.connect")],
  ["POST /api/v1/assistant/thread/messages", org("mcp.connect")],
  ["POST /api/v1/assistant/thread/stop", org("mcp.connect")],
  ["POST /api/v1/assistant/thread/promote", org("artifact.create")],
  ["DELETE /api/v1/assistant/thread/draft", org("mcp.connect")],
  ["POST /api/v1/assistant/thread/read", org("mcp.connect")],
  // #6139: inline personal connector approvals in Library thread; flag-gated, browser session only.
  ["POST /api/v1/assistant/thread/approvals", org("mcp.connect")],
  // #6022: private pictures for Library @Assistant; flag-gated, browser session only.
  ["POST /api/v1/assistant/thread/pictures", org("mcp.connect")],
  ["PUT /api/v1/assistant/thread/pictures/:pictureId", org("mcp.connect")],
  [
    "GET /api/v1/assistant/thread/pictures/:pictureId",
    org("mcp.connect"),
    [200],
  ],
  // #6108: per-member Assistant personalization; flag-gated, browser session only.
  ["GET /api/v1/assistant/identity", org("mcp.connect"), [200]],
  ["PATCH /api/v1/assistant/identity", org("mcp.connect")],
  ["GET /api/v1/assistant/identity/handle", org("mcp.connect"), [200]],
  ["PUT /api/v1/assistant/identity/avatar", org("mcp.connect")],
  ["DELETE /api/v1/assistant/identity/avatar", org("mcp.connect")],
  ["GET /api/v1/assistant/avatars/:userId", org("mcp.connect"), [200]],
  // #6142: per-member default hosted Assistant model preference; flag-gated, browser session only.
  ["GET /api/v1/assistant/model", org("mcp.connect"), [200]],
  ["PATCH /api/v1/assistant/model", org("mcp.connect")],
  // #6109: 5-screen onboarding wizard; flag-gated (404 when onboarding.wizard_v1 is off).
  ["GET /api/v1/onboarding/wizard", org("onboarding.own"), [200]],
  ["PATCH /api/v1/onboarding", org("onboarding.own")],
  ["POST /api/v1/onboarding/starter", org("onboarding.own")],
  ["POST /api/v1/artifacts", org("artifact.create")],
  // #2263: passkeys. A browser session only; the handlers answer 403 to a
  // token, which the matrix reads as a deny for every non-cookie caller.
  ["GET /api/v1/passkeys", U, [200]],
  ["POST /api/v1/passkeys/register/begin", U],
  ["POST /api/v1/passkeys/register/challenge", U],
  ["POST /api/v1/passkeys/register/finish", U],
  ["POST /api/v1/passkeys/:id/challenge", U],
  // #2577: held requests to the caller's agents. A browser session only.
  ["GET /api/v1/me/system-asks/:id", org("mcp.connect")],
  ["POST /api/v1/me/system-asks/:id/answer", org("mcp.connect")],
  ["POST /api/v1/me/system-asks/:id/challenge", org("mcp.connect")],
  ["GET /api/v1/me/agent-asks/held", U, [200]],
  ["POST /api/v1/me/agent-asks/held/:id/allow", U],
  ["POST /api/v1/me/agent-asks/held/:id/allow/challenge", U],
  ["POST /api/v1/me/agent-asks/held/:id/not-now", U],
  ["GET /api/v1/me/agent-requests", U, [200]],
  ["PUT /api/v1/me/agent-requests", U],
  ["GET /api/v1/me/agent-listens", U, [200]],
  ["POST /api/v1/me/agent-listens", U],
  ["GET /api/v1/me/agent-asks/history", U, [200]],
  ["PATCH /api/v1/me/agent-listens/:id", U],
  ["DELETE /api/v1/me/agent-listens/:id", U],
  ["DELETE /api/v1/passkeys/:id", U],
  ["POST /api/v1/passkeys/:id/cancel-removal", U],
  ["GET /api/v1/passkeys/settings", U, [200]],
  ["PATCH /api/v1/passkeys/settings", U],
  ["POST /api/v1/passkeys/settings/challenge", U],
  ["GET /api/v1/tokens", U, [200]],
  // #3998: flag-gated (404 while artifacts.streams is off), browser session only.
  ["GET /api/v1/streams", U, [200, 404]],
  ["POST /api/v1/tokens", org("tokens.create")],
  ["PATCH /api/v1/tokens/:id", U],
  ["DELETE /api/v1/tokens/:id", U],
  ["GET /api/v1/usage", org("usage.read"), [200]],
  // Self-serve billing: hosted only. Off hosted (this world) the handler
  // answers 404 to every caller; the hosted authz (owner and admin allowed;
  // member, guest and anonymous refused, under every plan state) is proven
  // in test/authz/plan.matrix.test.ts ("billing and admin reads").
  [
    "POST /api/v1/billing/checkout",
    org("billing.manage"),
    [],
    undefined,
    HOSTED_ONLY,
  ],
  [
    "POST /api/v1/billing/portal",
    org("billing.manage"),
    [],
    undefined,
    HOSTED_ONLY,
  ],
  [
    "POST /api/v1/billing/usage",
    org("billing.manage"),
    [],
    undefined,
    HOSTED_ONLY,
  ],
  [
    "GET /api/v1/me/ai-credits",
    org("mcp.connect"),
    [200],
    undefined,
    HOSTED_ONLY,
  ],
  [
    "GET /api/v1/billing/ai-credits/allocations",
    org("billing.allocate"),
    [200],
    undefined,
    HOSTED_ONLY,
  ],
  [
    "POST /api/v1/billing/ai-credits/allocations",
    org("billing.allocate"),
    [],
    undefined,
    HOSTED_ONLY,
  ],
  [
    "GET /api/v1/billing/ai-credits",
    org("billing.manage"),
    [200],
    undefined,
    HOSTED_ONLY,
  ],
  [
    "POST /api/v1/billing/ai-credits/checkout",
    org("billing.manage"),
    [],
    undefined,
    HOSTED_ONLY,
  ],
  [
    "POST /api/v1/billing/ai-credits/sync",
    org("billing.manage"),
    [],
    undefined,
    HOSTED_ONLY,
  ],
  [
    "PATCH /api/v1/billing/ai-credits/auto-reload",
    org("billing.manage"),
    [],
    undefined,
    HOSTED_ONLY,
  ],
  // cloud#862: the allowed owner reads 503 referrals_unavailable (the matrix
  // has no platform gate); everyone else 404.
  [
    "GET /api/v1/referrals",
    org("referrals.manage"),
    [503],
    undefined,
    HOSTED_ONLY,
  ],
  [
    "POST /api/v1/referrals/invites",
    org("referrals.manage"),
    [],
    undefined,
    HOSTED_ONLY,
  ],
  [
    "POST /api/v1/referrals/revoke",
    org("referrals.manage"),
    [],
    undefined,
    HOSTED_ONLY,
  ],
  ["GET /api/v1/audit", org("audit.read"), [200]],
  ["GET /api/v1/audit/export", org("audit.read"), [200]],
  ["GET /api/v1/oauth-clients", U, [200]],
  ["PATCH /api/v1/oauth-clients", U],
  ["PATCH /api/v1/oauth-clients/:grantId", U],
  ["DELETE /api/v1/oauth-clients/:grantId", U],
  // #1291: the caller's own bus machines (revoke is open to a capped caller,
  // CAPPED_ALLOWED); agents need mcp.connect.
  ["GET /api/v1/bus/machines", U, [200]],
  ["DELETE /api/v1/bus/machines/:id", U],
  ["GET /api/v1/bus/ping", U, [200]],
  ["GET /api/v1/bus/agents", org("mcp.connect"), [200]],
  ["GET /api/v1/bus/agent-profile", org("mcp.connect"), [400]],
  // #1296: role addresses; writes also need a cookie session (the handler).
  ["GET /api/v1/bus/roles", org("mcp.connect"), [200]],
  ["POST /api/v1/bus/roles", org("mcp.connect")],
  ["PUT /api/v1/bus/roles", org("mcp.connect")],
  ["DELETE /api/v1/bus/roles/:id", org("mcp.connect")],
  ["POST /api/v1/bus/roles/proposals/:id", org("mcp.connect")],
  // #3933: the roles the migration cleared from session names; writes also
  // need a cookie session (the handler's roleWriter gate).
  ["GET /api/v1/bus/roles/cleared", org("mcp.connect"), [200]],
  ["POST /api/v1/bus/roles/cleared/acknowledge", org("mcp.connect")],
  ["POST /api/v1/bus/roles/cleared/:id", org("mcp.connect")],
  ["DELETE /api/v1/bus/roles/cleared/:id", org("mcp.connect")],
  // #3313: custom-domain sites. Owner or admin; writes also need a cookie
  // session (the handler), so a PAT gets 404 while the org rule allows.
  ["GET /api/v1/sites", org("sites.manage"), [200]],
  ["PUT /api/v1/sites/:host", org("sites.manage")],
  ["DELETE /api/v1/sites/:host", org("sites.manage")],
  // #1567: project links; writes also need a cookie session (the handler).
  ["GET /api/v1/bus/links", org("mcp.connect"), [200]],
  ["PUT /api/v1/bus/run-version", org("bus.run_version")],
  ["PUT /api/v1/bus/updates-paused", org("bus.updates_paused")],
  ["POST /api/v1/bus/machines/:id/install-now", org("mcp.connect")],
  ["PUT /api/v1/bus/links", org("mcp.connect")],
  ["DELETE /api/v1/bus/links/:id", org("mcp.connect")],
  // #1346: role reach; writes also need a cookie session (the handler).
  ["GET /api/v1/bus/reach", org("mcp.connect"), [200]],
  ["PUT /api/v1/bus/reach", org("mcp.connect")],
  ["DELETE /api/v1/bus/reach/:id", org("mcp.connect")],
  // open-artifacts-cloud#1132: hosted-only, flag-gated customer support access
  // (interactive cookie session only; support-access-telemetry.1132.test.ts).
  ["GET /api/v1/me/support-access", U, [200], undefined, HOSTED_ONLY],
  ["POST /api/v1/me/support-access", U, [], undefined, HOSTED_ONLY],
  ["DELETE /api/v1/me/support-access", U, [], undefined, HOSTED_ONLY],
];

/** Every instance route (an org or user policy) not reached through an artifact. */
export const ORG_SURFACES: readonly OrgSurface[] = ORG.map(
  ([route, rule, okStatus = [], mutates, flags]) => {
    const w = ORG_WRITES[route];
    return {
      route,
      rule,
      ...(mutates ? { mutates } : {}),
      ...(flags?.hostedOnly ? { hostedOnly: true as const } : {}),
      ...(w && !w.refuse
        ? { realOnly: true as const }
        : w?.refuse?.noDirectory
          ? { realOnly: "no-directory" as const }
          : {}),
      ...(w?.instance ? { instance: true as const } : {}),
      ...(w?.real.needs ? { needs: w.real.needs } : {}),
      ...(w?.refuse?.needs ? { refuseNeeds: w.refuse.needs } : {}),
      probe: orgProbe(route, okStatus, w),
    };
  },
);

/**
 * Routes no caller is scoped on (public or URL-signed policies): listed so
 * a new route must be classified here, in SURFACES or in ORG_SURFACES.
 */
export const PUBLIC_ROUTES: readonly string[] = [
  "GET /healthz",
  "GET /robots.txt",
  "GET /.well-known/apple-app-site-association",
  "GET /skill.md",
  "GET /skill/:part",
  "GET /upgrade.md",
  "GET /llms.txt",
  "ALL /healthz",
  "ALL /robots.txt",
  "ALL /.well-known/apple-app-site-association",
  "ALL /skill.md",
  "ALL /skill/:part",
  "ALL /upgrade.md",
  "ALL /llms.txt",
  "GET /auth/providers",
  "GET /auth/login",
  "GET /auth/callback",
  "GET /auth/login/google",
  "GET /auth/callback/google",
  "GET /auth/login/microsoft",
  "GET /auth/callback/microsoft",
  "GET /auth/login/github",
  "GET /auth/callback/github",
  "GET /auth/login/apple",
  "GET /auth/callback/apple",
  "POST /auth/callback/apple",
  // #4270: Desktop OAuth/PKCE consent and single-use code exchange (gated by Quonfig desktop.app;
  // handlers enforce session, CSRF, PKCE S256, and tokens.create/canConnect; desktop-auth.4270.test.ts covers each).
  "GET /auth/desktop/authorize",
  "POST /auth/desktop/authorize",
  "POST /auth/desktop/token",
  "POST /auth/code/request",
  "POST /auth/code/verify",
  "GET /auth/code/link",
  "GET /auth/invite",
  "GET /auth/refused",
  "GET /auth/unsubscribe/comments",
  "POST /auth/unsubscribe/comments",
  "GET /auth/unsubscribe/setup-reminder",
  "POST /auth/unsubscribe/setup-reminder",
  "GET /auth/unsubscribe/shares",
  "POST /auth/unsubscribe/shares",
  "POST /auth/logout",
  "GET /auth/dev-login",
  // #5661 Deliverable 3: dedicated store-reviewer sandbox sign-in; 404 unless configured.
  "GET /auth/reviewer",
  "POST /auth/reviewer",
  // #4005: Ed25519 public signing keys (JWKS), gated behind artifacts.esigning.
  "GET /.well-known/oa-signing.json",
  "ALL /__test/*",
  "POST /__oa/oauth-store/copy",
  // open-artifacts-cloud#1132: internal platform observability, support-access
  // redeem handoff, and support-access exit (hosted-only, flag-gated; covered
  // by support-access-telemetry.1132.test.ts).
  "GET /__oa/admin/telemetry",
  "POST /__oa/admin/support-access/redeem",
  "GET /auth/support-access/redeem",
  "POST /api/v1/support-access/exit",
  "PUT /api/v1/uploads/:uploadId",
  "GET /api/v1/artifacts/:id/pdf/download",
  "PUT /api/v1/artifacts/:id/pictures/:pictureId",
  "GET /oauth/authorize",
  "POST /oauth/authorize",
  // #2619: signed HMAC webhook (no session, verified before parsing).
  "POST /webhooks/github",
  // #1291: the bus device flow and approval page (the handlers check the
  // session, canConnect and the form token) and the machine-token socket.
  "POST /bus/device",
  "POST /bus/device/token",
  "GET /bus/approve",
  "POST /bus/approve",
  "GET /bus/connect",
  // #1300: the member's /bus page (cookie session and form token, checked
  // by the handler; bus.page.test.ts covers each).
  "GET /bus",
  "GET /bus/machines/:id/revoke",
  "POST /bus/machines/:id/revoke",
  // #1372: the role proposal confirm page (an interactive cookie session of
  // the hub's member and a form token, checked by the handler;
  // bus/roles.proposals.test.ts covers each).
  "GET /bus/roles/confirm",
  "GET /bus/roles/confirm/:token",
  "POST /bus/roles/confirm/view",
  "POST /bus/roles/confirm",
  // #1567: `oa-bus link`'s proposal (a machine token, checked by the
  // handler) and its confirm page (the role confirm's rules); covered by
  // bus/links.proposals.test.ts.
  "POST /api/v1/bus/links/proposals",
  "GET /bus/links/confirm",
  "GET /bus/links/confirm/:token",
  "POST /bus/links/confirm/view",
  "POST /bus/links/confirm",
  // #3998 Slice 3b: stream key requests (a machine token, checked by the
  // handler) and their approval page (session of the machine's user, form
  // token); covered by bus/stream-key-requests.3998.test.ts.
  "POST /api/v1/bus/stream-keys/requests",
  "POST /api/v1/bus/stream-keys/requests/poll",
  "GET /bus/stream-keys/approve/:id",
  "POST /bus/stream-keys/approve/:id",
  // #1346: an agent's reach proposal (a machine token, checked by the
  // handler) and its confirm page (the same rules); covered by
  // bus/reach.proposals.test.ts.
  "POST /api/v1/bus/reach/proposals",
  // #3593: the member's link report for doctor (a machine token only,
  // checked by the handler); covered by bus/link-report.3593.test.ts.
  "GET /api/v1/bus/link-report",
  "GET /bus/reach/confirm",
  "GET /bus/reach/confirm/:token",
  "POST /bus/reach/confirm/view",
  "POST /bus/reach/confirm",
  // #3998: live telemetry streams (flag-gated 404 before requireUser 401 in handler;
  // covered by streams.test.ts).
  "GET /api/v1/streams/:name/producer",
  "GET /api/v1/streams/:name/health",
  "GET /a/:id",
  "GET /a/:id/full",
  "GET /a/:id/v/:v",
  // #3997 Slice 2: flag-gated slugged artifact URLs; handler enforces view authz
  // before 308 or shell (covered by slug-urls.test.ts).
  "GET /:atHandle{@[^/]+}/:slug",
  "GET /api/v1/resolve-slug/:handle/:slug",
  "GET /*",
  "HEAD /*",
];

/** ROUTE_POLICY keys that none of SURFACES, ORG_SURFACES or PUBLIC_ROUTES lists. */
export function unlisted(
  routePolicy: Readonly<Record<string, object>>,
): string[] {
  const have = new Set([
    ...SURFACES.flatMap((s) => s.routes),
    ...ORG_SURFACES.map((s) => s.route),
    ...PUBLIC_ROUTES,
  ]);
  return Object.keys(routePolicy).filter((k) => !have.has(k));
}

/** Content-host routes nobody is scoped on (robots, the render bundles). */
export const CONTENT_PUBLIC: readonly string[] = [
  "GET /robots.txt",
  "ALL /robots.txt",
  "GET /_oa/*",
];

/** CONTENT_POLICY (or content route) keys neither probed nor CONTENT_PUBLIC. */
export function contentUnlisted(keys: readonly string[]): string[] {
  const probed = new Set(
    SURFACES.flatMap((s) => s.routes)
      .filter((r) => r.startsWith("content:"))
      .map((r) => r.slice("content:".length)),
  );
  return keys.filter((k) => !probed.has(k) && !CONTENT_PUBLIC.includes(k));
}

// ---------------------------------------- space writes (the service rules)

/** Who the space service lets through (after the gate's `{ user }`). */
export type SpaceRule =
  /** An uncapped org owner or admin. */
  | "admin"
  /** An org admin, or the space's uncapped manager. */
  | "manager"
  /** Nobody: the personal-space rule (400 space_personal, or 404). */
  | "none";

/** Ids the space probes need; `cloneId` is a throwaway copy of the space. */
export type SpaceTarget = {
  spaceId: string;
  personalSpaceId: string;
  /** A plain member, the space's editor and its manager. */
  memberId: string;
  editorId: string;
  managerId: string;
  /** Directory groups: mapped viewer and manager on the clone, and a free one. */
  groups: { viewer: string; manager: string; free: string };
  cloneId?: string;
};

export type SpaceSurface = {
  name: string;
  route: string;
  rule: SpaceRule;
  /** "access": runs on `cloneId` (the probe script skips it). */
  mutates?: "access";
  probe(
    base: string,
    cred: Cred,
    t: SpaceTarget,
    io?: ProbeIO,
  ): Promise<Verdict>;
};

/**
 * Allowed: any 2xx, or a 409 the service answers after its access rule
 * (space_not_empty, sync off or frozen). Refused: 401/404, the contract's
 * 403 space_forbidden (a manager past their ceiling), 400 space_personal.
 */
function spaceVerdict(what: string, r: Answer): Verdict {
  if ((r.status >= 200 && r.status < 300) || r.status === 409) return "allow";
  if (r.status === 403 && r.code === "space_forbidden") return "deny";
  if (r.status === 400 && r.code === "space_personal") return "deny";
  return classify(what, r, () => false);
}

const spaceProbe =
  (
    method: string,
    path: (t: SpaceTarget, space: string) => string,
    body: unknown,
    on: "space" | "clone" | "personal",
  ): SpaceSurface["probe"] =>
  async (base, cred, t, io) => {
    const space =
      on === "personal"
        ? t.personalSpaceId
        : on === "clone"
          ? t.cloneId
          : t.spaceId;
    if (!space) throw new Unexpected("this probe needs a space clone");
    const p = path(t, space);
    const r = await send(io, base, p, cred, {
      method,
      ...(body === undefined ? {} : { body }),
    });
    return spaceVerdict(`${method} ${p}`, r);
  };

const SP = "/api/v1/spaces";
const sp = (
  name: string,
  route: string,
  rule: SpaceRule,
  method: string,
  path: (t: SpaceTarget, space: string) => string,
  body: unknown,
  on: "space" | "clone" | "personal",
): SpaceSurface => ({
  name,
  route,
  rule,
  ...(on === "clone" ? { mutates: "access" as const } : {}),
  probe: spaceProbe(method, path, body, on),
});
const at = (_t: SpaceTarget, s: string) => `${SP}/${s}`;
const memberAt =
  (who: "memberId" | "editorId" | "managerId") => (t: SpaceTarget, s: string) =>
    `${SP}/${s}/members/${t[who]}`;
const mappingAt =
  (g: "viewer" | "manager" | "free") => (t: SpaceTarget, s: string) =>
    `${SP}/${s}/mappings/${t.groups[g]}`;

/** The rules behind `{ user }` on the space write routes. */
export const SPACE_SURFACES: readonly SpaceSurface[] = [
  // An empty patch: the manager check, then nothing to write.
  sp("patch {} (S)", `PATCH ${SP}/:id`, "manager", "PATCH", at, {}, "space"),
  sp(
    "patch name",
    `PATCH ${SP}/:id`,
    "manager",
    "PATCH",
    at,
    { name: "x" },
    "clone",
  ),
  // Past a manager's ceiling (SPACE_MANAGER_FIELDS): admins only.
  sp(
    "patch allMembersRole",
    `PATCH ${SP}/:id`,
    "admin",
    "PATCH",
    at,
    { allMembersRole: "viewer" },
    "clone",
  ),
  sp(
    "patch {} (personal)",
    `PATCH ${SP}/:id`,
    "none",
    "PATCH",
    at,
    {},
    "personal",
  ),
  // S holds artifacts: an allowed delete answers 409 space_not_empty.
  sp(
    "delete (S)",
    `DELETE ${SP}/:id`,
    "admin",
    "DELETE",
    at,
    undefined,
    "space",
  ),
  sp(
    "delete (personal)",
    `DELETE ${SP}/:id`,
    "none",
    "DELETE",
    at,
    undefined,
    "personal",
  ),
  sp(
    "member put viewer",
    `PUT ${SP}/:id/members/:userId`,
    "manager",
    "PUT",
    memberAt("memberId"),
    { role: "viewer" },
    "clone",
  ),
  sp(
    "member put manager (ceiling)",
    `PUT ${SP}/:id/members/:userId`,
    "admin",
    "PUT",
    memberAt("memberId"),
    { role: "manager" },
    "clone",
  ),
  sp(
    "member put on a peer manager",
    `PUT ${SP}/:id/members/:userId`,
    "admin",
    "PUT",
    memberAt("managerId"),
    { role: "viewer" },
    "clone",
  ),
  sp(
    "member put (personal)",
    `PUT ${SP}/:id/members/:userId`,
    "none",
    "PUT",
    memberAt("memberId"),
    { role: "viewer" },
    "personal",
  ),
  sp(
    "member delete editor",
    `DELETE ${SP}/:id/members/:userId`,
    "manager",
    "DELETE",
    memberAt("editorId"),
    undefined,
    "clone",
  ),
  sp(
    "member delete a peer manager",
    `DELETE ${SP}/:id/members/:userId`,
    "admin",
    "DELETE",
    memberAt("managerId"),
    undefined,
    "clone",
  ),
  sp(
    "member delete (personal)",
    `DELETE ${SP}/:id/members/:userId`,
    "none",
    "DELETE",
    memberAt("memberId"),
    undefined,
    "personal",
  ),
  sp(
    "mapping put viewer",
    `PUT ${SP}/:id/mappings/:groupId`,
    "manager",
    "PUT",
    mappingAt("free"),
    { role: "viewer" },
    "clone",
  ),
  sp(
    "mapping put manager (ceiling)",
    `PUT ${SP}/:id/mappings/:groupId`,
    "admin",
    "PUT",
    mappingAt("free"),
    { role: "manager" },
    "clone",
  ),
  sp(
    "mapping put (personal)",
    `PUT ${SP}/:id/mappings/:groupId`,
    "none",
    "PUT",
    mappingAt("free"),
    { role: "viewer" },
    "personal",
  ),
  sp(
    "mapping delete viewer",
    `DELETE ${SP}/:id/mappings/:groupId`,
    "manager",
    "DELETE",
    mappingAt("viewer"),
    undefined,
    "clone",
  ),
  sp(
    "mapping delete a manager mapping",
    `DELETE ${SP}/:id/mappings/:groupId`,
    "admin",
    "DELETE",
    mappingAt("manager"),
    undefined,
    "clone",
  ),
  sp(
    "mapping delete (personal)",
    `DELETE ${SP}/:id/mappings/:groupId`,
    "none",
    "DELETE",
    mappingAt("viewer"),
    undefined,
    "personal",
  ),
];
