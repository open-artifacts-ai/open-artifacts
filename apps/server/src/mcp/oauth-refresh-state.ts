import { z } from "zod";

// Internal closed refresh-group representation shared by the private canonical
// SDK lifecycle and its owned maintenance consumers, never a public SQL surface.
const id = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
const hash = z.string().regex(/^[a-f0-9]{64}$/);
const integer = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const row = z.strictObject({ key: z.string().min(1), value: z.string() });
const association = z.strictObject({
  key: z.string().min(1),
  sequence: integer.min(1),
});
const scope = {
  userId: id,
  clientId: z.string().min(1),
  grantId: id,
  userGeneration: id,
  clientGeneration: id,
  authority: z.string().min(1),
  policyStamp: z.string().min(1),
  clientDigest: hash,
  grantPolicyDigest: hash,
};
const scopeSchema = z.strictObject(scope);
export type RefreshScope = z.infer<typeof scopeSchema>;
export const parseRefreshScope = (value: unknown): RefreshScope =>
  scopeSchema.parse(value);
const summarySchema = z.strictObject({
  allocated: integer,
  live: integer,
  finished: integer,
  finishHead: z.string().min(1).nullable(),
  checked: integer,
  checkedHash: hash,
});
const sealSchema = z.strictObject({
  id,
  through: integer,
  reason: z.enum(["quiescent", "invalidation", "exclusive-contender"]),
  initialSummary: summarySchema,
});
const successor = z
  .strictObject({ group: id, cutover: z.string().min(1) })
  .nullable();
const groupSchema = z.strictObject({
  ...scope,
  v: z.literal(1),
  family: z.literal("refresh-group"),
  id,
  userControl: z.string().min(1),
  clientControl: z.string().min(1),
  predecessor: successor,
  summary: summarySchema,
  gcThrough: integer,
  gc: z.strictObject({
    phase: z.enum(["members", "finish-links"]),
    after: z.string(),
    removed: integer,
  }),
  phase: z.enum(["open", "sealed", "drained"]),
  seal: sealSchema.nullable(),
  drained: z
    .strictObject({ sealId: id, through: integer, checkedHash: hash })
    .nullable(),
  successor,
});
export type RefreshGroup = z.infer<typeof groupSchema>;
export const REFRESH_CHECKED_GENESIS = "0".repeat(64);
export const refreshGroupKey = (group: string) =>
  `oauth:refresh-group:${id.parse(group)}`;
export const refreshMemberKey = (group: string, ordinal: number) =>
  `oauth:refresh-member:${id.parse(group)}:${integer.min(1).parse(ordinal).toString().padStart(16, "0")}`;
export const refreshFinishKey = (group: string, sequence: number) =>
  `oauth:refresh-finish:${id.parse(group)}:${integer.min(1).parse(sequence).toString().padStart(16, "0")}`;

function validSummary(s: z.infer<typeof summarySchema>): boolean {
  return (
    s.live + s.finished === s.allocated &&
    s.checked <= s.finished &&
    (s.finished === 0 ? s.finishHead === null : s.finishHead !== null) &&
    (s.checked !== 0 || s.checkedHash === REFRESH_CHECKED_GENESIS)
  );
}

export function parseRefreshGroup(value: string): RefreshGroup {
  const g = groupSchema.parse(JSON.parse(value));
  const s = g.summary;
  if (
    !validSummary(s) ||
    g.gcThrough > s.checked ||
    g.gc.removed > (g.gc.phase === "members" ? s.allocated : s.finished) ||
    g.gc.after !==
      (g.gc.removed === 0
        ? ""
        : g.gc.phase === "members"
          ? refreshMemberKey(g.id, g.gc.removed)
          : refreshFinishKey(g.id, g.gc.removed)) ||
    g.userControl !== `oauth:control:user:${encodeURIComponent(g.userId)}` ||
    g.clientControl !==
      `oauth:control:client:${encodeURIComponent(g.clientId)}` ||
    (s.finishHead !== null &&
      s.finishHead !== refreshFinishKey(g.id, s.finished))
  )
    throw new TypeError("invalid_refresh_group");
  if (g.phase === "open") {
    if (g.seal !== null || g.drained !== null || g.successor !== null)
      throw new TypeError("invalid_open_refresh_group");
  } else {
    const seal = g.seal;
    if (
      !seal ||
      !validSummary(seal.initialSummary) ||
      seal.through !== s.allocated ||
      seal.initialSummary.allocated !== seal.through ||
      seal.initialSummary.checked > s.checked
    )
      throw new TypeError("invalid_refresh_seal");
    if (
      seal.reason === "quiescent" &&
      (s.live !== 0 ||
        s.finished !== s.allocated ||
        seal.initialSummary.live !== 0 ||
        seal.initialSummary.finished !== s.finished ||
        seal.initialSummary.finishHead !== s.finishHead)
    )
      throw new TypeError("invalid_quiescent_refresh_seal");
    if (
      g.phase === "sealed"
        ? g.drained !== null
        : !g.drained ||
          s.checked !== seal.through ||
          g.drained.sealId !== seal.id ||
          g.drained.through !== seal.through ||
          g.drained.checkedHash !== s.checkedHash
    )
      throw new TypeError("invalid_refresh_drained_certificate");
  }
  return g;
}

