/** Someone who edited since the last version. */
export type Contributor = {
  kind: "person" | "agent";
  /** The user id (a person), "anon", or the agent's key. */
  key: string;
  /** The user behind a person, or the token owner an agent acts as. */
  userId?: string | null;
  agentName?: string | null;
  /** Server-projected public name; never a private PAT label. */
  agentPublicName?: string | null;
  agentVersion?: string | null;
  /** Only the verified Assistant contributor carries its model in agentVersion. */
  agentHosted?: true;
  agentVia?: string | null;
};

export type SaveInput = {
  artifactId: string;
  /** The room's full Yjs state (applied updates, buffer included). */
  state: Uint8Array;
  /** The version's author: the last editor, or whoever pressed Save. */
  author: Contributor | null;
  /** The version message (a name, "Restored v3"), or null for an automatic save. */
  message: string | null;
  contributors: Contributor[];
  now: number;
  restoredFrom?: number;
  /** How the room saved this version (stored as versions.doc_save). */
  docSave: DocSaveKind;
  /** Who docSave names, when not the author (before_agent: the agent about to edit). */
  docSaveBy?: Contributor | null;
};

export type DocSaveKind = "auto" | "named" | "before_agent" | "restore";

/** versions.doc_save: JSON {kind, by?}; `by` is the author when known. */
export function docSaveJson(kind: DocSaveKind, by: Contributor | null): string {
  return JSON.stringify({
    kind,
    ...(by
      ? {
          by:
            by.kind === "agent"
              ? {
                  kind: "agent",
                  name: by.agentName ?? "Agent",
                  version: by.agentVersion ?? null,
                  ...(by.agentHosted ? { hosted: true } : {}),
                  via: by.agentVia ?? null,
                  userId: by.userId ?? null,
                }
              : { kind: "person", userId: by.userId ?? by.key },
        }
      : {}),
  });
}
