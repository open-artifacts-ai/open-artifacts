import {
  isAgySubagentMeta,
  readOneAgyConversationMeta,
} from "./agy-conversations.ts";
import { codexSpawnParent } from "./codex-attest.ts";

/**
 * #3662: the top-level session a subagent or spawned session descends from,
 * read only from the harness's own records. Undefined (fail closed) when the
 * ref is not a child, or any step of the chain is missing, ended or
 * contradicts itself.
 */
const MAX_DEPTH = 8;

/** `parentOf`: the parent's ref, null for a top-level session, undefined for unknown. */
function rootOf(
  child: string,
  parentOf: (ref: string) => string | null | undefined,
): string | undefined {
  let ref = child;
  for (let depth = 0; depth <= MAX_DEPTH; depth++) {
    const parent = parentOf(ref);
    if (parent === undefined) return undefined;
    if (parent === null) return ref === child ? undefined : ref;
    ref = parent;
  }
  return undefined;
}

export function agyRootOf(cliHome: string, child: string): string | undefined {
  return rootOf(child, (ref) => {
    const meta = readOneAgyConversationMeta(cliHome, ref);
    if (!meta || meta.killed) return undefined;
    if (!isAgySubagentMeta(meta)) return null;
    const { parentConversationId: parent, linkedParentId: linked } = meta;
    if (linked !== undefined && linked !== parent) return undefined;
    return parent === "" ? undefined : parent;
  });
}

export function codexRootOf(home: string, child: string): string | undefined {
  return rootOf(child, (ref) => codexSpawnParent(home, ref));
}