const memberBase = {
  v: z.literal(1),
  family: z.literal("refresh-member"),
  group: id,
  ordinal: integer.min(1),
  owner: id,
  scope: z.strictObject(scope),
  admissionDigest: hash,
  parentId: id,
  successorId: id,
  root: z.string().min(1),
  requestRef: z.string().min(1),
  groupRef: z.string().min(1),
  finish: association.nullable(),
};
const memberSchema = z.discriminatedUnion("phase", [
  z.strictObject({
    ...memberBase,
    phase: z.literal("joined"),
    proof: z.null(),
  }),
  z.strictObject({
    ...memberBase,
    phase: z.literal("verifying"),
    proof: z.null(),
    finish: association,
    progress: z.strictObject({
      nextEffect: integer,
      effectsHash: hash,
      terminal: row,
      finish: row,
    }),
  }),
  z.strictObject({
    ...memberBase,
    phase: z.literal("checked"),
    finish: association,
    proof: z.strictObject({
      terminal: row,
      effects: integer,
      effectsHash: hash,
      finish: row,
      previousCheckedHash: hash,
      checkedHash: hash,
    }),
  }),
  z.strictObject({
    ...memberBase,
    phase: z.literal("collecting"),
    finish: association,
    proof: z.strictObject({
      terminal: row,
      effects: integer,
      effectsHash: hash,
      finish: row,
      previousCheckedHash: hash,
      checkedHash: hash,
    }),
  }),
  z.strictObject({
    ...memberBase,
    phase: z.literal("collected"),
    finish: association,
    proof: z.strictObject({
      checkedHash: hash,
      sealId: id,
      terminal: row,
      finish: row,
    }),
  }),
]);
export type RefreshMember = z.infer<typeof memberSchema>;
export function parseRefreshMember(value: string): RefreshMember {
  const m = memberSchema.parse(JSON.parse(value));
  if (
    m.root !== `oauth:writer:${m.owner}` ||
    m.requestRef !== `oauth:writer-ref:${m.owner}:request` ||
    m.groupRef !== `oauth:writer-ref:${m.owner}:refresh:${m.group}` ||
    (m.finish !== null &&
      m.finish.key !== refreshFinishKey(m.group, m.finish.sequence))
  )
    throw new TypeError("invalid_refresh_member");
  return m;
}

const finishSchema = z.strictObject({
  v: z.literal(1),
  family: z.literal("refresh-finish"),
  group: id,
  sequence: integer.min(1),
  previous: z.string().nullable(),
  member: z.string(),
  owner: id,
  ordinal: integer.min(1),
  terminal: row,
});
export function parseRefreshFinish(key: string, value: string) {
  const link = finishSchema.parse(JSON.parse(value));
  if (
    key !== refreshFinishKey(link.group, link.sequence) ||
    link.member !== refreshMemberKey(link.group, link.ordinal) ||
    link.terminal.key !== "oauth:writer:" + link.owner ||
    link.previous !==
      (link.sequence === 1
        ? null
        : refreshFinishKey(link.group, link.sequence - 1))
  )
    throw new TypeError("invalid_refresh_finish");
  const root = parseRefreshWriter(link.terminal.value);
  if (
    root.owner !== link.owner ||
    root.refresh.group !== link.group ||
    root.refresh.ordinal !== link.ordinal ||
    root.refresh.finish?.key !== key ||
    root.refresh.finish.sequence !== link.sequence ||
    root.lifetimeSettled !== true ||
    !["committed", "aborted", "interrupted"].includes(root.phase)
  )
    throw new TypeError("invalid_refresh_finish_root");
  return link;
}
export const refreshScopeOf = (g: RefreshGroup): RefreshScope => ({
  userId: g.userId,
  clientId: g.clientId,
  grantId: g.grantId,
  userGeneration: g.userGeneration,
  clientGeneration: g.clientGeneration,
  authority: g.authority,
  policyStamp: g.policyStamp,
  clientDigest: g.clientDigest,
  grantPolicyDigest: g.grantPolicyDigest,
});

