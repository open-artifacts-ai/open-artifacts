import { newId } from "@oa/shared";
import type { Env } from "../env.js";
import { parseRefreshPin } from "./oauth-refresh-fences.js";
import { parseRefreshGroup, refreshGroupKey } from "./oauth-refresh-state.js";
import { oauthStoreAuthority } from "./oauth-store.js";

type Row = { key: string; value: string };
const fail = () => new Error("oauth_refresh_invalidation_unavailable");
const text = JSON.stringify;
const id = (s: string) => /^[A-Za-z0-9_-]{1,128}$/.test(s);
const hex = (s: string) =>
  Array.from(new TextEncoder().encode(s))
    .map((x) => x.toString(16).padStart(2, "0"))
    .join("")
    .toUpperCase();

/** Internal canonical grant-negative method/original only. It never waits for an original
 * refresh or claims its physical drain; the caller may be that refresh's
 * beforePut callback. Monotonic fence commits before the delete returns.
 */
export async function invalidatePinnedGrant(
  env: Env,
  key: string,
  originalSDK?: string,
) {
  if (originalSDK !== undefined && !id(originalSDK)) throw fail();
  const parts = key.split(":");
  if (
    parts.length !== 3 ||
    parts[0] !== "grant" ||
    !id(parts[1] ?? "") ||
    !id(parts[2] ?? "")
  )
    return undefined;
  const [, userId, grantId] = parts as [string, string, string];
  const pinKey = "oauth:refresh-pin:" + hex(userId) + ":" + grantId;
  const prefix = "oauth:refresh-pin-ref:" + hex(userId) + ":" + grantId + ":";
  const userKey = "oauth:control:user:" + encodeURIComponent(userId);
  // Both current and retained-drained cases: one fixed user marker and one
  // bounded pin-ref seek, never a reverse whole-group scan.
  const snapshot = await env.DB.prepare(
    "select (select value from settings where key=?1) as pin," +
      "(select value from settings where key=?2) as userControl," +
      "(select g.value from settings g where g.key='oauth:refresh-group:'||" +
      "(select json_extract(value,'$.producer') from settings where key=?2)) as currentGroup," +
      "(select g.value from settings r join settings g on g.key='oauth:refresh-group:'||json_extract(r.value,'$.group')" +
      " where r.key>=?3 and r.key<?4 order by r.key limit 1) as retainedGroup",
  )
    .bind(pinKey, userKey, prefix, prefix.slice(0, -1) + ";")
    .first<{
      pin: string | null;
      userControl: string | null;
      currentGroup: string | null;
      retainedGroup: string | null;
    }>();
  if (!snapshot?.pin) return undefined;
  const a = await oauthStoreAuthority(env);
  const pin = parseRefreshPin(snapshot.pin, pinKey);
  // Existing committed invalidation is not evidence of drain, but its fence
  // already precedes this ordinary delete. Never mint an absent owner.
  if (pin.revoked) return undefined;
  const candidates = [snapshot.currentGroup, snapshot.retainedGroup].filter(
    (x): x is string => x !== null,
  );
  const groupValue = candidates.find((value) => {
    const g = parseRefreshGroup(value);
    return g.userId === userId && g.grantId === grantId;
  });
  if (!groupValue) throw fail();
  const g = parseRefreshGroup(groupValue);
  if (!snapshot.userControl) throw fail();
  const user = JSON.parse(snapshot.userControl);
  const owned =
    g.phase === "open" &&
    user.v === 1 &&
    user.generation === g.userGeneration &&
    user.phase === "open" &&
    user.producer === g.id &&
    user.producerKind === "refresh-group";
  if (
    g.phase === "open" &&
    !owned &&
    !(
      user.v === 1 &&
      user.generation === g.userGeneration &&
      user.phase === "closing" &&
      user.producer === g.id &&
      user.producerKind === "refresh-group"
    )
  )
    throw fail();
  const owner = originalSDK ?? newId(),
    rootKey = "oauth:refresh-invalidation:" + owner;
  const root = {
    v: 1,
    family: "refresh-invalidation",
    owner,
    userId,
    grantId,
    group: g.id,
    sealId: g.id,
    authority: a.authority,
    userGeneration: g.userGeneration,
    clientGeneration: g.clientGeneration,
    phase: "invalidating",
    controlOwned: owned,
    physical: "pending",
    ...(originalSDK ? { originalSDK } : {}),
  };
  const rootValue = text(root),
    refKey = "oauth:refresh-group-ref:" + g.id + ":invalidation:" + owner;
  const reference = text({
    v: 1,
    kind: "invalidation",
    owner: g.id,
    invalidation: owner,
    sealId: g.id,
  });
  const pinValue = text({ ...pin, revoked: true });
  const frame = {
    pinKey,
    oldPin: snapshot.pin,
    pinValue,
    userKey,
    userValue: snapshot.userControl,
    groupKey: refreshGroupKey(g.id),
    groupValue,
    rootKey,
    rootValue,
    refKey,
    reference,
    owner,
    owned,
    authorityRows: a.markerRows,
    grantKey: key,
    rotationKey: "rotation:" + key,
    now: Math.floor(Date.now() / 1000),
    tombMetadata: text({
      v: 1,
      family: "refresh-invalidation-fence",
      userId,
      grantId,
    }),
  };
  const f = (name: string) => "json_extract(?1,'$." + name + "')";
  const exact = (key: string, value: string) =>
    "exists(select 1 from settings where key=" +
    f(key) +
    " and value=" +
    f(value) +
    ")";
  const markers = ["backfilled", "off", "copy", "state"]
    .map(
      (name, i) =>
        "(select value from settings where key='" +
        [
          "oauth_store_backfilled",
          "oauth_kv_writes_off_since",
          "oauth_store_copy_gen",
          "oauth_store_authority_state",
        ][i] +
        "') is " +
        f("authorityRows." + name),
    )
    .join(" and ");
  const guard =
    markers +
    " and " +
    exact("pinKey", "oldPin") +
    " and " +
    exact("groupKey", "groupValue") +
    " and " +
    exact("userKey", "userValue");
  const assert = (condition: string) =>
    "select json(case when " + condition + " then 'true' else '!' end)";
  const sql = [
    assert(
      guard +
        " and not exists(select 1 from settings where key=" +
        f("rootKey") +
        ")",
    ),
    "insert into settings(key,value) values (" +
      f("rootKey") +
      "," +
      f("rootValue") +
      ")",
    "insert into settings(key,value) values (" +
      f("refKey") +
      "," +
      f("reference") +
      ")",
    "update settings set value=" +
      f("pinValue") +
      " where key=" +
      f("pinKey") +
      " and value=" +
      f("oldPin"),
    "insert into oauth_kv(key,value,expires_at,metadata) select value,'',-max(1," +
      f("now") +
      ")," +
      f("tombMetadata") +
      " from json_each(json_array(" +
      f("grantKey") +
      "," +
      f("rotationKey") +
      ")) where true" +
      " on conflict(key) do update set value='',expires_at=excluded.expires_at,metadata=excluded.metadata",
    "update settings set value=json_set(value,'$.phase','closing','$.closer'," +
      f("owner") +
      ",'$.closingPurpose','refresh-invalidation')" +
      " where key=" +
      f("userKey") +
      " and value=" +
      f("userValue") +
      " and " +
      f("owned") +
      "=1",
    assert(
      exact("rootKey", "rootValue") +
        " and " +
        exact("refKey", "reference") +
        " and " +
        exact("pinKey", "pinValue") +
        " and not exists(select 1 from oauth_kv where key in (" +
        f("grantKey") +
        "," +
        f("rotationKey") +
        ") and (expires_at is null or expires_at>=0))",
    ),
  ];
  await env.DB.batch(sql.map((s) => env.DB.prepare(s).bind(text(frame))));
  let ended = false;
  const finish = async (physical: "settled" | "unknown") => {
    if (ended) throw fail();
    ended = true;
    const next = text({ ...root, physical });
    const out = await env.DB.prepare(
      "update settings set value=? where key=? and value=? and exists(select 1 from settings where key=? and value=?)",
    )
      .bind(next, rootKey, rootValue, refKey, reference)
      .run();
    if (out.meta.changes !== 1) throw fail();
  };
  return {
    owner,
    group: g,
    rootKey,
    rootValue,
    reference: { key: refKey, value: reference },
    completed: () => finish("settled"),
    failed: () => finish("unknown"),
  };
}

