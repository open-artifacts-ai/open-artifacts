/**
 * #1499 slice 1, PR 3: folders in the hosted mock, with the server's rules:
 * 404 for a folder the caller cannot open (rule 11), the 403 that names the
 * missing right only for someone who can open it (folder_add_owner_only in My
 * Artifacts, space_forbidden in a shared space), a trash that takes everything
 * live under a folder and a restore that brings back what that trash took.
 * The mock has no share rows on folders (folder sharing is a later slice), so
 * a caller reaches a folder by owning My Artifacts or by a space role.
 */
import { type HttpHandler, HttpResponse, http } from "msw";
import type { z } from "zod";
import type { ErrorCode } from "../errors.js";
import type { CapReason, SpaceRole } from "../hosted/core.js";
import { newId } from "../ids.js";
import { LIMITS } from "../limits.js";
import {
  type AccessChangePreview,
  type AccessLevel,
  type ArtifactSummary,
  type Folder,
  type FolderCan,
  FolderChildrenQuerySchema,
  type FolderDetail,
  FolderShareInputSchema,
  MakeFolderInputSchema,
  MoveArtifactFolderInputSchema,
  MoveFolderInputSchema,
  RenameFolderInputSchema,
  type Share,
  type ShareRole,
  SuggestFolderInputSchema,
  stripNameControls,
  TopFoldersQuerySchema,
  type TrashFolder,
} from "../schemas.js";

type Rec = {
  id: string;
  spaceId: string;
  parentId: string | null;
  name: string;
  depth: number;
  createdAt: string;
  updatedAt: string;
  deletedAt: string | null;
  deletedVia: string | null;
};

type Err = (code: ErrorCode, message: string, details?: unknown) => Response;
type Body = <T extends z.ZodType>(
  req: Request,
  schema: T,
) => Promise<
  | { error: Response; data?: undefined }
  | { data: z.infer<T>; error?: undefined }
>;

export type FolderMockDeps = {
  meId: () => string;
  err: Err;
  body: Body;
  isAnon: (req: Request) => boolean;
  cap: () => CapReason | null;
  spacesOn: boolean;
  space: (
    id: string,
  ) => { id: string; kind: "personal" | "shared"; name?: string } | undefined;
  roleIn: (spaceId: string) => SpaceRole | null;
  artifacts: ArtifactSummary[];
  hidden: (id: string) => boolean;
};

/**
 * What the handlers' list owns and the folder mock reuses, bound once they
 * exist: the per-request page decoration (`shareCount`, redaction) and the
 * list filters (format, visibility, owner, audience, agent ...), so a folder's
 * pages are decorated and filtered exactly as the flat list's.
 */
export type FolderPageRules = {
  decorate: (a: ArtifactSummary, req: Request) => ArtifactSummary;
  /** The flat list's filter, scope forced to all (the folder fixes the space). */
  filter: (a: ArtifactSummary, q: URLSearchParams) => boolean;
};

const DEPTH = 20;
const MAX_INHERITED_SHARES = 200;
const RANK = { viewer: 1, editor: 2, manager: 3 } as const;
const fold = (s: string) => s.replace(/[A-Z]/g, (c) => c.toLowerCase());

type InhCursor = { e: string; i: string };
const encodeInhCursor = (c: InhCursor): string =>
  btoa(JSON.stringify(c))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
function decodeInhCursor(raw: string): InhCursor | null {
  try {
    const pad = raw.replace(/-/g, "+").replace(/_/g, "/");
    const v = JSON.parse(
      atob(pad + "=".repeat((4 - (pad.length % 4)) % 4)),
    ) as unknown;
    if (
      typeof v === "object" &&
      v !== null &&
      typeof (v as InhCursor).e === "string" &&
      typeof (v as InhCursor).i === "string"
    )
      return { e: (v as InhCursor).e, i: (v as InhCursor).i };
  } catch {
    // malformed cursor
  }
  return null;
}
const cmpStr = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

type MockShareRow = Share & { id: string };