const refreshFields = z.strictObject({
  group: id,
  ordinal: integer.min(1),
  parentId: id,
  successorId: id,
  clientDigest: hash,
  grantPolicyDigest: hash,
  finish: association.nullable(),
});
const writerSchema = z.strictObject({
  v: z.literal(1),
  owner: id,
  kind: z.literal("refresh"),
  clientId: z.string().min(1),
  userId: id,
  grantId: id,
  authority: z.string().min(1),
  userGeneration: id,
  clientGeneration: id,
  digest: hash,
  phase: z.enum(["writing", "committed", "aborted", "unknown", "interrupted"]),
  count: integer,
  lifetimeSettled: z.literal(true).optional(),
  claim: id.optional(),
  recovery: z
    .strictObject({
      v: z.literal(1),
      count: integer,
      checked: integer,
      hash: hash.optional(),
      complete: z.literal(true).optional(),
    })
    .optional(),
  gc: z.strictObject({ v: z.literal(1), removed: integer }).optional(),
  refresh: refreshFields,
});
export type RefreshWriter = z.infer<typeof writerSchema>;
export function parseRefreshWriter(value: string): RefreshWriter {
  const r = writerSchema.parse(JSON.parse(value));
  if (
    (r.gc?.removed ?? 0) > r.count ||
    (r.recovery &&
      (r.recovery.count !== r.count || r.recovery.checked > r.count)) ||
    (r.refresh.finish &&
      r.refresh.finish.key !==
        refreshFinishKey(r.refresh.group, r.refresh.finish.sequence))
  )
    throw new TypeError("invalid_refresh_writer");
  return r;
}

// D1 limits expression depth. These are fixed internal conjunctions: balance
// their top-level AND tree without dropping a term or splitting BETWEEN/quotes.
// This is not a parser or execution surface for caller-provided SQL.
function balancedConjunction(sql: string): string {
  const terms: string[] = [];
  let depth = 0;
  let start = 0;
  let between = false;
  for (let i = 0; i < sql.length; i++) {
    const char = sql[i];
    if (char === "'") {
      for (i++; i < sql.length; i++) {
        if (sql[i] !== "'") continue;
        if (sql[i + 1] === "'") i++;
        else break;
      }
    } else if (char === "(") depth++;
    else if (char === ")") depth--;
    else if (depth === 0 && char && /[A-Za-z_]/.test(char)) {
      const wordStart = i;
      while (i + 1 < sql.length && /[A-Za-z_]/.test(sql[i + 1] ?? "")) i++;
      const word = sql.slice(wordStart, i + 1).toUpperCase();
      if (word === "BETWEEN") between = true;
      else if (word === "AND") {
        if (between) between = false;
        else {
          terms.push(sql.slice(start, wordStart).trim());
          start = i + 1;
        }
      } else if (word === "OR") throw new TypeError("not_a_fixed_conjunction");
    }
  }
  terms.push(sql.slice(start).trim());
  const join = (low: number, high: number): string => {
    if (high - low === 1) return `(${terms[low]})`;
    const middle = low + Math.floor((high - low) / 2);
    return `(${join(low, middle)} and ${join(middle, high)})`;
  };
  return join(0, terms.length);
}

/** Balance boolean trees in fixed internal SQL only. SQL clause/CASE/OR/comma
 * boundaries and BETWEEN's first AND are retained verbatim; operand order and
 * every token except grouping parentheses remain unchanged. No caller SQL is
 * admitted here. This changes neither the statement count nor its predicates. */
