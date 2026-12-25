import { describe, expect, it } from "vitest";
import { check, type File, readsAll } from "./check-removals.ts";

// #5679: the guard follows SQL through the idioms the server uses to pass
// predicates around ({ sql, params } guards, helper parameters, tuples,
// facades), so a drop can be proven safe. Every accepted shape below is paired
// with the same shape naming the dropped column, which must still be refused.
const seed = {
  path: "0001_init.sql",
  text: `create table widgets(id integer, legacy integer);
         create table other(id integer);`,
};
const drop = {
  path: "0002_drop.sql",
  text: "alter table widgets drop column legacy;",
};
const file = (text: string, path = "query.ts"): File => ({ path, text });

function guard(tagCode: File[], targetCode: File[]) {
  return check({
    tag: "v1.0.0",
    target: "HEAD",
    tagMigrations: [seed],
    targetMigrations: [seed, drop],
    tagCode,
    targetCode,
  });
}

/** `$col` is `id` (safe) or `legacy` (the removed column). */
function pair(source: string, extra: File[] = []) {
  const safe = [file(source.replaceAll("$col", "id")), ...extra];
  const unsafe = [file(source.replaceAll("$col", "legacy")), ...extra];
  const extraSafe = extra.map((f) => ({
    ...f,
    text: f.text.replaceAll("$col", "id"),
  }));
  const extraUnsafe = extra.map((f) => ({
    ...f,
    text: f.text.replaceAll("$col", "legacy"),
  }));
  const good = [safe[0] as File, ...extraSafe];
  const bad = [unsafe[0] as File, ...extraUnsafe];
  expect(guard(good, good)).toEqual([]);
  for (const errors of [guard(bad, good), guard(good, bad)]) {
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain("widgets.legacy");
  }
}

const FRAG = `type Frag = { sql: string; params: unknown[] };
const isFrag = (v: unknown): v is Frag =>
  typeof v === "object" && v !== null && "sql" in v && "params" in v;
function q(strings: TemplateStringsArray, ...vals: unknown[]): Frag {
  let sql = strings[0] ?? "";
  const params: unknown[] = [];
  vals.forEach((v, i) => {
    if (isFrag(v)) {
      sql += v.sql;
      params.push(...v.params);
    } else {
      sql += "?";
      params.push(v);
    }
    sql += strings[i + 1] ?? "";
  });
  return { sql, params };
}
const raw = (sql: string): Frag => ({ sql, params: [] });
`;

describe("guards that return { sql, params }", () => {
  it("follows a property of a returned object", () => {
    pair(
      `const guard = (n: number) => ({ sql: "$col > ?", params: [n] });
       const g = guard(1);
       db.prepare(\`select id from widgets where \${g.sql}\`).bind(...g.params);`,
    );
  });

  it("follows an object chosen by a conditional, a spread and a missing member", () => {
    pair(
      `type G = { sql: string; params: unknown[]; beforeCommit?: () => void };
       const mk = (on: boolean, extra?: G): G =>
         on ? { sql: "$col > 0", params: [] } : { sql: "id > 0", params: [], ...(extra ? { beforeCommit: extra.beforeCommit } : {}) };
       const g = mk(Date.now() > 0);
       db.prepare(\`select id from widgets where \${g.sql}\`);`,
    );
  });

  it("follows an awaited async guard and an assigned variable", () => {
    pair(
      `async function mk() { return { sql: "$col is null", params: [] as unknown[] }; }
       async function run() {
         let g: { sql: string; params: unknown[] };
         try { g = await mk(); } catch { throw new Error("no"); }
         return db.prepare(\`select id from widgets where \${g.sql}\`);
       }
       run();`,
    );
  });

  it("follows a guard through optional parameters and absent options", () => {
    pair(
      `type G = { sql: string; params: unknown[] };
       function build(opts?: { guard?: G }) {
         const g = opts?.guard;
         return db.prepare(\`select id from widgets where 1\${g ? \` and (\${g.sql})\` : ""}\`);
       }
       build();
       build({ guard: { sql: "$col = 1", params: [] } });`,
    );
  });

  it("follows a guard that extends itself", () => {
    pair(
      `let cas: { before: [string, unknown[]] } | null = null;
       cas = { before: ["id > 0", []] };
       cas = { before: [(cas?.before[0] ?? "") + " and $col > 1", []] };
       const [before] = cas.before;
       db.prepare(\`select id from widgets where 1\${before}\`);`,
    );
  });
});