export function createFolderMock(d: FolderMockDeps) {
  let rules: FolderPageRules = { decorate: (a) => a, filter: () => true };
  const folders: Rec[] = [];
  /** Page id -> the folder it sits in. */
  const pageFolder = new Map<string, string>();
  /** Folder id -> (canonical email -> MockShareRow). */
  const folderShares = new Map<string, Map<string, MockShareRow>>();
  const notFound = () => d.err("not_found", "Not found");
  const iso = () => new Date().toISOString();
  const byId = (id: string) => folders.find((f) => f.id === id);
  const pagesIn = (id: string) =>
    d.artifacts.filter((a) => pageFolder.get(a.id) === id);
  const subtree = (id: string): Rec[] => {
    const out: Rec[] = [];
    const walk = (x: string) => {
      const f = byId(x);
      if (f) out.push(f);
      for (const k of folders.filter((y) => y.parentId === x)) walk(k.id);
    };
    walk(id);
    return out;
  };

  /** The caller's level on a folder (rule 9): none for a trashed one. */
  const level = (f: Rec): AccessLevel | null => {
    if (f.deletedAt !== null) return null;
    const sp = d.space(f.spaceId);
    if (!sp) return null;
    const capped = d.cap() !== null;
    if (sp.kind === "personal") {
      if (sp.id !== d.meId()) return null;
      return capped && d.cap() !== "plan" ? "viewer" : "owner";
    }
    if (!d.spacesOn) return null;
    const r = d.roleIn(sp.id);
    if (!r) return null;
    return capped ? "viewer" : r;
  };
  const rank = (f: Rec) => {
    const sp = d.space(f.spaceId);
    if (!sp || sp.kind === "personal") return 0;
    const r = d.roleIn(sp.id);
    return r && d.cap() === null ? RANK[r] : 0;
  };
  /** The right a write needs, or the refusal that fits (the caller opened the folder). */
  const need = (f: Rec, n: 2 | 3): Response | null => {
    const sp = d.space(f.spaceId);
    if (!sp) return notFound();
    if (sp.kind === "personal") {
      const cap = d.cap();
      return sp.id === d.meId() && (cap === null || cap === "plan")
        ? null
        : d.err(
            "folder_add_owner_only",
            "Only the owner of My Artifacts can change its folders",
          );
    }
    return rank(f) >= n
      ? null
      : d.err("space_forbidden", "You can't do that in this space");
  };
  /** Reads a folder the caller can open, or the 404 (also for trash and no feature). */
  const open = (id: unknown): { f: Rec; lvl: AccessLevel } | Response => {
    const f = typeof id === "string" ? byId(id) : undefined;
    const lvl = f ? level(f) : null;
    return f && lvl ? { f, lvl } : notFound();
  };
  /** Trash and restore also read a trashed folder: its personal owner, or a shared space's Manager. */
  const openOrTrashed = (id: unknown): Rec | Response => {
    const f = typeof id === "string" ? byId(id) : undefined;
    if (!f) return notFound();
    if (f.deletedAt === null)
      return open(id) instanceof Response ? notFound() : f;
    const sp = d.space(f.spaceId);
    if (!sp) return notFound();
    if (sp.kind === "personal")
      return sp.id === d.meId() && (d.cap() === null || d.cap() === "plan")
        ? f
        : notFound();
    return d.spacesOn && rank(f) >= 3 ? f : notFound();
  };

  const view = (f: Rec): Folder => ({
    id: f.id,
    spaceId: f.spaceId,
    parentId: f.parentId,
    name: f.name,
    kind: "normal",
    depth: f.depth,
    createdAt: f.createdAt,
    updatedAt: f.updatedAt,
    deletedAt: f.deletedAt,
  });
  const taken = (spaceId: string, parentId: string | null, name: string) =>
    folders.some(
      (f) =>
        f.deletedAt === null &&
        f.spaceId === spaceId &&
        f.parentId === parentId &&
        fold(f.name) === fold(name),
    );
  const validName = (raw: string): string | Response => {
    const n = stripNameControls(raw).trim();
    return !n || [...n].length > 120 || n.includes("/")
      ? d.err(
          "bad_request",
          "A folder name is 1 to 120 characters and has no slash",
          { path: "name", reason: "invalid" },
        )
      : n;
  };
  const nameTaken = () =>
    d.err(
      "folder_name_taken",
      "A folder with that name is already here. Pick another name.",
      { path: "name", reason: "taken" },
    );
  const mismatch = () =>
    d.err("bad_request", "That folder is in another space", {
      path: "spaceId",
      reason: "folder_space_mismatch",
    });

  /** The children of `f` (live), folders by name then pages newest first, as one list. */
  const children = (f: Rec) => {
    const kids = folders
      .filter((x) => x.parentId === f.id && x.deletedAt === null)
      .sort(
        (a, b) =>
          fold(a.name).localeCompare(fold(b.name)) || a.id.localeCompare(b.id),
      );
    const pages = pagesIn(f.id)
      .filter((a) => a.deletedAt === null && !d.hidden(a.id))
      .sort(
        (a, b) =>
          b.updatedAt.localeCompare(a.updatedAt) || b.id.localeCompare(a.id),
      );
    return { kids, pages };
  };

  /** A create's folder: 404, mismatch, the add right, trash (the server's folderTarget). */
  const target = (
    folderId: string,
    spaceId: string | undefined,
  ): { folderId: string; spaceId: string } | Response => {
    const f = byId(folderId);
    const sp = f ? d.space(f.spaceId) : undefined;
    // Trashed folders are read by the personal owner or a shared Manager only.
    if (!f || !sp) return notFound();
    const seen =
      f.deletedAt === null ? level(f) !== null : openOrTrashed(f.id) === f;
    if (!seen) return notFound();
    if (spaceId !== undefined && spaceId !== f.spaceId) return mismatch();
    const refused = need(f, 2);
    if (refused) return refused;
    if (f.deletedAt !== null)
      return d.err(
        "parent_in_trash",
        "The folder it belongs in is in the trash. Restore that folder first.",
      );
    return { folderId: f.id, spaceId: f.spaceId };
  };

  const authed =
    (
      fn: (ctx: {
        request: Request;
        params: Record<string, unknown>;
      }) => Response | Promise<Response>,
    ) =>
    (ctx: { request: Request; params: Record<string, unknown> }) =>
      d.isAnon(ctx.request)
        ? d.err("unauthorized", "Authentication required")
        : fn(ctx);
  const query = <T extends z.ZodType>(
    req: Request,
    schema: T,
    only?: string[],
  ) => {
    const raw: Record<string, string> = {};
    new URL(req.url).searchParams.forEach((v, k) => {
      if (!only || only.includes(k)) raw[k] = v;
    });
    const r = schema.safeParse(raw);
    return r.success
      ? { data: r.data as z.infer<T> }
      : { error: d.err("bad_request", "Invalid query", r.error.issues) };
  };
  /**
   * The page of children after `cursor` (o<N>: entries already served).
   * `filtered`: the request is the flat list's (`GET R.artifacts?folderId`),
   * which carries its other filters; the pages are filtered like its items.
   */
  const childrenPage = (f: Rec, req: Request, filtered = false) => {
    // GET R.artifacts?folderId carries the list's other filters too: only the page window counts here.
    const q = query(req, FolderChildrenQuerySchema, [
      "cursor",
      "limit",
      "asks",
    ]);
    if (q.error) return q.error;
    const start = q.data.cursor ? Number(q.data.cursor.replace(/^o/, "")) : 0;
    if (!Number.isInteger(start) || start < 0)
      return d.err("bad_request", "Invalid cursor", { path: "cursor" });
    const { kids, pages } = children(f);
    const params = new URL(req.url).searchParams;
    // #4339: asks=for_me lists only matching direct pages, no subfolders.
    const asksOnly = params.get("asks") === "for_me";
    const all: (Folder | ArtifactSummary)[] = [
      ...(asksOnly ? [] : kids.map(view)),
      ...pages
        .filter((a) => (!filtered && !asksOnly) || rules.filter(a, params))
        .map((a) => rules.decorate(a, req)),
    ];
    const slice = all.slice(start, start + q.data.limit);
    const end = start + slice.length;
    return HttpResponse.json({
      folders: slice.filter((x) => "kind" in x && "depth" in x) as Folder[],
      items: slice.filter((x) => !("depth" in x)) as ArtifactSummary[],
      nextCursor: end < all.length ? `o${end}` : null,
    });
  };

  const handlers: HttpHandler[] = [
    http.get(
      "*/api/v1/folders",
      authed(({ request }) => {
        const q = query(request, TopFoldersQuerySchema);
        if (q.error) return q.error;
        const space = q.data.spaceId ?? d.meId();
        const sp = d.space(space);
        if (!sp) return notFound();
        if (
          sp.kind === "personal"
            ? sp.id !== d.meId()
            : !d.spacesOn || !d.roleIn(sp.id)
        )
          return notFound();
        const all = folders
          .filter(
            (f) =>
              f.spaceId === space &&
              f.parentId === null &&
              f.deletedAt === null,
          )
          .sort(
            (a, b) =>
              fold(a.name).localeCompare(fold(b.name)) ||
              a.id.localeCompare(b.id),
          )
          .map(view);
        const start = q.data.cursor
          ? Number(q.data.cursor.replace(/^o/, ""))
          : 0;
        const end = start + q.data.limit;
        return HttpResponse.json({
          items: all.slice(start, end),
          nextCursor: end < all.length ? `o${end}` : null,
        });
      }),
    ),
    http.post(
      "*/api/v1/folders",
      authed(async ({ request }) => {
        const r = await d.body(request, MakeFolderInputSchema);
        if (r.error) return r.error;
        const name = validName(r.data.name);
        if (name instanceof Response) return name;
        let parent: Rec | null = null;
        let spaceId = r.data.spaceId ?? d.meId();
        if (r.data.parentId) {
          const p = byId(r.data.parentId);
          const seen = p
            ? p.deletedAt === null
              ? level(p) !== null
              : openOrTrashed(p.id) === p
            : false;
          if (!p || !seen) return notFound();
          if (r.data.spaceId !== undefined && r.data.spaceId !== p.spaceId)
            return mismatch();
          parent = p;
          spaceId = p.spaceId;
        } else {
          const sp = d.space(spaceId);
          if (!sp) return notFound();
          if (sp.kind === "shared" && (!d.spacesOn || !d.roleIn(sp.id)))
            return notFound();
          if (sp.kind === "personal" && sp.id !== d.meId()) return notFound();
        }
        const probe: Rec = parent ?? {
          id: "",
          spaceId,
          parentId: null,
          name: "",
          depth: 0,
          createdAt: "",
          updatedAt: "",
          deletedAt: null,
          deletedVia: null,
        };
        const refused = need(probe, 2);
        if (refused) return refused;
        if (parent) {
          if (parent.deletedAt !== null)
            return d.err(
              "parent_in_trash",
              "The folder it belongs in is in the trash. Restore that folder first.",
            );
          if (parent.depth >= DEPTH)
            return d.err(
              "folder_too_deep",
              `Folders can go ${DEPTH} levels deep.`,
            );
        }
        if (taken(spaceId, parent?.id ?? null, name)) return nameTaken();
        const now = iso();
        const f: Rec = {
          id: newId(),
          spaceId,
          parentId: parent?.id ?? null,
          name,
          depth: (parent?.depth ?? 0) + 1,
          createdAt: now,
          updatedAt: now,
          deletedAt: null,
          deletedVia: null,
        };
        folders.push(f);
        return HttpResponse.json(view(f), { status: 201 });
      }),
    ),
    http.post(
      "*/api/v1/folders/suggest",
      authed(async ({ request }) => {
        const r = await d.body(request, SuggestFolderInputSchema);
        if (r.error) return r.error;
        return HttpResponse.json({
          suggestions: [],
          suggestedNewName: null,
        });
      }),
    ),
    http.get(
      "*/api/v1/folders/:id",
      authed(({ params }) => {
        const o = open(params.id);
        if (o instanceof Response) return o;
        const trail: Rec[] = [];
        for (
          let x: Rec | undefined = o.f;
          x;
          x = x.parentId ? byId(x.parentId) : undefined
        )
          trail.unshift(x);
        const sp = d.space(o.f.spaceId);
        const cap = d.cap();
        let can: FolderCan;
        if (!sp) {
          can = {
            rename: false,
            move: false,
            share: false,
            trash: false,
            createFolder: false,
            createPage: false,
          };
        } else if (sp.kind === "personal") {
          const isOwner = sp.id === d.meId();
          const ownerOrPlan = isOwner && (cap === null || cap === "plan");
          can = {
            rename: ownerOrPlan,
            move: ownerOrPlan,
            share: ownerOrPlan,
            trash: ownerOrPlan,
            createFolder: ownerOrPlan,
            createPage: isOwner && cap === null,
          };
        } else {
          const r = d.spacesOn ? d.roleIn(sp.id) : null;
          const canPublish =
            cap === null && (r === "editor" || r === "manager");
          const canManage = cap === null && r === "manager";
          const canShare = (cap === null || cap === "plan") && r === "manager";
          can = {
            rename: canPublish,
            move: canManage,
            share: canShare,
            trash: canManage,
            createFolder: canPublish,
            createPage: canPublish,
          };
        }
        const out: FolderDetail = {
          ...view(o.f),
          access: o.lvl,
          breadcrumb: trail.map((t) => ({
            id: t.id,
            name: t.name,
            parentId: t.parentId,
          })),
          can,
        };
        return HttpResponse.json(out);
      }),
    ),
    http.patch(
      "*/api/v1/folders/:id",
      authed(async ({ request, params }) => {
        const r = await d.body(request, RenameFolderInputSchema);
        if (r.error) return r.error;
        const name = validName(r.data.name);
        if (name instanceof Response) return name;
        const o = open(params.id);
        if (o instanceof Response) return o;
        const refused = need(o.f, 2);
        if (refused) return refused;
        if (
          fold(o.f.name) !== fold(name) &&
          taken(o.f.spaceId, o.f.parentId, name)
        )
          return nameTaken();
        o.f.name = name;
        o.f.updatedAt = iso();
        return HttpResponse.json(view(o.f));
      }),
    ),
    http.get(
      "*/api/v1/folders/:id/children",
      authed(({ request, params }) => {
        const o = open(params.id);
        return o instanceof Response ? o : childrenPage(o.f, request);
      }),
    ),
    http.post(
      "*/api/v1/folders/:id/trash",
      authed(({ params }) => {
        const f = openOrTrashed(params.id);
        if (f instanceof Response) return f;
        if (f.deletedAt !== null) return notFound();
        const refused = need(f, 3);
        if (refused) return refused;
        const at = iso();
        let pages = 0;
        for (const x of subtree(f.id)) {
          if (x.deletedAt === null) {
            x.deletedAt = at;
            x.deletedVia = f.id;
          }
          for (const a of pagesIn(x.id))
            if (a.deletedAt === null) {
              a.deletedAt = at;
              (a as { deletedVia?: string }).deletedVia = f.id;
              pages++;
            }
        }
        return HttpResponse.json({ pages });
      }),
    ),
    http.post(
      "*/api/v1/folders/:id/restore",
      authed(({ params }) => {
        const f = openOrTrashed(params.id);
        if (f instanceof Response) return f;
        const refused = need(f, 3);
        if (refused) return refused;
        if (f.deletedAt === null) return HttpResponse.json(view(f));
        if (f.deletedVia !== f.id)
          return d.err(
            "parent_in_trash",
            "The folder it belongs in is in the trash. Restore that folder first.",
          );
        const parent = f.parentId ? byId(f.parentId) : null;
        if (parent && parent.deletedAt !== null)
          return d.err(
            "parent_in_trash",
            "The folder it belongs in is in the trash. Restore that folder first.",
          );
        if (taken(f.spaceId, f.parentId, f.name)) return nameTaken();
        const at = f.deletedAt;
        for (const x of subtree(f.id)) {
          if (x.deletedVia === f.id && x.deletedAt === at) {
            x.deletedAt = null;
            x.deletedVia = null;
          }
          for (const a of pagesIn(x.id) as (ArtifactSummary & {
            deletedVia?: string;
          })[])
            if (a.deletedVia === f.id && a.deletedAt === at) {
              a.deletedAt = null;
              a.deletedVia = undefined;
            }
        }
        return HttpResponse.json(view(f));
      }),
    ),
    http.get(
      "*/api/v1/folders/:id/shares",
      authed(({ params, request }) => {
        const o = open(params.id);
        if (o instanceof Response) return o;
        const refused = need(o.f, 3);
        if (refused) return refused;
        const url = new URL(request.url);
        if (url.searchParams.get("inherited") === "1") {
          const rawCursor = url.searchParams.get("cursor");
          const after = rawCursor !== null ? decodeInhCursor(rawCursor) : null;
          if (rawCursor !== null && !after)
            return d.err("bad_request", "Invalid cursor");
          const all: {
            id: string;
            email: string;
            role: ShareRole;
            createdAt: string;
            from: { id: string; name: string };
          }[] = [];
          let cur = o.f.parentId ? byId(o.f.parentId) : undefined;
          while (cur && cur.deletedAt === null && cur.spaceId === o.f.spaceId) {
            for (const s of folderShares.get(cur.id)?.values() ?? []) {
              all.push({
                id: s.id,
                email: s.email,
                role: s.role,
                createdAt: s.createdAt,
                from: { id: cur.id, name: cur.name },
              });
            }
            cur = cur.parentId ? byId(cur.parentId) : undefined;
          }
          all.sort((a, b) => cmpStr(a.email, b.email) || cmpStr(a.id, b.id));
          const filtered = after
            ? all.filter(
                (r) =>
                  r.email > after.e || (r.email === after.e && r.id > after.i),
              )
            : all;
          const page = filtered.slice(0, MAX_INHERITED_SHARES);
          const last = page[page.length - 1];
          return HttpResponse.json({
            inherited: page.map(({ id: _id, ...rest }) => rest),
            nextCursor:
              filtered.length > MAX_INHERITED_SHARES && last
                ? encodeInhCursor({ e: last.email, i: last.id })
                : null,
          });
        }
        const rows = [...(folderShares.get(o.f.id)?.values() ?? [])].map(
          ({ id: _id, ...rest }) => rest,
        );
        return HttpResponse.json(rows);
      }),
    ),
    http.put(
      "*/api/v1/folders/:id/shares",
      authed(async ({ params, request }) => {
        const o = open(params.id);
        if (o instanceof Response) return o;
        const refused = need(o.f, 3);
        if (refused) return refused;
        const b = await d.body(request, FolderShareInputSchema);
        if (b.error) return b.error;
        const email = b.data.email.trim().toLowerCase();
        const role: ShareRole = b.data.role ?? "editor";
        let map = folderShares.get(o.f.id);
        if (!map) {
          map = new Map();
          folderShares.set(o.f.id, map);
        }
        const existing = map.get(email);
        if (existing && existing.role === role) {
          const { id: _id, ...share } = existing;
          return HttpResponse.json(share);
        }
        const widening = !existing || role !== "viewer";
        if (widening && !b.data.confirmToken) {
          const sub = subtree(o.f.id);
          const pages = sub.reduce((n, x) => n + pagesIn(x.id).length, 0);
          const preview: AccessChangePreview = {
            preview: true,
            confirmToken: `mock-confirm-${newId()}`,
            expiresAt: new Date(Date.now() + 10 * 60_000).toISOString(),
            gains: existing
              ? []
              : [{ role, people: 1, pages, folders: sub.length }],
            losses: { people: 0, pages: 0, folders: 0 },
            roleChanges: existing
              ? [
                  {
                    from: existing.role,
                    to: role,
                    people: 1,
                    pages,
                    folders: sub.length,
                  },
                ]
              : [],
            trashedOpens: { people: 0, pages: 0, folders: 0 },
            publicLinksLost: { lost: false, pages: 0 },
          };
          return HttpResponse.json(preview);
        }
        const share: Share = {
          email,
          role,
          createdAt: existing?.createdAt ?? iso(),
        };
        map.set(email, { ...share, id: existing?.id ?? newId() });
        return HttpResponse.json(share);
      }),
    ),
    http.delete(
      "*/api/v1/folders/:id/shares/:email",
      authed(({ params }) => {
        const o = open(params.id);
        if (o instanceof Response) return o;
        const refused = need(o.f, 3);
        if (refused) return refused;
        const email = decodeURIComponent(String(params.email))
          .trim()
          .toLowerCase();
        const map = folderShares.get(o.f.id);
        if (!map?.delete(email)) return notFound();
        return new HttpResponse(null, { status: 204 });
      }),
    ),
    http.post(
      "*/api/v1/folders/:id/move",
      authed(async ({ params, request }) => {
        const o = open(params.id);
        if (o instanceof Response) return o;
        const refused = need(o.f, 3);
        if (refused) return refused;
        const b = await d.body(request, MoveFolderInputSchema);
        if (b.error) return b.error;
        const destId = b.data.parentId;
        let dest: Rec | null = null;
        if (destId !== null) {
          const dOpen = open(destId);
          if (dOpen instanceof Response) return dOpen;
          dest = dOpen.f;
          if (dest.spaceId !== o.f.spaceId) return mismatch();
          if (subtree(o.f.id).some((x) => x.id === dest?.id))
            return d.err(
              "folder_cycle",
              "A folder cannot be moved into itself or one of its subfolders.",
            );
          const subMax = Math.max(
            ...subtree(o.f.id).map((x) => x.depth - o.f.depth),
          );
          if (dest.depth + 1 + subMax > DEPTH)
            return d.err(
              "folder_too_deep",
              `Folders can go ${DEPTH} levels deep.`,
            );
        }
        if (o.f.parentId === destId) return HttpResponse.json(view(o.f));
        if (taken(o.f.spaceId, destId, o.f.name)) return nameTaken();
        if (!b.data.confirmToken) {
          const ancestorShares = (startId: string | null) => {
            const out = new Map<string, ShareRole>();
            let cur = startId ? byId(startId) : undefined;
            while (cur && cur.deletedAt === null) {
              for (const s of folderShares.get(cur.id)?.values() ?? []) {
                const prev = out.get(s.email);
                if (!prev || (prev === "viewer" && s.role !== "viewer"))
                  out.set(s.email, s.role);
              }
              cur = cur.parentId ? byId(cur.parentId) : undefined;
            }
            return out;
          };
          const oldAnc = ancestorShares(o.f.parentId);
          const newAnc = ancestorShares(destId);
          const sub = subtree(o.f.id);
          const pageCount = sub.reduce((n, x) => n + pagesIn(x.id).length, 0);
          const gainCounts = new Map<ShareRole, number>();
          let lossPeople = 0;
          for (const [email, role] of newAnc) {
            if (!oldAnc.has(email))
              gainCounts.set(role, (gainCounts.get(role) ?? 0) + 1);
          }
          for (const email of oldAnc.keys()) {
            if (!newAnc.has(email)) lossPeople++;
          }
          const gains = [...gainCounts.entries()].map(([role, people]) => ({
            role,
            people,
            pages: pageCount,
            folders: sub.length,
          }));
          const preview: AccessChangePreview = {
            preview: true,
            confirmToken: `mock-confirm-${newId()}`,
            expiresAt: new Date(Date.now() + 10 * 60_000).toISOString(),
            gains,
            losses: {
              people: lossPeople,
              pages: lossPeople > 0 ? pageCount : 0,
              folders: lossPeople > 0 ? sub.length : 0,
            },
            roleChanges: [],
            trashedOpens: { people: 0, pages: 0, folders: 0 },
            publicLinksLost: { lost: false, pages: 0 },
          };
          return HttpResponse.json(preview);
        }
        const delta = (dest ? dest.depth + 1 : 1) - o.f.depth;
        o.f.parentId = destId;
        o.f.updatedAt = iso();
        for (const x of subtree(o.f.id)) x.depth += delta;
        return HttpResponse.json(view(o.f));
      }),
    ),
    http.post(
      "*/api/v1/artifacts/:id/folder",
      authed(async ({ params, request }) => {
        const a = d.artifacts.find(
          (x) => x.id === String(params.id) && x.deletedAt === null,
        );
        if (!a || d.hidden(a.id)) return notFound();
        const b = await d.body(request, MoveArtifactFolderInputSchema);
        if (b.error) return b.error;
        const destId = b.data.folderId;
        if (destId !== null) {
          const dOpen = open(destId);
          if (dOpen instanceof Response) return dOpen;
          if (a.space?.id && dOpen.f.spaceId !== a.space.id) return mismatch();
        }
        const cur = pageFolder.get(a.id) ?? null;
        if (cur === destId)
          return HttpResponse.json(rules.decorate(a, request));
        if (!b.data.confirmToken) {
          const ancestorShares = (startId: string | null) => {
            const out = new Map<string, ShareRole>();
            let curF = startId ? byId(startId) : undefined;
            while (curF && curF.deletedAt === null) {
              for (const s of folderShares.get(curF.id)?.values() ?? []) {
                const prev = out.get(s.email);
                if (!prev || (prev === "viewer" && s.role !== "viewer"))
                  out.set(s.email, s.role);
              }
              curF = curF.parentId ? byId(curF.parentId) : undefined;
            }
            return out;
          };
          const oldAnc = ancestorShares(cur);
          const newAnc = ancestorShares(destId);
          const gainCounts = new Map<ShareRole, number>();
          let lossPeople = 0;
          for (const [email, role] of newAnc) {
            if (!oldAnc.has(email))
              gainCounts.set(role, (gainCounts.get(role) ?? 0) + 1);
          }
          for (const email of oldAnc.keys()) {
            if (!newAnc.has(email)) lossPeople++;
          }
          const gains = [...gainCounts.entries()].map(([role, people]) => ({
            role,
            people,
            pages: 1,
            folders: 0,
          }));
          const preview: AccessChangePreview = {
            preview: true,
            confirmToken: `mock-confirm-${newId()}`,
            expiresAt: new Date(Date.now() + 10 * 60_000).toISOString(),
            gains,
            losses: {
              people: lossPeople,
              pages: lossPeople > 0 ? 1 : 0,
              folders: 0,
            },
            roleChanges: [],
            trashedOpens: { people: 0, pages: 0, folders: 0 },
            publicLinksLost: { lost: false, pages: 0 },
          };
          return HttpResponse.json(preview);
        }
        if (destId === null) pageFolder.delete(a.id);
        else pageFolder.set(a.id, destId);
        return HttpResponse.json(rules.decorate(a, request));
      }),
    ),
  ];

  return {
    handlers,
    target,
    /** Files a new page in a folder. */
    file: (artifactId: string, folderId: string) =>
      pageFolder.set(artifactId, folderId),
    /** #4372: the page's folder id (the server's `folder_id`), else null. */
    folderIdOf: (artifactId: string): string | null =>
      pageFolder.get(artifactId) ?? null,
    /** Binds the handlers' page decoration and list filter (once they exist). */
    bind: (r: FolderPageRules) => {
      rules = r;
    },
    /**
     * GET R.artifacts?folderId: that folder's children, or the 404, then the
     * 400 when `spaceId` names another space (the server's order).
     */
    list: (folderId: string, req: Request, spaceId?: string): Response => {
      const o = open(folderId);
      if (o instanceof Response) return o;
      if (spaceId !== undefined && spaceId !== o.f.spaceId) return mismatch();
      return childrenPage(o.f, req, true);
    },
    /**
     * Search by folderId: the folder's whole live subtree (excluding trashed
     * subfolders and their descendants), or the 404, then the 400 when
     * `spaceId` names another space.
     */
    subtreePages: (
      folderId: string,
      spaceId?: string,
    ): Set<string> | Response => {
      const o = open(folderId);
      if (o instanceof Response) return o;
      if (spaceId !== undefined && spaceId !== o.f.spaceId) return mismatch();
      for (
        let anc = o.f.parentId ? byId(o.f.parentId) : undefined;
        anc;
        anc = anc.parentId ? byId(anc.parentId) : undefined
      ) {
        if (anc.deletedAt !== null) return new Set<string>();
      }
      const ids = new Set<string>();
      const walkLive = (x: string) => {
        const f = byId(x);
        if (!f || f.deletedAt !== null) return;
        for (const a of pagesIn(f.id)) ids.add(a.id);
        for (const k of folders) {
          if (k.parentId === f.id && k.deletedAt === null) walkLive(k.id);
        }
      };
      walkLive(o.f.id);
      return ids;
    },
    /** 409 parent_in_trash when a trashed page's folder is in the trash (a page comes back with its folder). */
    undeleteRefusal: (pageId: string): Response | null => {
      const f = byId(pageFolder.get(pageId) ?? "");
      return f && f.deletedAt !== null
        ? d.err(
            "parent_in_trash",
            "Its folder is in the trash. Restore the folder first.",
          )
        : null;
    },
    spaceOf: (folderId: string) => byId(folderId)?.spaceId,
    /** Rule-10 folder ref and visible breadcrumb for an artifact in a live folder the caller can open. */
    folderRefsFor: (
      artifactId: string,
    ): {
      ref: { id: string; name: string; parentId: string | null };
      trail: { id: string; name: string; parentId: string | null }[];
    } | null => {
      const folderId = pageFolder.get(artifactId);
      if (!folderId) return null;
      const f = byId(folderId);
      if (!f || level(f) === null) return null;
      const trail: { id: string; name: string; parentId: string | null }[] = [];
      for (
        let cur: Rec | undefined = f;
        cur;
        cur = cur.parentId ? byId(cur.parentId) : undefined
      ) {
        if (cur.deletedAt !== null) return null;
        trail.unshift({ id: cur.id, name: cur.name, parentId: cur.parentId });
      }
      const ref = trail[trail.length - 1];
      return ref ? { ref, trail } : null;
    },
    /** GET R.shares(artifactId)?inherited=1: grants inherited from the page's folder chain. */
    artifactInheritedShares: (artifactId: string, req: Request): Response => {
      const url = new URL(req.url);
      const rawCursor = url.searchParams.get("cursor");
      const after = rawCursor !== null ? decodeInhCursor(rawCursor) : null;
      if (rawCursor !== null && !after)
        return d.err("bad_request", "Invalid cursor");
      const folderId = pageFolder.get(artifactId);
      let cur = folderId ? byId(folderId) : undefined;
      const all: {
        id: string;
        email: string;
        role: ShareRole;
        createdAt: string;
        from?: { id: string; name: string };
      }[] = [];
      while (cur && cur.deletedAt === null) {
        const canSee = level(cur) !== null;
        for (const s of folderShares.get(cur.id)?.values() ?? []) {
          all.push({
            id: s.id,
            email: s.email,
            role: s.role,
            createdAt: s.createdAt,
            ...(canSee ? { from: { id: cur.id, name: cur.name } } : {}),
          });
        }
        cur = cur.parentId ? byId(cur.parentId) : undefined;
      }
      all.sort((a, b) => cmpStr(a.email, b.email) || cmpStr(a.id, b.id));
      const filtered = after
        ? all.filter(
            (r) => r.email > after.e || (r.email === after.e && r.id > after.i),
          )
        : all;
      const page = filtered.slice(0, MAX_INHERITED_SHARES);
      const last = page[page.length - 1];
      return HttpResponse.json({
        inherited: page.map(({ id: _id, ...rest }) => rest),
        nextCursor:
          filtered.length > MAX_INHERITED_SHARES && last
            ? encodeInhCursor({ e: last.email, i: last.id })
            : null,
      });
    },
    /** Trashed top-level folders the caller may restore, newest deletedAt first. */
    trashedFolders: (spaceId?: string): TrashFolder[] => {
      const cutoff = Date.now() - LIMITS.softDeleteDays * 86_400_000;
      const out: TrashFolder[] = [];
      for (const f of folders) {
        if (f.deletedAt === null || f.deletedVia !== f.id) continue;
        if (Date.parse(f.deletedAt) < cutoff) continue;
        if (spaceId !== undefined && f.spaceId !== spaceId) continue;
        if (openOrTrashed(f.id) !== f) continue;
        const sp = d.space(f.spaceId);
        if (!sp) continue;
        const personal = sp.kind === "personal";
        out.push({
          id: f.id,
          name: f.name,
          spaceId: f.spaceId,
          parentId: f.parentId,
          deletedAt: f.deletedAt,
          purgeAt: new Date(
            Date.parse(f.deletedAt) + LIMITS.softDeleteDays * 86_400_000,
          ).toISOString(),
          space: {
            id: sp.id,
            name: personal ? "Personal" : (sp.name ?? "Space"),
            personal,
          },
        });
      }
      return out.sort(
        (a, b) =>
          b.deletedAt.localeCompare(a.deletedAt) || b.id.localeCompare(a.id),
      );
    },
    /** Seeds realistic folders, subfolders, filed pages, inherited shares, and a trashed folder for mock mode. */
    seedDemo: (
      sharedSpaceIds: string[] = [],
      seed: { filePages?: boolean } = {},
    ) => {
      if (folders.length > 0) return;
      const now = iso();
      const personalId = d.meId();
      const q4: Rec = {
        id: "FldQ4Launch00001",
        spaceId: personalId,
        parentId: null,
        name: "Q4 Launch",
        depth: 1,
        createdAt: now,
        updatedAt: now,
        deletedAt: null,
        deletedVia: null,
      };
      const specs: Rec = {
        id: "FldDesignSpecs02",
        spaceId: personalId,
        parentId: q4.id,
        name: "Design Specs",
        depth: 2,
        createdAt: now,
        updatedAt: now,
        deletedAt: null,
        deletedVia: null,
      };
      const research: Rec = {
        id: "FldResearch00003",
        spaceId: personalId,
        parentId: null,
        name: "Research Notes",
        depth: 1,
        createdAt: now,
        updatedAt: now,
        deletedAt: null,
        deletedVia: null,
      };
      const trashedAt = new Date(Date.now() - 2 * 86_400_000).toISOString();
      const oldDrafts: Rec = {
        id: "FldOldDrafts0004",
        spaceId: personalId,
        parentId: null,
        name: "Old Drafts",
        depth: 1,
        createdAt: now,
        updatedAt: trashedAt,
        deletedAt: trashedAt,
        deletedVia: "FldOldDrafts0004",
      };
      folders.push(q4, specs, research, oldDrafts);
      // Direct share on Q4 Launch so Design Specs and pages inside inherit it.
      folderShares.set(
        q4.id,
        new Map([
          [
            "bob@example.com",
            {
              id: "FshQ4Bob00000001",
              email: "bob@example.com",
              role: "editor",
              createdAt: now,
            },
          ],
        ]),
      );
      // File first two live personal artifacts into Q4 Launch and Design Specs.
      const livePersonal = d.artifacts.filter(
        (a) =>
          a.deletedAt === null &&
          !d.hidden(a.id) &&
          (a.space === undefined || a.space.id === personalId),
      );
      if (seed.filePages !== false) {
        if (livePersonal[0]) pageFolder.set(livePersonal[0].id, q4.id);
        if (livePersonal[1]) pageFolder.set(livePersonal[1].id, specs.id);
      }
      // Optional shared space folder when hosted spaces are active.
      const firstShared = sharedSpaceIds[0];
      if (firstShared && d.space(firstShared)) {
        folders.push({
          id: "FldSpaceRfcs0005",
          spaceId: firstShared,
          parentId: null,
          name: "RFCs",
          depth: 1,
          createdAt: now,
          updatedAt: now,
          deletedAt: null,
          deletedVia: null,
        });
      }
    },
  };
}