export function balanceFixedRefreshSQL(sql: string): string {
  const tokens =
    sql.match(/'(?:''|[^'])*'|[A-Za-z_][A-Za-z_0-9]*|[(),]|[^A-Za-z_'(),]+/g) ??
    [];
  let at = 0;
  const boundaries = new Set([
    "SELECT",
    "FROM",
    "WHERE",
    "JOIN",
    "ON",
    "WHEN",
    "THEN",
    "ELSE",
    "END",
    "CASE",
    "OR",
    "SET",
    "VALUES",
    "RETURNING",
    "ORDER",
    "GROUP",
    "HAVING",
    "LIMIT",
    "UNION",
    "AS",
    "BY",
    "UPDATE",
    "INSERT",
    "DELETE",
    "CONFLICT",
    "DO",
    "WITH",
    "MATERIALIZED",
    "INTO",
    ",",
  ]);
  const balanced = (terms: string[], low = 0, high = terms.length): string => {
    if (high - low === 1) return terms[low] ?? "";
    const mid = low + Math.floor((high - low) / 2);
    return `(${balanced(terms, low, mid)} and ${balanced(terms, mid, high)})`;
  };
  const level = (): string => {
    let result = "";
    let region = "";
    let terms: string[] = [];
    let between = false;
    const flush = () => {
      terms.push(region);
      result += terms.length === 1 ? region : balanced(terms);
      region = "";
      terms = [];
      between = false;
    };
    while (at < tokens.length) {
      const token = tokens[at++] ?? "";
      if (token === ")") {
        flush();
        return result + ")";
      }
      if (token === "(") {
        region += "(" + level();
        continue;
      }
      const word = token.toUpperCase();
      if (word === "BETWEEN") between = true;
      if (word === "AND") {
        if (between) between = false;
        else {
          terms.push(region);
          region = "";
          continue;
        }
      }
      if (boundaries.has(word)) {
        flush();
        result += token;
      } else region += token;
    }
    flush();
    return result;
  };
  return level();
}