/** Invoked only after exact D; never waits on or fabricates original proof.
 * Reopens only this invalidator's own user closer, preserving other parents.
 */
export async function releaseRefreshInvalidation(
  env: { DB: D1Database },
  groupValue: string,
  ref: Row,
) {
  const g = parseRefreshGroup(groupValue),
    r = JSON.parse(ref.value);
  if (
    g.phase !== "drained" ||
    !g.seal ||
    Object.keys(r).sort().join(",") !== "invalidation,kind,owner,sealId,v" ||
    r.v !== 1 ||
    r.kind !== "invalidation" ||
    r.owner !== g.id ||
    r.sealId !== g.seal.id ||
    typeof r.invalidation !== "string" ||
    !id(r.invalidation) ||
    ref.key !==
      "oauth:refresh-group-ref:" + g.id + ":invalidation:" + r.invalidation
  )
    throw fail();
  const key = "oauth:refresh-invalidation:" + r.invalidation;
  const snapshot = await env.DB.prepare(
    "select (select value from settings where key=?1) as root,(select value from settings where key=?2) as writer",
  )
    .bind(key, "oauth:writer:" + r.invalidation)
    .first<{ root: string | null; writer: string | null }>();
  if (!snapshot?.root) throw fail();
  const row = snapshot.root;
  const root = parseRefreshInvalidation(key, row, g);
  if (root.physical !== "settled") return false;
  let sdkRef: { key: string; value: string } | undefined;
  if (root.originalSDK !== undefined) {
    if (!snapshot.writer) return false;
    const w = JSON.parse(snapshot.writer);
    if (
      w.owner !== root.originalSDK ||
      w.userId !== g.userId ||
      w.grantId !== g.grantId ||
      w.negative?.invalidation !== root.originalSDK ||
      w.lifetimeSettled !== true ||
      !(
        w.phase === "committed" ||
        (w.phase === "interrupted" &&
          w.recovery?.complete === true &&
          w.recovery.count === w.count &&
          w.recovery.checked === w.count)
      )
    )
      return false;
    sdkRef = {
      key: "oauth:writer-ref:" + w.owner + ":negative-invalidation",
      value: text({
        v: 1,
        owner: w.owner,
        kind: "negative-invalidation",
        invalidation: root.originalSDK,
      }),
    };
  }

  const guard =
    "exists(select 1 from settings where key=? and value=?) and exists(select 1 from settings where key=? and value=?)" +
    " and exists(select 1 from settings where key=? and value=?)" +
    " and exists(select 1 from settings where key=? and value=?)";
  const args = [
    key,
    row,
    refreshGroupKey(g.id),
    groupValue,
    ref.key,
    ref.value,
    "oauth:refresh-seal:" + g.id,
    text(g.seal),
  ];
  const out = await env.DB.batch([
    ...(sdkRef
      ? [
          env.DB.prepare(
            "delete from settings where key=? and value=? and " +
              guard +
              " and exists(select 1 from settings where key=? and value=?)",
          ).bind(
            sdkRef.key,
            sdkRef.value,
            ...args,
            "oauth:writer:" + root.originalSDK,
            snapshot.writer,
          ),
          env.DB.prepare(
            "select json(case when changes()=1 then 'true' else '!' end)",
          ),
        ]
      : []),
    env.DB.prepare(
      "update settings set value=json_remove(json_set(value,'$.phase','open'),'$.closer','$.closingPurpose')" +
        " where key=? and json_extract(value,'$.generation')=? and json_extract(value,'$.phase')='closing'" +
        " and json_extract(value,'$.closer')=? and json_extract(value,'$.closingPurpose')='refresh-invalidation'" +
        " and json_type(value,'$.producer') is null and " +
        guard,
    ).bind(g.userControl, g.userGeneration, root.owner, ...args),
    env.DB.prepare(
      "delete from settings where key=? and value=? and " +
        guard +
        " and not exists(select 1 from settings where key=? and (json_extract(value,'$.closer')=? or json_extract(value,'$.producer')=?))",
    ).bind(ref.key, ref.value, ...args, g.userControl, root.owner, g.id),
    env.DB.prepare(
      "delete from settings where key=? and value=? and changes()=1 and not exists(select 1 from settings where key=?)",
    ).bind(key, row, ref.key),
  ]);
  return out[out.length - 1]?.meta.changes === 1;
}

