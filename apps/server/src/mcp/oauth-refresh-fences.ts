// Pure fixed-key projections. A retained pin is physical ownership, not a TTL.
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
