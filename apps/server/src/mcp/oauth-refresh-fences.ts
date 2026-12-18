// Fixed-key projections. Active pins retain physical ownership without a TTL;
// only a post-drain negative fence has the existing KV tombstone window.
// No reverse group lookup, whole-prefix enumeration, or new schema.
export function refreshGrantKeySQL(key: string): string {
  return (
    "(case when " +
    key +
    " glob 'rotation:grant:*:*' then substr(" +
    key +
    ",10)" +
    " when " +
    key +
    " glob 'grant:*:*' then " +
    key +
    " when " +
    key +
    " glob 'token:*:*:*' then 'grant:'||substr(substr(" +
    key +
    ",7),1,instr(substr(" +
    key +
    ",7),':'))||" +
    "substr(substr(substr(" +
    key +
    ",7),instr(substr(" +
    key +
    ",7),':')+1),1,instr(substr(substr(" +
    key +
    ",7),instr(substr(" +
    key +
    ",7),':')+1),':')-1) end)"
  );
}
export function refreshPinKeySQL(key: string): string {
  const canonicalGrant = refreshGrantKeySQL(key);
  const tail = "substr(" + canonicalGrant + ",7)";
  return (
    "('oauth:refresh-pin:'||hex(cast(substr(" +
    tail +
    ",1,instr(" +
    tail +
    ",':')-1) as blob))||':'||substr(" +
    tail +
    ",instr(" +
    tail +
    ",':')+1))"
  );
}
export const retainedRefreshPinSQL = (key: string) =>
  "exists(select 1 from settings pin where pin.key=" +
  refreshPinKeySQL(key) +
  ")";
/** A malformed fixed pin refuses new writes/reads, but is NEVER collected by
 * absence, age or a generic expiry pass. Exact parent/original evidence owns GC. */
export const revokedRefreshPinSQL = (key: string) =>
  "exists(select 1 from settings pin where pin.key=" +
  refreshPinKeySQL(key) +
  " and case when json_valid(pin.value) then coalesce(" +
  "json_extract(pin.value,'$.v')<>1 or json_extract(pin.value,'$.family')<>'refresh-pin'" +
  " or json_type(pin.value,'$.revoked')<>'false'" +
  " or 'oauth:refresh-pin:'||hex(cast(json_extract(pin.value,'$.userId') as blob))||':'||json_extract(pin.value,'$.grantId')<>pin.key" +
  " or (select count(*) from json_each(pin.value))<>5,1) else 1 end)";

/** Closed retained negative fence. releaseAfter is minted only by final G,
 * after every physical original and invalidator is positively drained. It is
 * never a timeout for an unsettled owner. */
export function parseRefreshPin(value: string, key: string) {
  const p = JSON.parse(value) as {
    v: unknown;
    family: unknown;
    userId: unknown;
    grantId: unknown;
    revoked: unknown;
    releaseAfter?: unknown;
  };
  const retired = Object.hasOwn(p, "releaseAfter");
  const keys = Object.keys(p).sort().join(",");
  if (
    keys !==
      (retired
        ? "family,grantId,releaseAfter,revoked,userId,v"
        : "family,grantId,revoked,userId,v") ||
    p.v !== 1 ||
    p.family !== "refresh-pin" ||
    typeof p.userId !== "string" ||
    !/^[A-Za-z0-9_-]{1,128}$/.test(p.userId) ||
    typeof p.grantId !== "string" ||
    !/^[A-Za-z0-9_-]{1,128}$/.test(p.grantId) ||
    typeof p.revoked !== "boolean" ||
    key !==
      "oauth:refresh-pin:" +
        Array.from(new TextEncoder().encode(p.userId))
          .map((x) => x.toString(16).padStart(2, "0"))
          .join("")
          .toUpperCase() +
        ":" +
        p.grantId ||
    (retired &&
      (p.revoked !== true ||
        !Number.isSafeInteger(p.releaseAfter) ||
        (p.releaseAfter as number) < 0))
  )
    throw new TypeError("invalid_refresh_pin");
  return {
    v: 1 as const,
    family: "refresh-pin" as const,
    userId: p.userId,
    grantId: p.grantId,
    revoked: p.revoked,
    releaseAfter: retired ? (p.releaseAfter as number) : undefined,
  };
}
