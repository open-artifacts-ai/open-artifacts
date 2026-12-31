import {
  type DocSave,
  type Format,
  HOSTED_AI_AGENT_NAME,
  VERSIONS_PAGE_SIZE,
  type VersionInfo,
} from "@oa/shared";
import type { Caller } from "../auth/authz.js";
import { billingOn } from "../billing/plan.js";
import {
  decodeVersionFormat,
  VERSION_FORMAT_STORAGE,
  type VersionFormatStorage,
} from "../db/artifact-format.js";
import type { Env } from "../env.js";
import {
  agentFor,
  parseVersionIdentity,
  SCRUBBED_VIA,
  versionAgentRef,
} from "../services/agent-display.js";
import { currentAgentFaces, ownerScopedKey } from "../services/agent-faces.js";
import { hidesAgents, redact } from "../services/artifacts.js";
import type { ManifestEntry } from "../services/manifest.js";
import { effectiveName } from "../services/users.js";
import { nativePredicate } from "./native-state.js";
import { type PageProof, pageOf } from "./proof.js";

const iso = (ms: number) => new Date(ms).toISOString();
const VERSIONS_PAGE_BYTES = 1024 * 1024;
type NameCols = {
  email: string;
  name: string | null;
  displayName: string | null;
};

/** A version's publisher (createdBy) for agentFor: id, email, rendered name. */
const publisherOf = (id: string, u: NameCols) => ({
  id,
  email: u.email,
  name: effectiveName({
    email: u.email,
    name: u.name ?? "",
    displayName: u.displayName,
  }),
});

type VersionRow = VersionFormatStorage & {
  version: number;
  entry: string;
  manifest: string;
  language: string | null;
  message: string | null;
  agent_name: string | null;
  agent_version: string | null;
  agent_via: string | null;
  agent_identity: string | null;
  doc_save: string | null;
  created_by: string;
  created_at: number;
  text_indexed: number;
  email: string;
  name: string | null;
  displayName: string | null;
};

function versionApiFormat(row: VersionFormatStorage): Format {
  const format = decodeVersionFormat(row);
  return row.artifact_doc === 1 ? "doc" : format;
}

/** A versions page stops once its manifests' cumulative length passes this. */
type DocSaveRaw = {
  kind: "auto" | "named" | "before_agent" | "restore";
  by?: {
    kind: "agent" | "person";
    name?: string;
    version?: string | null;
    via?: string | null;
    hosted?: true;
    userId?: string | null;
  };
};

/** versions.doc_save, or undefined when absent or malformed. */
function parseDocSave(raw: string | null): DocSaveRaw | undefined {
  if (!raw) return undefined;
  try {
    const o = JSON.parse(raw) as DocSaveRaw;
    return ["auto", "named", "before_agent", "restore"].includes(o?.kind)
      ? o
      : undefined;
  } catch {
    return undefined;
  }
}

type PersonRow = NameCols & { id: string };

/** The users a page's doc saves name, by id. */
async function docSavePeople(
  env: Env,
  saves: DocSaveRaw[],
): Promise<Map<string, PersonRow>> {
  const ids = [
    ...new Set(saves.flatMap((s) => (s.by?.userId ? [s.by.userId] : []))),
  ];
  const out = new Map<string, PersonRow>();
  if (ids.length === 0) return out;
  const { results } = await env.DB.prepare(
    `select id, email, name, display_name as displayName from users
     where id in (${ids.map(() => "?").join(",")})`,
  )
    .bind(...ids)
    .all<PersonRow>();
  for (const r of results) out.set(r.id, r);
  return out;
}

function docSaveField(
  d: DocSaveRaw | undefined,
  people: Map<string, PersonRow>,
  caller: Caller,
  viewerId: string | null,
): { docSave?: DocSave } {
  if (!d) return {};
  const by = d.by;
  const u = by?.userId ? people.get(by.userId) : undefined;
  if (!by || !u) return { docSave: { kind: d.kind } };
  // #2610: an outsider sees no agent's name, not even as a save's author.
  if (by.kind === "agent" && hidesAgents(caller))
    return { docSave: { kind: d.kind } };
  if (
    by.kind === "agent" &&
    by.hosted === true &&
    by.via == null &&
    by.name === HOSTED_AI_AGENT_NAME &&
    typeof by.version === "string" &&
    by.version
  )
    return {
      docSave: {
        kind: d.kind,
        by: {
          name: by.name,
          version: by.version,
          hosted: true,
          model: by.version,
        },
      },
    };
  if (by.kind === "agent")
    return {
      docSave: {
        kind: d.kind,
        by: agentFor(
          { name: by.name ?? "Agent", version: by.version ?? null },
          by.via ?? null,
          publisherOf(u.id, u),
          viewerId,
        ),
      },
    };
  return {
    docSave: {
      kind: d.kind,
      by: redact(
        {
          id: u.id,
          email: u.email,
          name: u.name ?? "",
          displayName: u.displayName,
        },
        caller,
      ),
    },
  };
}

