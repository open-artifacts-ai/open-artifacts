import { parseRefreshGroup, refreshGroupKey } from "./oauth-refresh-state.js";

const fail = () => new Error("oauth_producer_ownership_unavailable");
const canonical = (v: unknown): v is string =>
  typeof v === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(v);
export type ProducerFamily = "writer" | "receipt" | "refresh-group";
export type IncomingProducer =
  | { family: "writer" | "receipt"; owner: string }
  | { family: "refresh-group"; owner: string; sealId: string };
export function validIncomingProducer(p: unknown): p is IncomingProducer {
  if (!p || typeof p !== "object") return false;
  const v = p as Record<string, unknown>;
  return (
    canonical(v.owner) &&
    (v.family === "refresh-group"
      ? Object.keys(v).sort().join(",") === "family,owner,sealId" &&
        v.sealId === v.owner
      : ["writer", "receipt"].includes(v.family as string) &&
        Object.keys(v).sort().join(",") === "family,owner")
  );
}
export const producerFamily = (kind: unknown): ProducerFamily => {
  if (kind === undefined) return "receipt";
  if (kind === "writer" || kind === "refresh-group") return kind;
  throw fail();
};
export const producerRootKey = (family: ProducerFamily, owner: string) =>
  family === "refresh-group"
    ? refreshGroupKey(owner)
    : `oauth:${family}:${owner}`;
export const producerReferencePrefix = (family: ProducerFamily) =>
  `oauth:${family}-ref:`;
export function positiveRefreshProducer(value: string, authority: string) {
  const g = parseRefreshGroup(value);
  if (g.authority !== authority || g.phase !== "drained" || g.seal?.id !== g.id)
    throw fail();
  return g;
}

/** Captured at the parent's closing transaction. A group owns its immutable seal ID. */
export function captureProducer(
  owner: unknown,
  kind: unknown,
): IncomingProducer | null {
  if (owner === undefined) {
    if (kind !== undefined) throw fail();
    return null;
  }
  if (!canonical(owner)) throw fail();
  const family = producerFamily(kind);
  return family === "refresh-group"
    ? { family, owner, sealId: owner }
    : { family, owner };
}
export function groupRetirementReference(owner: string, parent: string) {
  return {
    key: `oauth:refresh-group-ref:${owner}:retirement:${parent}`,
    value: JSON.stringify({
      v: 1,
      kind: "retirement",
      owner,
      retirement: parent,
      sealId: owner,
    }),
  };
}
export const producerKind = (family: ProducerFamily) =>
  family === "receipt" ? undefined : family;

// Used only against the fixed root row currently named settings. Pending OPEN
// may be observed, but a sealed/drained producer requires its real first seal.
export const REFRESH_PRODUCER_CERTIFICATE_SQL =
  "(json_extract(settings.value,'$.family') is not 'refresh-group'" +
  " or json_extract(settings.value,'$.phase')='open' or exists(select 1 from settings firstSeal" +
  " where firstSeal.key='oauth:refresh-seal:'||json_extract(settings.value,'$.id')" +
  " and firstSeal.value=json_extract(settings.value,'$.seal')))";