export function parseRefreshInvalidation(
  key: string,
  value: string,
  g: ReturnType<typeof parseRefreshGroup>,
) {
  const root = JSON.parse(value);
  if (
    Object.keys(root).sort().join(",") !==
      (root.originalSDK === undefined
        ? "authority,clientGeneration,controlOwned,family,grantId,group,owner,phase,physical,sealId,userGeneration,userId,v"
        : "authority,clientGeneration,controlOwned,family,grantId,group,originalSDK,owner,phase,physical,sealId,userGeneration,userId,v") ||
    (root.originalSDK !== undefined && root.originalSDK !== root.owner) ||
    root.v !== 1 ||
    root.family !== "refresh-invalidation" ||
    typeof root.owner !== "string" ||
    !id(root.owner) ||
    key !== "oauth:refresh-invalidation:" + root.owner ||
    root.group !== g.id ||
    root.sealId !== g.id ||
    root.userId !== g.userId ||
    root.grantId !== g.grantId ||
    root.authority !== g.authority ||
    root.userGeneration !== g.userGeneration ||
    root.clientGeneration !== g.clientGeneration ||
    root.phase !== "invalidating" ||
    typeof root.controlOwned !== "boolean" ||
    !["pending", "settled", "unknown"].includes(root.physical)
  )
    throw fail();
  return root;
}