// Both C and AR must use this SAME current-state predicate. Its alias and frame
// expressions are fixed internal source fragments, never caller SQL.
export function quiescentCurrentSQL(): string {
  const x = (path: string) => `json_extract(g.value,'$.${path}')`;
  const t = (path: string) => `json_type(g.value,'$.${path}')`;
  const canonical = (expr: string) =>
    `typeof(${expr})='text' and length(${expr}) between 1 and 128 and ${expr} not glob '*[^A-Za-z0-9_-]*'`;
  const digest = (expr: string) =>
    `typeof(${expr})='text' and length(${expr})=64 and ${expr} not glob '*[^a-f0-9]*'`;
  const n = (path: string) =>
    `${t(path)}='integer' and ${x(path)} between 0 and 9007199254740991`;
  const closed = (expr: string, keys: readonly string[]) =>
    `(select count(*) from json_each(${expr}))=${keys.length} and not exists(select 1 from json_each(${expr}) where key not in (${keys.map((key) => `'${key}'`).join(",")}))`;
  const header = closed("g.value", [
    "userId",
    "clientId",
    "grantId",
    "userGeneration",
    "clientGeneration",
    "authority",
    "policyStamp",
    "clientDigest",
    "grantPolicyDigest",
    "v",
    "family",
    "id",
    "userControl",
    "clientControl",
    "predecessor",
    "summary",
    "gcThrough",
    "gc",
    "phase",
    "seal",
    "drained",
    "successor",
  ]);
  const scopeMatches = [
    "userId",
    "clientId",
    "grantId",
    "userGeneration",
    "clientGeneration",
    "authority",
    "policyStamp",
    "clientDigest",
    "grantPolicyDigest",
  ]
    .map((key) => `${x(key)}=json_extract(?1,'$.${key}')`)
    .join(" and ");
  const controls = ["user", "client"]
    .map(
      (kind) => `exists(select 1 from settings c
    where c.key=json_extract(?1,'$.${kind}Control') and c.key=${x(`${kind}Control`)}
    and json_valid(c.value) and json_extract(c.value,'$.v')=1
    and json_extract(c.value,'$.generation')=${x(`${kind}Generation`)}
    and json_extract(c.value,'$.phase')='open'
    and json_extract(c.value,'$.producer')=${x("id")}
    and json_extract(c.value,'$.producerKind')='refresh-group'
    and json_type(c.value,'$.closer') is null and json_type(c.value,'$.closingPurpose') is null)`,
    )
    .join(" and ");
  const head = `exists(select 1 from settings h join settings m
    on m.key=json_extract(h.value,'$.member')
    left join settings r on r.key=json_extract(h.value,'$.terminal.key')
    where h.key=${x("summary.finishHead")}
    and h.key='oauth:refresh-finish:'||${x("id")}||':'||printf('%016d',${x("summary.finished")})
    and json_valid(h.value) and json_extract(h.value,'$.v')=1
    and json_extract(h.value,'$.family')='refresh-finish'
    and json_extract(h.value,'$.group')=${x("id")}
    and json_extract(h.value,'$.sequence')=${x("summary.finished")}
    and json_type(h.value,'$.ordinal')='integer'
    and json_extract(h.value,'$.ordinal') between 1 and ${x("summary.allocated")}
    and m.key='oauth:refresh-member:'||${x("id")}||':'||printf('%016d',json_extract(h.value,'$.ordinal'))
    and json_extract(m.value,'$.owner')=json_extract(h.value,'$.owner')
    and json_extract(m.value,'$.group')=${x("id")}
    and json_extract(m.value,'$.ordinal')=json_extract(h.value,'$.ordinal')
    and json_extract(m.value,'$.finish.key')=h.key
    and json_extract(m.value,'$.finish.sequence')=json_extract(h.value,'$.sequence')
    and json_extract(h.value,'$.terminal.key')='oauth:writer:'||json_extract(h.value,'$.owner')
    and json_valid(json_extract(h.value,'$.terminal.value'))
    and json_extract(json_extract(h.value,'$.terminal.value'),'$.owner')=json_extract(h.value,'$.owner')
    and json_extract(json_extract(h.value,'$.terminal.value'),'$.phase') in ('committed','aborted','interrupted')
    and json_extract(json_extract(h.value,'$.terminal.value'),'$.lifetimeSettled')=1
    and json_extract(json_extract(h.value,'$.terminal.value'),'$.authority')=${x("authority")}
    and json_extract(json_extract(h.value,'$.terminal.value'),'$.userGeneration')=${x("userGeneration")}
    and json_extract(json_extract(h.value,'$.terminal.value'),'$.clientGeneration')=${x("clientGeneration")}
    and json_extract(json_extract(h.value,'$.terminal.value'),'$.refresh.group')=${x("id")}
    and json_extract(json_extract(h.value,'$.terminal.value'),'$.refresh.ordinal')=json_extract(h.value,'$.ordinal')
    and json_extract(json_extract(h.value,'$.terminal.value'),'$.refresh.finish.key')=h.key
    and json_extract(json_extract(h.value,'$.terminal.value'),'$.refresh.finish.sequence')=json_extract(h.value,'$.sequence')
    and (r.value=json_extract(h.value,'$.terminal.value') or
      (json_extract(m.value,'$.phase') in ('checked','collected')
       and json_extract(m.value,'$.proof.terminal')=json_extract(h.value,'$.terminal')
       and json_extract(m.value,'$.proof.finish.value')=h.value)))`;
  const checkedWitness = (which: "summary" | "seal.initialSummary") =>
    `((${x(`${which}.checked`)}=0 and ${x(`${which}.checkedHash`)}='${REFRESH_CHECKED_GENESIS}') or
      (${x(`${which}.checked`)}>0 and exists(select 1 from settings p
       where p.key='oauth:refresh-member:'||${x("id")}||':'||printf('%016d',${x(`${which}.checked`)})
       and json_extract(p.value,'$.group')=${x("id")}
       and json_extract(p.value,'$.ordinal')=${x(`${which}.checked`)}
       and json_extract(p.value,'$.phase') in ('checked','collected')
       and json_extract(p.value,'$.proof.checkedHash')=${x(`${which}.checkedHash`)})))`;
  return balancedConjunction(`json_valid(g.value) and ${x("v")}=1 and ${x("family")}='refresh-group'
    and ${header}
    and ${canonical(x("id"))} and g.key='oauth:refresh-group:'||${x("id")}
    and ${scopeMatches} and ${controls}
    and ${x("phase")} in ('sealed','drained')
    and ${closed(x("summary"), ["allocated", "live", "finished", "finishHead", "checked", "checkedHash"])}
    and ${closed(x("seal"), ["id", "through", "reason", "initialSummary"])}
    and ${closed(x("seal.initialSummary"), ["allocated", "live", "finished", "finishHead", "checked", "checkedHash"])}
    and ${closed(x("gc"), ["phase", "after", "removed"])}
    and ${x("gc.phase")} in ('members','finish-links','seal','root')
    and ${t("gc.after")}='text' and ${n("gc.removed")}
    and (${t("predecessor")}='null' or (${t("predecessor")}='object'
      and ${closed(x("predecessor"), ["group", "cutover"])}
      and ${canonical(x("predecessor.group"))}
      and ${x("predecessor.cutover")}='oauth:refresh-cutover:'||${x("predecessor.group")}||':'||${x("id")}))
    and ${t("txn")} is null and ${t("successor")}='null'
    and ${n("summary.allocated")} and ${n("summary.finished")} and ${n("summary.live")}
    and ${n("summary.checked")} and ${n("gcThrough")}
    and ${x("summary.live")}=0 and ${x("summary.finished")}=${x("summary.allocated")}
    and ${x("summary.checked")}<=${x("summary.finished")} and ${x("gcThrough")}<=${x("summary.checked")}
    and ${digest(x("summary.checkedHash"))}
    and ${canonical(x("seal.id"))} and ${x("seal.reason")}='quiescent'
    and ${n("seal.through")} and ${x("seal.through")}=${x("summary.allocated")}
    and ${n("seal.initialSummary.allocated")} and ${n("seal.initialSummary.finished")}
    and ${n("seal.initialSummary.live")} and ${n("seal.initialSummary.checked")}
    and ${x("seal.initialSummary.allocated")}=${x("seal.through")}
    and ${x("seal.initialSummary.finished")}=${x("summary.finished")}
    and ${x("seal.initialSummary.live")}=0
    and ${x("seal.initialSummary.checked")}<=${x("summary.checked")}
    and ${digest(x("seal.initialSummary.checkedHash"))}
    and ${x("seal.initialSummary.finishHead")} is ${x("summary.finishHead")}
    and exists(select 1 from settings s where s.key='oauth:refresh-seal:'||${x("id")} and s.value=${x("seal")})
    and ((${x("summary.allocated")}=0 and ${t("summary.finishHead")}='null'
          and ${x("summary.checked")}=0 and ${x("gcThrough")}=0)
         or (${x("summary.allocated")}>0 and ${head}))
    and ${checkedWitness("summary")} and ${checkedWitness("seal.initialSummary")}
    and ((${x("phase")}='sealed' and ${t("drained")}='null') or
      (${x("phase")}='drained' and ${x("summary.checked")}=${x("seal.through")}
       and ${closed(x("drained"), ["sealId", "through", "checkedHash"])}
       and ${x("drained.sealId")}=${x("seal.id")}
       and ${x("drained.through")}=${x("seal.through")}
       and ${x("drained.checkedHash")}=${x("summary.checkedHash")}))`);
}