export async function pageVersions(
  env: Env,
  proof: PageProof<"versions">,
  before?: number,
): Promise<VersionInfo[]> {
  const id = pageOf(proof, "versions");
  const guard = await nativePredicate(env, proof, "versions");
  const caller = guard.caller;
  const { results } = await env.DB.prepare(
    `with page as (
       select version, length(manifest) as len from versions
       where artifact_id = ?1 and version < ?2 order by version desc limit ?3
     ), cut as (
       select version, row_number() over w as rn, sum(len) over w as total
       from page window w as (order by version desc)
     )
     select v.version, v.entry, v.manifest, v.language, v.message, v.agent_name,
       v.agent_version, v.agent_via, v.agent_identity, v.doc_save, v.created_by,
       v.created_at, v.text_indexed,
       ${VERSION_FORMAT_STORAGE},
       u.email, u.name, u.display_name as displayName
     from cut
     join versions v on v.artifact_id = ?1 and v.version = cut.version
     join artifacts a on a.id = v.artifact_id
     join users u on u.id = v.created_by
     where (cut.rn = 1 or cut.total <= ?4) and ${guard.sql}
     order by v.version desc`,
  )
    .bind(
      id,
      before ?? Number.MAX_SAFE_INTEGER,
      VERSIONS_PAGE_SIZE,
      VERSIONS_PAGE_BYTES,
      ...guard.params,
    )
    .all<VersionRow>();
  const viewerId = caller.kind === "user" ? caller.user.id : null;
  // #2004 / #2610: signed out, a guest role, or a guest or restricted cap gets no agent or face.
  const outsider = hidesAgents(caller);
  const saves = new Map<number, DocSaveRaw>();
  const faceOwners = new Map<string, Set<string>>();
  for (const v of results) {
    const d = parseDocSave(v.doc_save);
    if (d) saves.set(v.version, d);
    if (outsider || v.agent_name == null || v.agent_via === SCRUBBED_VIA)
      continue;
    const identity = parseVersionIdentity(v.agent_identity);
    if (!identity) continue;
    const set = faceOwners.get(v.created_by) ?? new Set<string>();
    set.add(identity.identityId);
    faceOwners.set(v.created_by, set);
  }
  const [people, faces] = await Promise.all([
    docSavePeople(env, [...saves.values()]),
    currentAgentFaces(env, faceOwners),
  ]);
  return results.map((v) => {
    const identity =
      outsider || v.agent_name == null || v.agent_via === SCRUBBED_VIA
        ? null
        : parseVersionIdentity(v.agent_identity);
    const face = identity
      ? faces.get(ownerScopedKey(v.created_by, identity.identityId))
      : undefined;
    const agent = versionAgentRef(
      {
        agentName: v.agent_name,
        agentVersion: v.agent_version,
        agentVia: v.agent_via,
        agentIdentity: v.agent_identity,
        createdAt: v.created_at,
      },
      publisherOf(v.created_by, v),
      viewerId,
      outsider,
      { face, markUnlinked: true, hostedInstall: billingOn(env) },
    );
    return {
      version: v.version,
      message: v.message,
      ...docSaveField(saves.get(v.version), people, caller, viewerId),
      // #2610 / #3527: outsiders get null; linked versions resolve their bus/role name + face; unlinked fall back to agentFor.
      agent:
        agent && identity?.machine && v.created_by === viewerId
          ? { ...agent, machine: identity.machine }
          : agent,
      createdBy: redact(
        {
          id: v.created_by,
          email: v.email,
          name: v.name ?? "",
          displayName: v.displayName,
        },
        caller,
      ),
      createdAt: iso(v.created_at),
      entry: v.entry,
      files: (JSON.parse(v.manifest) as ManifestEntry[]).map(
        ({ path, size, contentType }) => ({ path, size, contentType }),
      ),
      language: v.language,
      textIndexed: v.text_indexed === 1,
      format: versionApiFormat(v),
      contentHash:
        (JSON.parse(v.manifest) as ManifestEntry[]).find(
          (e) => e.path === v.entry,
        )?.digest ?? null,
    };
  });
}