describe("a { sql, params } template tag", () => {
  it("binds values and inlines fragments", () => {
    pair(
      `${FRAG}
       const when = q\`$col > \${5}\`;
       const stmt = q\`select id from widgets where \${when} and id = \${"x"}\`;
       db.prepare(stmt.sql).bind(...stmt.params);`,
    );
  });

  it("inlines a fragment from raw() and from a helper", () => {
    pair(
      `${FRAG}
       const right = (n: number) => q\`$col >= \${n}\`;
       const stmt = q\`select id from widgets where \${right(2)} and \${raw("id > 0")}\`;
       db.prepare(stmt.sql);`,
    );
  });

  it("keeps an untyped substitution unresolved", () => {
    const code = [
      file(`${FRAG}
         export function run(db: any, x: any) {
           const stmt = q\`select id from widgets where \${x}\`;
           return db.prepare(stmt.sql);
         }`),
    ];
    expect(guard(code, code)).not.toEqual([]);
  });
});

describe("parameters and the calls that fill them", () => {
  it("reads a helper's parameter from every call", () => {
    pair(
      `const run = (where: string) => db.prepare(\`select id from widgets where \${where}\`);
       run("id = 1");
       run("$col = 2");`,
    );
  });

  it("reads a closure's parameter from the calls in its scope", () => {
    pair(
      `function patch(flag: boolean) {
         const sets: string[] = [];
         const set = (col: string) => { sets.push(col); };
         set("id = ?");
         if (flag) set("$col = ?");
         return db.prepare(\`update widgets set \${sets.join(", ")} where id = 1\`);
       }
       patch(true);`,
    );
  });

  it("does not trust a function that is used as a value", () => {
    const code = [
      file(`const run = (where: string) => db.prepare(\`select id from widgets where \${where}\`);
         run("id = 1");
         ["legacy = 1"].forEach(run);`),
    ];
    expect(guard(code, code)).not.toEqual([]);
  });

  it("does not trust an aliased function when the alias escapes", () => {
    const code = [
      file(`const build = (where: string) => \`select id from widgets where \${where}\`;
         const pick = build;
         db.prepare(pick("id = 1"));
         ["legacy = 1"].forEach(pick);`),
    ];
    expect(guard(code, code)).not.toEqual([]);
  });

  it("ignores unrelated property collisions for unexported helpers", () => {
    pair(
      `const raw = (sql: string) => ({ sql, params: [] as unknown[] });
       const stmt = { raw() { return []; } };
       void stmt.raw();
       const g = raw("$col > 0");
       db.prepare(\`select id from widgets where \${g.sql}\`);`,
    );
  });

  it("does not trust a function with a call it cannot see", () => {
    const code = [
      file(`export const run = (where: string) => db.prepare(\`select id from widgets where \${where}\`);
         const table = { run };
         table["r" + "un"]("legacy = 1");`),
    ];
    expect(guard(code, code)).not.toEqual([]);
  });

  it("follows arguments forwarded through a facade and a dynamic import", () => {
    pair(
      `export const run: typeof import("./impl.ts").run = async (...args) =>
         await (await import("./impl.ts")).run(...args);
       await run("id = 1");
       await run("$col = 2");`,
      [
        file(
          `export const run = async (where: string) =>
             db.prepare(\`select id from widgets where \${where}\`);`,
          "impl.ts",
        ),
      ],
    );
  });

  it("reads literal unions and numbers from their types", () => {
    const code = [
      file(`export function run(op: "<" | "<=", limit: number) {
         return db.prepare(\`select id from widgets where id \${op} ? limit \${limit}\`);
       }`),
    ];
    expect(guard(code, code)).toEqual([]);
  });
});

describe("tuples and string methods", () => {
  it("reads destructured pairs, also in a loop", () => {
    pair(
      `const pairs: [string, unknown][] = [["id = ?", 1], ["$col = ?", 2]];
       const parts: string[] = [];
       for (const [col] of pairs) parts.push(col);
       db.prepare(\`select id from widgets where \${parts.join(" and ")}\`);`,
    );
  });

  it("replaces and splits known templates", () => {
    pair(
      `const TPL = "{col} > 0 and id > 0";
       const fill = (tpl: string, slots: Record<string, string>) =>
         tpl.split(/\\{(\\w+)\\}/).map((p, i) => (i % 2 === 0 ? p : slots[p])).join("");
       const text = fill(TPL, { col: "$col" }).replaceAll("id", "id");
       db.prepare(\`select id from widgets where \${text}\`);`,
    );
  });
});