/** C and AR share the same closed eligibility; these are not live entrypoints. */
export const refreshCutoverCurrentSQL = () =>
  `select g.key,g.value from settings g where g.key=json_extract(?1,'$.groupKey') and ${quiescentCurrentSQL()}`;
export const refreshAdmissionCutoverCurrentSQL = () =>
  `select g.key,g.value from settings c join settings g
   on g.key='oauth:refresh-group:'||json_extract(c.value,'$.producer')
   where c.key=json_extract(?1,'$.userControl') and ${quiescentCurrentSQL()}`;

/** AR reads the current OPEN row inside SQL too. P/GC never run on OPEN;
 * its checked/GC witnesses are therefore exactly their immutable genesis.
 * A finished head is an actual fixed root/member/FinishLink association.
 */
export function refreshOpenGroupSQL(): string {
  const keys = [
    "userId",
    "clientId",
    "grantId",
    "userGeneration",
    "clientGeneration",
    "authority",
    "policyStamp",
    "clientDigest",
    "grantPolicyDigest",
    "v",
    "family",
    "id",
    "userControl",
    "clientControl",
    "predecessor",
    "summary",
    "gcThrough",
    "gc",
    "phase",
    "seal",
    "drained",
    "successor",
  ];
  const exactKeys = (value: string, keys: string[]) =>
    "(select count(*) from json_each(" +
    value +
    "))=" +
    keys.length +
    " and not exists(select 1 from json_each(" +
    value +
    ") where key not in (" +
    keys.map((k) => "'" + k + "'").join(",") +
    "))";
  return balancedConjunction(
    "json_valid(g.value) and " +
      exactKeys("g.value", keys) +
      " and " +
      exactKeys("json_extract(g.value,'$.summary')", [
        "allocated",
        "live",
        "finished",
        "finishHead",
        "checked",
        "checkedHash",
      ]) +
      " and " +
      exactKeys("json_extract(g.value,'$.gc')", ["phase", "after", "removed"]) +
      " and json_extract(g.value,'$.phase')='open' and json_type(g.value,'$.seal')='null'" +
      " and json_type(g.value,'$.drained')='null' and json_type(g.value,'$.successor')='null'" +
      " and json_type(g.value,'$.summary.checked')='integer' and json_extract(g.value,'$.summary.checked')=0" +
      " and json_extract(g.value,'$.summary.checkedHash')='" +
      REFRESH_CHECKED_GENESIS +
      "'" +
      " and json_type(g.value,'$.gcThrough')='integer' and json_extract(g.value,'$.gcThrough')=0" +
      " and json_extract(g.value,'$.gc.phase')='members' and json_extract(g.value,'$.gc.after')=''" +
      " and json_type(g.value,'$.gc.removed')='integer' and json_extract(g.value,'$.gc.removed')=0" +
      " and (json_type(g.value,'$.predecessor')='null' or (" +
      exactKeys("json_extract(g.value,'$.predecessor')", ["group", "cutover"]) +
      " and json_type(g.value,'$.predecessor.group')='text' and length(json_extract(g.value,'$.predecessor.group')) between 1 and 128" +
      " and json_extract(g.value,'$.predecessor.group') not glob '*[^A-Za-z0-9_-]*'" +
      " and json_extract(g.value,'$.predecessor.cutover')='oauth:refresh-cutover:'||json_extract(g.value,'$.predecessor.group')||':'||json_extract(g.value,'$.id')))" +
      " and ((json_extract(g.value,'$.summary.finished')=0 and json_type(g.value,'$.summary.finishHead')='null') or" +
      " exists(select 1 from settings h join settings m on m.key=json_extract(h.value,'$.member')" +
      " join settings r on r.key=json_extract(h.value,'$.terminal.key')" +
      " where h.key=json_extract(g.value,'$.summary.finishHead')" +
      " and h.key='oauth:refresh-finish:'||json_extract(g.value,'$.id')||':'||printf('%016d',json_extract(g.value,'$.summary.finished'))" +
      " and json_extract(h.value,'$.v')=1 and json_extract(h.value,'$.family')='refresh-finish'" +
      " and json_extract(h.value,'$.group')=json_extract(g.value,'$.id')" +
      " and json_extract(h.value,'$.sequence')=json_extract(g.value,'$.summary.finished')" +
      " and json_extract(h.value,'$.terminal.value')=r.value and r.key='oauth:writer:'||json_extract(h.value,'$.owner')" +
      " and json_extract(r.value,'$.owner')=json_extract(m.value,'$.owner')" +
      " and json_extract(r.value,'$.owner')=json_extract(h.value,'$.owner')" +
      " and json_extract(r.value,'$.lifetimeSettled')=1 and json_extract(r.value,'$.phase') in ('committed','aborted','interrupted')" +
      " and json_extract(m.value,'$.group')=json_extract(g.value,'$.id')" +
      " and json_extract(m.value,'$.ordinal')=json_extract(h.value,'$.ordinal')" +
      " and m.key='oauth:refresh-member:'||json_extract(g.value,'$.id')||':'||printf('%016d',json_extract(h.value,'$.ordinal'))" +
      " and json_extract(m.value,'$.finish.key')=h.key and json_extract(m.value,'$.finish.sequence')=json_extract(h.value,'$.sequence')" +
      " and json_extract(r.value,'$.refresh.finish')=json_extract(m.value,'$.finish')))",
  );
}
