import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import {
  check,
  type File,
  GUIDANCE,
  scan,
  statements,
} from "./check-removals.ts";

// #3720: SQLite is the oracle. Execute the actual statement (including an
// entire batch) on fresh, seeded databases, independently of the scanner.
const seed = {
  path: "0001_init.sql",
  text: `create table widgets(id integer, legacy integer);
         create table unrelated(legacy integer);
         insert into widgets values (1, 11);
         insert into unrelated values (99);`,
};
const drop = {
  path: "0002_drop.sql",
  text: "alter table widgets drop column legacy;",
};
const file = (text: string, path = "query.ts") => ({ path, text });

function sqlite(sql: string, after: boolean, batch = false) {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec(seed.text);
    if (after) db.exec(drop.text);
    if (batch) {
      db.exec("create table results(value);");
      db.exec(sql);
      return db.prepare("select * from results").all();
    }
    return db.prepare(sql).all();
  } finally {
    db.close();
  }
}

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

// A reader in either revision is sufficient. Keep the two-release control
// in both revisions to catch cross-statement and cross-file false positives.
function compare(unsafe: string, safe: string, extra: File[] = []) {
  const bad = [file(unsafe), ...extra];
  const good = [file(safe), ...extra];
  expect(guard(good, good)).toEqual([]);
  for (const [rev, errors] of [
    ["v1.0.0", guard(bad, good)],
    ["HEAD", guard(good, bad)],
  ] as const) {
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain("widgets.legacy");
    expect(errors[0]).toContain(`${rev}:query.ts:`);
    expect(errors[0]).toContain(GUIDANCE);
  }
}

const prepare = (sql: string) => `db.prepare(${JSON.stringify(sql)});`;
const exec = (sql: string) => `db.exec(${JSON.stringify(sql)});`;

describe("SQLite name resolution before a drop", () => {
  it.each([
    [
      "a scalar subquery",
      "select (select $col from widgets) as value from unrelated u",
    ],
    [
      "a single-quoted table",
      "select (select $col from 'widgets') as value from unrelated u",
    ],
    [
      "two nested scopes",
      "select (select (select $col from main.[widgets] w)) as value from unrelated u",
    ],
    [
      "an expression",
      "select (select coalesce($col, 0) from widgets w) as value from unrelated u",
    ],
    [
      "a CTE",
      "with outer_row as (select legacy from unrelated) select (select $col from widgets) as value from outer_row u",
    ],
  ])("%s can rebind without a prepare error", (_, sql) => {
    const bad = sql.replace("$col", '"legacy"');
    const good = sql.replace("$col", "u.legacy");
    expect(sqlite(bad, false)).toEqual([{ value: 11 }]);
    expect(sqlite(bad, true)).toEqual([{ value: 99 }]);
    expect(sqlite(good, false)).toEqual([{ value: 99 }]);
    expect(sqlite(good, true)).toEqual(sqlite(good, false));
    compare(prepare(bad), prepare(good));
  });

  it("detects a changed predicate even when the result column's origin is unchanged", () => {
    const sql = (col: string) =>
      `select u.legacy from unrelated u where exists
         (select 1 from widgets w where ${col} = 11 and w.id is not ?1)`;
    const bad = sql("legacy");
    const good = sql("u.legacy");
    expect(sqlite(bad, false)).toEqual([{ legacy: 99 }]);
    expect(sqlite(bad, true)).toEqual([]);
    expect(sqlite(good, false)).toEqual([]);
    expect(sqlite(good, true)).toEqual([]);
    compare(prepare(bad), prepare(good));
  });

  it.each([
    "select id as legacy from widgets",
    "select legacy from unrelated where exists (select 1 from widgets)",
    "select u.* from widgets w join unrelated u on w.id = 1",
    "with widgets as (select legacy from unrelated) select * from widgets",
    "select id from widgets where id is not :legacy",
  ])("accepts an unchanged result for %s", (sql) => {
    expect(sqlite(sql, true)).toEqual(sqlite(sql, false));
    const code = [file(prepare(sql))];
    expect(guard(code, code)).toEqual([]);
  });
});