describe("Drizzle", () => {
  it("joins operator operands and accepts the query a builder generates", () => {
    const code = [
      file(`import { and, eq, sql } from "drizzle-orm";
         import { widgets } from "./schema.ts";
         const q = db.select({ id: widgets.id }).from(widgets).where(and(eq(widgets.id, 1))).toSQL();
         db.prepare(\`select count(*) from (\${q.sql})\`).bind(...q.params);
         db.run(sql\`select id from widgets where \${and(eq(widgets.id, 1))}\`);`),
      file(
        `import { integer, sqliteTable } from "drizzle-orm/sqlite-core";
         export const widgets = sqliteTable("widgets", { id: integer("id") });`,
        "schema.ts",
      ),
    ];
    expect(guard(code, code)).toEqual([]);
  });

  it("still refuses a raw fragment inside an operator", () => {
    pair(
      `import { and, sql } from "drizzle-orm";
       db.run(sql\`select id from widgets where \${and(sql\`$col > 0\`)}\`);`,
    );
  });
});

describe("fragments made elsewhere", () => {
  const widget = `type Guard = { sql: string; params: unknown[] };
    export const run = (db: any, g: Guard) =>
      db.prepare(\`select id from widgets where \${g.sql}\`).bind(...g.params);`;

  it("accepts a fragment typed { sql, params } when no SQL in the code names the column", () => {
    const code = [
      file(widget),
      file(`export const g = { sql: "id > 0", params: [] };`, "guard.ts"),
    ];
    expect(guard(code, code)).toEqual([]);
  });

  it("refuses it once some SQL text names the column", () => {
    for (const code of [
      [
        file(widget),
        file(`export const g = { sql: "legacy > 0", params: [] };`, "guard.ts"),
      ],
      [file(widget), file(`db.prepare("select legacy from other");`, "o.ts")],
    ]) {
      const errors = guard(code, code);
      expect(errors).toHaveLength(1);
      expect(errors[0]).toContain("SQL fragment made elsewhere");
    }
  });

  it("refuses it when a fragment's own text has an unknown part", () => {
    const code = [
      file(widget),
      file(
        `export const g = (name: any) => ({ sql: \`\${name} > 0\`, params: [] });`,
        "guard.ts",
      ),
    ];
    expect(guard(code, code)).not.toEqual([]);
  });

  it("does not taint fragment vocabulary from a frag tag's own return or a D1Database adapter", () => {
    const d1Adapter = `interface D1Database { prepare(sql: string): unknown; exec(sql: string): Promise<unknown>; }
      export function adapter(send: (q: { sql: string; params: unknown[] }[]) => Promise<unknown>): D1Database {
        function prepare(sql: string, params: unknown[] = []) {
          const query = { sql, params };
          return { run: () => send([query]) };
        }
        const db: D1Database = {
          prepare: (sql) => prepare(sql),
          async exec(sql) {
            return send(sql.trim().split("\\n").map((sql) => ({ sql, params: [] })));
          },
        };
        return db;
      }`;
    const safe = [
      file(widget),
      file(
        `${FRAG}\nexport const g = q\`id > \${1} and \${raw("id < 10")}\`;`,
        "guard.ts",
      ),
      file(d1Adapter, "d1.ts"),
    ];
    expect(guard(safe, safe)).toEqual([]);

    const unsafeTagEscape = [
      file(widget),
      file(
        `${FRAG}\nexport const g = q\`id > \${1} and \${raw("id < 10")}\`;\nexport const leak = q;`,
        "guard.ts",
      ),
    ];
    expect(guard(unsafeTagEscape, unsafeTagEscape)).not.toEqual([]);

    const unsafeAdapterLiteral = [
      file(widget),
      file(
        `${d1Adapter}\nexport const extra = { sql: "legacy > 0", params: [] };`,
        "d1.ts",
      ),
    ];
    expect(guard(unsafeAdapterLiteral, unsafeAdapterLiteral)).not.toEqual([]);
  });
});

describe("stars over derived tables", () => {
  it.each([
    ["select * from widgets", true],
    ["select w.* from widgets w", true],
    ["select * from (select * from widgets)", true],
    ["with c as (select w.* from widgets w) select * from c", true],
    ["select * from json_each(?)", true],
    ["select * from widgets, (select 1) d", true],
    ["insert into t values (1) returning *", true],
    ["select * from (select id from widgets) d", false],
    ["with c as (select id from widgets) select * from c", false],
    ["select d.* from (select id from widgets) d join widgets x on 1", false],
    ["select count(*) from widgets", false],
  ])("%s reads the columns of a base table: %s", (sql, reads) => {
    expect(readsAll(sql)).toBe(reads);
  });
});

describe("long statements", () => {
  it("are read in linear time", () => {
    const parts = Array.from(
      { length: 3000 },
      (_, i) => `"and id <> ${i}"`,
    ).join(", ");
    const code = [
      file(
        `const w = [${parts}].join(" "); db.prepare(\`select id from widgets where 1 \${w}\`);`,
      ),
    ];
    expect(guard(code, code)).toEqual([]);
  });
});