describe("SQL assembled in TypeScript", () => {
  // For each pair, the SQL assembled by the program selects either legacy
  // (which stops preparing) or id (which still returns the same row).
  it.each([
    [
      "a top-level join",
      'db.prepare(["select", "$col", "from", "widgets"].join(" "));',
    ],
    [
      "a joined constant passed to exec",
      'const parts = ["select", "$col", "from", "widgets"]; const q = parts.join(" "); db.exec(q);',
    ],
    [
      "a spread",
      'const cols = ["$col"] as const; db.prepare(["select", ...cols, "from widgets"].join(" "));',
    ],
    [
      "a mapped projection",
      `const cols = ["$col"]; const select = cols.map(c => "w." + c).join(", "); db.prepare(\`select \${select} from widgets w\`);`,
    ],
    [
      "a mapped statement",
      'const parts = ["select", "$col", "from", "widgets"]; db.prepare(parts.map(x => x).join(" "));',
    ],
    [
      "Array.from",
      `const cols = Array.from(["$col"], c => "w." + c); db.prepare(\`select \${cols.join(",")} from widgets w\`);`,
    ],
    [
      "an appended part",
      'const parts = ["select"]; parts.push("$col", "from widgets"); db.prepare(parts.join(" "));',
    ],
    [
      "concatenated fragments",
      'db.prepare("select ".concat("$col", " from widgets"));',
    ],
    [
      "a string accumulator",
      'let query = "select "; query += "$col"; query += " from widgets"; db.prepare(query);',
    ],
    [
      "a returning helper",
      `const build = (col: string) => \`select \${col} from widgets\`; db.prepare(build("$col"));`,
    ],
    [
      "a helper with a local constant",
      'function build(col: string) { const cols = [col]; return ["select", ...cols, "from widgets"].join(" "); } db.prepare(build("$col"));',
    ],
    [
      "an array passed to a helper",
      'const build = (parts) => parts.join(" "); db.prepare(build(["select", "$col", "from widgets"]));',
    ],
    [
      "an array returned by a helper",
      'const parts = col => ["select", col, "from widgets"]; db.exec(parts("$col").join(" "));',
    ],
    [
      "an array mapped inside a helper",
      `const qualify = cols => cols.map(c => "w." + c); db.exec(\`select \${qualify(["$col"]).join(",")} from widgets w\`);`,
    ],
    [
      "a reduction over fragments",
      'const parts = ["select", " $col", " from widgets"]; db.prepare(parts.reduce((acc, p) => acc + p, ""));',
    ],
    [
      "a local query in a helper body",
      `function read(c) { const q = \`select \${c} from widgets\`; db.exec(q); } read("$col");`,
    ],
    [
      "a local prepared statement helper",
      `const pick = (db, c) => db.prepare(\`select \${c} from widgets\`); pick(db, "$col");`,
    ],
    [
      "an alias of a helper",
      `const build = c => \`select \${c} from widgets\`; const pick = build; db.prepare(pick("$col"));`,
    ],
    [
      "an assignment to an uninitialized local",
      `let col; col = "$col"; db.prepare(\`select \${col} from widgets\`);`,
    ],
    [
      "properties of a fragment object",
      'const parts = {s: "select", c: "$col", f: "from widgets"}; db.prepare([parts.s, parts.c, parts.f].join(" "));',
    ],
    [
      "a split keyword",
      `const verb = ["SEL", "ECT"].join(""); db.prepare(\`\${verb} $col from widgets\`);`,
    ],
    [
      "a Drizzle raw fragment",
      `const part = sql.raw("$col"); const q = sql\`select \${part} from widgets\`;`,
    ],
    [
      "a Drizzle fragment passed to a helper",
      `const pick = part => sql\`select \${part} from widgets\`; db.all(pick(sql.raw("$col")));`,
    ],
    [
      "a mapped Drizzle identifier",
      `const pick = c => sql\`select \${sql.join([c].map(v => sql.identifier(v)), sql\`,\`)} from widgets\`; db.all(pick("$col"));`,
    ],
    [
      "Drizzle identifiers",
      `const q = sql\`select \${sql.identifier("$col")} from widgets\`;`,
    ],
    [
      "Drizzle joined fragments",
      `const parts = [sql.raw("select"), sql.identifier("$col"), sql\`from widgets\`]; const q = sql.join(parts, sql\` \`);`,
    ],
    [
      "a shadowed local",
      `const col = "legacy"; function read() { const col = "$col"; return db.prepare(\`select \${col} from widgets\`); }`,
    ],
    [
      "a named map callback",
      `const qualify = (c: string) => \`w.\${c}\`; db.prepare("select " + ["$col"].map(qualify).join(",") + " from widgets w");`,
    ],
    [
      "a quoted identifier helper",
      `const quote = (id: string) => \`"\${id.replaceAll('"', '""')}"\`; db.prepare(\`select \${quote("$col")} from widgets\`);`,
    ],
    [
      "a constant loop",
      `for (const column of ["$col"]) db.prepare(\`select \${column} from widgets\`);`,
    ],
    [
      "array concatenation",
      'const prefix = ["select"]; db.prepare(prefix.concat(["$col"], "from widgets").join(" "));',
    ],
    [
      "implicit array stringification",
      `const cols = ["$col"]; db.prepare(\`select \${cols.map(c => "w." + c)} from widgets w\`);`,
    ],
    [
      "a filtered list of fragments",
      'const parts = ["select", "$col", "from widgets"]; db.prepare(parts.filter(Boolean).join(" "));',
    ],
  ])("resolves %s", (_, source) => {
    // Execute the actual composed text. A failure caused only by a hole
    // would otherwise look just like detecting the real removed column.
    const sql = (code: string) => {
      const statement = scan(file(code)).sql.find(
        (q) => q.resolved && q.ids.has("widgets"),
      );
      expect(statement?.resolved).toBeTruthy();
      return statement?.resolved ?? "";
    };
    const bad = source.replace("$col", "legacy");
    const good = source.replace("$col", "id");
    expect(sqlite(sql(bad), false)).toEqual([{ legacy: 11 }]);
    expect(() => sqlite(sql(bad), true)).toThrow(/no such column/);
    expect(sqlite(sql(good), false)).toEqual([{ id: 1 }]);
    expect(sqlite(sql(good), true)).toEqual([{ id: 1 }]);
    compare(bad, good);
  });

  it("includes columns appended after an array initializer", () => {
    const query = (col: string) =>
      `const cols = ["id"]; cols.push("${col}"); db.prepare("select " + cols.join(", ") + " from widgets");`;
    compare(query("legacy"), query("id"));
  });

  it.each([
    [
      "an indexed write",
      'const a = ["select", "id", "from widgets"]; a[1] = "$col"; db.prepare(a.join(" "));',
    ],
    [
      "a write through an array alias",
      `const fields = ["id"]; const other = fields; other.push("$col"); db.prepare(\`select \${fields.join(",")} from widgets\`);`,
    ],
    [
      "a read through an array alias",
      `const fields = ["id"]; const other = fields; fields.push("$col"); db.prepare(\`select \${other.join(",")} from widgets\`);`,
    ],
    [
      "an optional spread",
      `const extra = ["$col"]; const cols = ["id", ...(flag ? extra : [])]; db.prepare(\`select \${cols.join(",")} from widgets\`);`,
    ],
    [
      "generated indexes",
      `const cols = ["id", "$col"]; const pick = Array.from({length: 2}, (_, i) => cols[i]); db.prepare(\`select \${pick.join(",")} from widgets\`);`,
    ],
    [
      "independent arrays in a conditional",
      'const q = flag ? ["select", "$col", "from widgets"] : ["select", "legacy", "from unrelated"]; db.prepare(q.join(" "));',
    ],
    [
      "an appended predicate",
      'let q = "select id from widgets"; q += " where $col = 1"; db.prepare(q);',
    ],
    [
      "a batch containing a SQL-looking string value",
      `db.exec(["select '", "select legacy from widgets", "';select $col from widgets"].join(""));`,
    ],
    [
      "a batch joined from a named array with SQL inside a comment",
      'const parts = ["select 1 /*", "select legacy from widgets", "*/; select $col from widgets"]; db.exec(parts.join(""));',
    ],
  ])("checks %s without rejecting the retained column", (_, source) => {
    const bad = source.replace("$col", "legacy");
    const good = source.replace("$col", "id");
    const sql = (code: string) =>
      scan(file(code))
        .sql.filter((q) => q.resolved && q.ids.has("widgets"))
        .map((q) => q.resolved)
        .join(";");
    expect(() => sqlite(sql(bad), false, true)).not.toThrow();
    expect(() => sqlite(sql(bad), true, true)).toThrow(/no such column/);
    expect(sqlite(sql(good), true, true)).toEqual(
      sqlite(sql(good), false, true),
    );
    compare(bad, good);
  });

  it("observes reassignment before the query, without including later mutations", () => {
    const query = (column: string) =>
      `let col = "id"; if (flag) col = "${column}"; db.prepare(\`select \${col} from widgets\`); col = "legacy";`;
    compare(query("legacy"), query("id"));
    const later = [
      file(
        'const cols = ["id"]; db.prepare("select " + cols.join(", ") + " from widgets"); cols.push("legacy");',
      ),
    ];
    expect(guard(later, later)).toEqual([]);
  });

  it("resolves aliases of exported fragments and binds each map callback", () => {
    const query = (cols: string) =>
      `import { ${cols} as fields } from "./cols.js";
       db.prepare("select " + fields.map(c => "w." + c).join(",") + " from widgets w");`;
    compare(query("oldCols"), query("keptCols"), [
      file(
        'export const oldCols = ["id", "legacy"]; export const keptCols = ["id"];',
        "cols.ts",
      ),
    ]);
  });

  it("checks branches independently, including an optional appended projection", () => {
    const query = (col: string) =>
      `const q = flag ? "select ${col} from widgets" : "select legacy from unrelated"; db.prepare(q);`;
    compare(query("legacy"), query("id"));
    const cols = (col: string) =>
      `const fields = ["id"]; if (flag) fields.push("${col}"); db.prepare("select " + fields.join(", ") + " from widgets");`;
    compare(cols("legacy"), cols("id"));
  });

  it("keeps literal Drizzle parameters bound and raw SQL inline", () => {
    compare(
      `const v = "legacy"; sql\`select id from widgets where id = \${sql.raw(v)}\`;`,
      `const v = "legacy"; sql\`select id from widgets where id = \${v}\`;`,
    );
  });

  it("fails closed for dynamic projections but accepts generated placeholders", () => {
    compare(
      'db.prepare(["select", ...cols, "from widgets"].join(" "));',
      `db.prepare(\`select id from widgets where id in (\${ids.map(() => "?").join(",")})\`);`,
    );
  });

  it.each([
    `const marks = (n: number) => Array(n).fill("?").join(", "); db.prepare(\`select $col from widgets where id in (\${marks(ids.length)})\`);`,
    `const marks = ids.map((_, i) => \`?\${i + 1}\`).join(","); db.prepare(\`select $col from widgets where id in (\${marks}) or id = ?\${ids.length + 1}\`);`,
  ])(
    "separates real generated parameter lists from the projection in %s",
    (source) => {
      const sql = (col: string) =>
        `select ${col} from widgets where id in (?1) or id = ?2`;
      expect(sqlite(sql("legacy"), false)).toEqual([]);
      expect(() => sqlite(sql("legacy"), true)).toThrow(/no such column/);
      expect(sqlite(sql("id"), true)).toEqual(sqlite(sql("id"), false));
      compare(source.replace("$col", "legacy"), source.replace("$col", "id"));
    },
  );

  it("keeps dynamic quoted tables conservative, even through identifier helpers", () => {
    const query = (col: string) =>
      `const quote = (s: string) => \`"\${s.replaceAll('"', '""')}"\`;
       db.prepare(\`select ${col} from main.\${quote(input.name)}\`);`;
    compare(query("legacy"), query("id"));
    compare(query("*"), query("id"));
  });

  it("separates schema-driven copies from a caller's unknown table and columns", () => {
    const copy = (source: string, projection: string) =>
      `const quote = (id: string) => \`"\${id.replaceAll('"', '""')}"\`;
       function layout() {
         return ${source}.map(({name}) => {
           const columns = db.exec("select name from pragma_table_info(?)", name).toArray();
           return { name, columns };
         });
       }
       const tables = layout();
       for (const [i, {name, columns}] of tables.entries()) {
         db.exec(\`select ${projection} from \${quote(name)}\`);
       }`;
    const current = 'db.exec("select name from pragma_table_list").toArray()';
    const mapped = `\${columns.map(quote)}`;
    const safe = copy(current, mapped);
    compare(copy("input", mapped), safe);
    compare(copy(current, "legacy"), safe);
    compare(copy(current, "*"), safe);
    compare(copy(current, `\${input.columns}`), safe);
    compare(
      copy(current, "legacy"),
      copy(current, `cast(\${columns.map(quote)} as legacy)`),
    );
  });
});

describe("one verdict per SQL statement", () => {
  const prefix = ` ; -- a comment with ' and ;
    begin; /* ; " */ select 'a;''--b', 1 as "x;""y", 2 as [;], 3 as \`a;\`\`b\`; `;
  it("checks past empty statements, transactions, escaped delimiters and comments", () => {
    const sql = (column: string) =>
      `${prefix} /* ; */ insert into results select ${column} from widgets;
        -- ; legacy
        insert into results select legacy from unrelated; commit; /* ; */`;
    const bad = sql("legacy");
    const good = sql("id");
    expect(sqlite(bad, false, true)).toEqual([{ value: 11 }, { value: 99 }]);
    expect(() => sqlite(bad, true, true)).toThrow(/no such column: legacy/);
    expect(sqlite(good, false, true)).toEqual([{ value: 1 }, { value: 99 }]);
    expect(sqlite(good, true, true)).toEqual(sqlite(good, false, true));
    compare(exec(bad), exec(good));
    expect(statements(good)).toHaveLength(5);
  });

  it("does not pool names, wildcards or holes across statements", () => {
    const sql = (column: string) =>
      `select '${column}; --'; select id from widgets; select ${column} from widgets; select * from unrelated;`;
    compare(exec(sql("legacy")), exec(sql("id")));
    const template = (col: string) =>
      `db.exec(\`select id from widgets; select \${col} from ${col};\`);`;
    compare(template("widgets"), template("unrelated"));
  });

  it("keeps quoted comment markers from hiding wildcard reads", () => {
    const sql = (cols: string) =>
      `select '--' as note, ${cols} from widgets; /* ; */`;
    expect(sqlite(sql("*"), false)).toEqual([
      { note: "--", id: 1, legacy: 11 },
    ]);
    expect(sqlite(sql("*"), true)).toEqual([{ note: "--", id: 1 }]);
    compare(exec(sql("*")), exec(sql("id")));
  });

  it("ignores SQL-looking values and comments, including unresolved text inside them", () => {
    const code = [
      file(
        `db.exec(\`select 'it''s; -- legacy' from widgets; /* \${note} ; */ select id from widgets -- \${info}; legacy\n;\`);`,
      ),
    ];
    expect(guard(code, code)).toEqual([]);
  });

  it("attributes a dynamic column to its own statement and source expression", () => {
    const src = `db.exec(\`select \${other} from unrelated; /* \${note}; */ select \${fields} from widgets\`);`;
    const errors = guard([file(src)], []);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain("where a column could be: fields");
    expect(errors[0]).not.toContain("other");
  });

  it("does not mistake identifier punctuation for a regex or a statement boundary", () => {
    const base = {
      path: "0001.sql",
      text: 'create table "w;--" (id, "br[;""x");',
    };
    const removal = {
      path: "0002.sql",
      text: 'alter table "w;--" drop column "br[;""x";',
    };
    const run = (col: string) =>
      check({
        tag: "v1",
        target: "HEAD",
        tagMigrations: [base],
        targetMigrations: [base, removal],
        tagCode: [file(exec(`select 1; select ${col} from "w;--";`))],
        targetCode: [],
      });
    expect(run('"br[;""x"')[0]).toContain('w;--.br[;"x');
    expect(run("id")).toEqual([]);
  });

  it("checks every removal even when another batch member fails first", () => {
    const errors = check({
      tag: "v1.0.0",
      target: "HEAD",
      tagMigrations: [seed],
      targetMigrations: [
        seed,
        drop,
        { path: "0003_drop.sql", text: "drop table unrelated;" },
      ],
      tagCode: [
        file(exec("select legacy from unrelated; select legacy from widgets;")),
      ],
      targetCode: [],
    });
    expect(errors).toHaveLength(2);
    expect(errors.join(" ")).toContain("table unrelated");
    expect(errors.join(" ")).toContain("widgets.legacy");
  });
});
