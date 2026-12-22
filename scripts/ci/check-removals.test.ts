import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  CODE,
  check,
  type File,
  GUIDANCE,
  MIGRATIONS,
  removals,
  run,
  schemaOf,
  sqlIdents,
} from "./check-removals.ts";

const m = (name: string, text: string): File => ({
  path: `${MIGRATIONS}/${name}`,
  text,
});
const c = (name: string, text: string): File => ({
  path: `${CODE}/${name}`,
  text,
});

const BASE = [
  m(
    "0001_init.sql",
    "create table t (id text primary key, keep text, gone text);",
  ),
  m("0002_u.sql", "create table u (id text primary key, gone text);"),
];
const DROP = m("0003_drop.sql", "alter table t drop column gone;");
const USES = c(
  "services/t.ts",
  'export const q = (db) => db.prepare("select id, gone from t where id = ?1");',
);
const CLEAN = c(
  "services/t.ts",
  'export const q = (db) => db.prepare("select id, keep from t where id = ?1");',
);

const run1 = (o: { target: File[]; tagCode: File[]; targetCode: File[] }) =>
  check({
    tag: "v1.0.0",
    target: "HEAD",
    tagMigrations: BASE,
    targetMigrations: o.target,
    tagCode: o.tagCode,
    targetCode: o.targetCode,
  });

describe("schema diff", () => {
  it("a dropped column is a removal; a column-preserving rebuild is none", () => {
    const before = schemaOf(BASE);
    expect(removals(before, schemaOf([...BASE, DROP]))).toEqual([
      { table: "t", column: "gone" },
    ]);
    const rebuild = m(
      "0003_rebuild.sql",
      "create table t_new (id text primary key, keep text not null default '', gone text);\n" +
        "insert into t_new select id, coalesce(keep, ''), gone from t;\n" +
        "drop table t;\nalter table t_new rename to t;",
    );
    expect(removals(before, schemaOf([...BASE, rebuild]))).toEqual([]);
  });

  it("a rename removes the old name; a dropped table hides its columns", () => {
    const before = schemaOf(BASE);
    expect(
      removals(
        before,
        schemaOf([
          ...BASE,
          m("0003_r.sql", "alter table t rename column gone to went;"),
        ]),
      ),
    ).toEqual([{ table: "t", column: "gone" }]);
    expect(
      removals(before, schemaOf([...BASE, m("0003_d.sql", "drop table u;")])),
    ).toEqual([{ table: "u" }]);
  });

  it("a migration that does not apply fails closed", () => {
    expect(() =>
      schemaOf([...BASE, m("0003_bad.sql", "alter table nope drop column x;")]),
    ).toThrow(/0003_bad\.sql does not apply/);
  });

  it("SQL identifiers skip quoted values and comments", () => {
    const ids = sqlIdents(
      "select \"a\", `b`, [c], d from t where k = 'gone' -- gone\n/* gone */",
    );
    expect([...ids].sort()).toEqual([
      "a",
      "b",
      "c",
      "d",
      "from",
      "k",
      "select",
      "t",
      "where",
    ]);
  });
});

describe("two-release pattern", () => {
  it("a bare DROP COLUMN still read at HEAD fails with the guidance", () => {
    const errors = run1({
      target: [...BASE, DROP],
      tagCode: [USES],
      targetCode: [USES],
    });
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain("t.gone is removed but still named");
    expect(errors[0]).toContain(`HEAD:${CODE}/services/t.ts:1 (SQL)`);
    expect(errors[0]).toContain(GUIDANCE);
  });

  it("a drop in the same release that stops using it fails: the previous release still names it", () => {
    const errors = run1({
      target: [...BASE, DROP],
      tagCode: [USES],
      targetCode: [CLEAN],
    });
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain(
      `v1.0.0:${CODE}/services/t.ts:1 (SQLite on HEAD's schema: no such column: gone)`,
    );
    expect(errors[0]).not.toContain("HEAD:");
  });

  it("a two-release removal passes", () => {
    expect(
      run1({ target: [...BASE, DROP], tagCode: [CLEAN], targetCode: [CLEAN] }),
    ).toEqual([]);
  });

  it("a rename fails while the previous release reads the old name", () => {
    const errors = run1({
      target: [
        ...BASE,
        m("0003_r.sql", "alter table t rename column gone to went;"),
      ],
      tagCode: [USES],
      targetCode: [
        c(
          "services/t.ts",
          'db.prepare("select id, went from t where id = ?1");',
        ),
      ],
    });
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain("t.gone");
  });

  it("a dropped table still queried fails", () => {
    const errors = run1({
      target: [...BASE, m("0003_d.sql", "drop table u;")],
      // biome-ignore lint/suspicious/noTemplateCurlyInString: the fixture is TypeScript source with a template literal.
      tagCode: [c("u.ts", "const s = `delete from u where id = ${id}`;")],
      targetCode: [],
    });
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain("table u is removed");
  });

  it("a Drizzle declaration counts, even with no SQL", () => {
    const schema = c(
      "db/schema.ts",
      'export const t = sqliteTable("t", {\n  id: text("id").primaryKey(),\n  gone: text("gone"),\n});',
    );
    const errors = run1({
      target: [...BASE, DROP],
      tagCode: [schema],
      targetCode: [],
    });
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain(
      `v1.0.0:${CODE}/db/schema.ts:3 (Drizzle column)`,
    );
  });

  it("does not count quoted SQL values, TypeScript names, or the same column of another table", () => {
    const code = [
      c(
        "a.ts",
        [
          "const gone = 1;",
          "db.prepare(\"select id from t where keep = 'gone'\");",
          "const label = 'gone';",
        ].join("\n"),
      ),
      // u.gone is a different column; this file never mentions t in SQL.
      c("b.ts", 'db.prepare("select gone from u");'),
    ];
    expect(
      run1({ target: [...BASE, DROP], tagCode: code, targetCode: code }),
    ).toEqual([]);
  });

  it("a column-preserving rebuild passes with code reading every column", () => {
    const rebuild = m(
      "0003_rebuild.sql",
      "create table t_new (id text primary key, keep text, gone text not null default '');\n" +
        "insert into t_new select id, keep, coalesce(gone, '') from t;\n" +
        "drop table t;\nalter table t_new rename to t;",
    );
    expect(
      run1({ target: [...BASE, rebuild], tagCode: [USES], targetCode: [USES] }),
    ).toEqual([]);
  });
});

// Review on 96d0d807: reads the first scanner missed.
describe("composed SQL", () => {
  const W = [
    m(
      "0001_w.sql",
      "create table widgets (id text primary key, keep text, legacy text);",
    ),
  ];
  const DROP_LEGACY = m(
    "0002_drop.sql",
    "alter table widgets drop column legacy;",
  );
  const runW = (code: File[], target = [...W, DROP_LEGACY]) =>
    check({
      tag: "v1.0.0",
      target: "HEAD",
      tagMigrations: W,
      targetMigrations: target,
      tagCode: code,
      targetCode: code,
    });

  it("a projection held in a constant counts", () => {
    const errors = runW([
      c(
        "w.ts",
        'const COLS = "id, legacy";\nexport const q = (db) => db.prepare(`select ${COLS} from widgets`);',
      ),
    ]);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain("widgets.legacy");
  });

  it("a projection imported from another file counts", () => {
    const errors = runW([
      c("cols.ts", 'export const WIDGET_COLS = ["id", "legacy"].join(", ");'),
      c(
        "w.ts",
        'import { WIDGET_COLS } from "./cols";\ndb.prepare(`select ${WIDGET_COLS} from widgets`);',
      ),
    ]);
    expect(errors).toHaveLength(1);
  });

  it("a projection built by a helper counts, with the helper's argument bound", () => {
    const errors = runW([
      c(
        "w.ts",
        'const colsOf = (a: string) => `${a}.id, ${a}.legacy`;\ndb.prepare(`select ${colsOf("w")} from widgets w`);',
      ),
    ]);
    expect(errors).toHaveLength(1);
  });

  it("an unresolved projection counts, naming what it could not resolve", () => {
    const errors = runW([
      c(
        "w.ts",
        "export const q = (db, cols: string) => db.prepare(`select ${cols} from widgets`);",
      ),
    ]);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain(
      "unresolved part where a column could be: cols",
    );
  });

  it("an unresolved table name in a statement counts for a dropped table", () => {
    const errors = runW(
      [
        c(
          "w.ts",
          "export const wipe = (db, t: string) => db.exec(`delete from ${t}`);",
        ),
      ],
      [...W, m("0002_d.sql", "drop table widgets;")],
    );
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain("unresolved table name: t");
  });

  it("values, bound parameters and prose do not count", () => {
    expect(
      runW([
        c(
          "w.ts",
          [
            'db.prepare(`select id, keep from widgets where keep in (${ids.map(() => "?").join(", ")})`);',
            "db.prepare(`insert into widgets (id, keep) values (${newId()}, '${label}')`);",
            "const q = sql`select id from widgets where keep = ${input.keep} and id <> ${Date.now()}`;",
            "const note = `Read ${count} widgets from ${host}, then select one.`;",
            "const reply = `Update from ${sender}: ${body}`;",
          ].join("\n"),
        ),
      ]),
    ).toEqual([]);
    // Prose starting with "Update from ..." is not SQL, even when dropping a
    // table, whereas dynamic UPDATE / quoted table names / DELETE FROM still fail.
    expect(
      runW(
        [
          c(
            "w.ts",
            "const reply = `Update from ${message.from}: ${turn.reply}`;",
          ),
        ],
        [...W, m("0002_d.sql", "drop table widgets;")],
      ),
    ).toEqual([]);
    expect(
      runW(
        [
          c(
            "w.ts",
            "export const u = (db, t: string) => db.exec(`update ${t} set keep = 'x'`);",
          ),
        ],
        [...W, m("0002_d.sql", "drop table widgets;")],
      ),
    ).toHaveLength(1);
    expect(
      runW(
        [
          c(
            "w.ts",
            "export const u = (db, suffix: string) => db.exec(`UPDATE from${suffix} SET keep = 1 FROM widgets`);",
          ),
        ],
        [...W, m("0002_d.sql", "drop table widgets;")],
      ),
    ).toHaveLength(1);
    expect(
      runW(
        [
          c(
            "w.ts",
            "export const u = (db, suffix: string) => db.exec(`UPDATE from${suffix} SET keep = 1 WHERE id IN (SELECT id FROM widgets)`);",
          ),
        ],
        [...W, m("0002_d.sql", "drop table widgets;")],
      ),
    ).toHaveLength(1);
    expect(
      check({
        tag: "v1.0.0",
        target: "HEAD",
        tagMigrations: [
          ...W,
          m("0001_t.sql", "create table t (id text primary key, keep text);"),
        ],
        targetMigrations: [
          ...W,
          m("0001_t.sql", "create table t (id text primary key, keep text);"),
          m("0002_d.sql", "drop table widgets;"),
        ],
        tagCode: [c("w.ts", 'db.exec("UPDATE t SET keep = 1 FROM widgets");')],
        targetCode: [],
      }),
    ).toHaveLength(1);
    expect(
      check({
        tag: "v1.0.0",
        target: "HEAD",
        tagMigrations: [
          m(
            "0001_f.sql",
            'create table "from" (id text primary key, keep text);',
          ),
        ],
        targetMigrations: [
          m(
            "0001_f.sql",
            'create table "from" (id text primary key, keep text);',
          ),
          m("0002_d.sql", 'drop table "from";'),
        ],
        tagCode: [c("w.ts", "db.exec(`update \"from\" set keep = 'x'`);")],
        targetCode: [],
      }),
    ).toHaveLength(1);
  });

  // Review on 7bbe2a05.
  it("a raw substitution after = is SQL text: a helper given a column name fails", () => {
    const errors = check({
      tag: "v1.0.0",
      target: "HEAD",
      tagMigrations: W,
      targetMigrations: [...W, DROP_LEGACY],
      tagCode: [
        c(
          "w.ts",
          'const match = (db, column: string) => db.prepare(`select id from widgets where id = ${column}`);\nmatch(db, "legacy");',
        ),
      ],
      targetCode: [],
    });
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain(
      "unresolved part where a column could be: column",
    );
  });

  it("an unrelated static statement on another table does not block a two-release drop", () => {
    const U = [
      ...W,
      m(
        "0001_u.sql",
        "create table unrelated (id text primary key, legacy text);",
      ),
    ];
    const code = [
      c(
        "w.ts",
        'db.prepare("select id from widgets");\ndb.prepare("select legacy from unrelated");',
      ),
    ];
    expect(
      check({
        tag: "v1.0.0",
        target: "HEAD",
        tagMigrations: U,
        targetMigrations: [...U, DROP_LEGACY],
        tagCode: code,
        targetCode: code,
      }),
    ).toEqual([]);
  });

  it("a static statement SQLite resolves to the dropped column fails, through an alias", () => {
    const errors = check({
      tag: "v1.0.0",
      target: "HEAD",
      tagMigrations: W,
      targetMigrations: [...W, DROP_LEGACY],
      tagCode: [
        c("w.ts", 'db.prepare("select x.legacy as l from widgets x");'),
      ],
      targetCode: [],
    });
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain(
      "SQLite on HEAD's schema: no such column: x.legacy",
    );
  });

  // Review on 019cd3ef.
  const U2 = [
    ...W,
    m(
      "0001_u.sql",
      "create table unrelated (id text primary key, legacy text);",
    ),
  ];
  const prevOnly = (src: string, migrations = U2) =>
    check({
      tag: "v1.0.0",
      target: "HEAD",
      tagMigrations: migrations,
      targetMigrations: [...migrations, DROP_LEGACY],
      tagCode: [c("w.ts", src)],
      targetCode: [],
    });

  it("a name SQLite rebinds to another table after the drop fails", () => {
    const errors = prevOnly(
      'db.prepare("select (select legacy from widgets limit 1) as value from unrelated");',
    );
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain(
      "names legacy, which SQLite now binds elsewhere",
    );
  });

  it("the second statement of a batch is checked", () => {
    const errors = prevOnly(
      'db.exec("select 1; select legacy from widgets;");',
    );
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain("no such column: legacy");
  });

  // Review on 0503b59c.
  it("a statement behind a leading comment is still a statement", () => {
    for (const src of [
      'db.prepare("/* lookup */ select legacy from widgets");',
      'db.prepare("-- lookup\\n  select legacy from widgets");',
    ]) {
      const errors = prevOnly(src);
      expect(errors).toHaveLength(1);
      expect(errors[0]).toContain("widgets.legacy");
    }
  });

  it("a harmless batch passes", () => {
    expect(
      prevOnly(
        'db.exec("select 1; select id from widgets; -- legacy; done\\n");',
      ),
    ).toEqual([]);
  });

  it("a code file that does not parse fails closed with the guidance", () => {
    expect(() => prevOnly("const x = ;")).toThrow(
      /w\.ts does not parse.*Database migrations are additive/,
    );
  });

  it("a generated column that is dropped while still read fails", () => {
    const G = [
      m(
        "0001_w.sql",
        "create table widgets (id text primary key, legacy text generated always as (id) virtual);",
      ),
    ];
    const errors = check({
      tag: "v1.0.0",
      target: "HEAD",
      tagMigrations: G,
      targetMigrations: [
        ...G,
        m("0002_drop.sql", "alter table widgets drop column legacy;"),
      ],
      tagCode: [c("w.ts", 'db.prepare("select legacy from widgets");')],
      targetCode: [],
    });
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain("widgets.legacy");
  });
});

// Review on 28b924b0: whole-row reads and writes, and helpers on a table name.
describe("whole-row access", () => {
  const W = [
    m("0001_w.sql", "create table widgets (id text primary key, legacy text);"),
  ];
  const DROP_LEGACY = m(
    "0002_drop.sql",
    "alter table widgets drop column legacy;",
  );
  const both = (code: File[]) =>
    check({
      tag: "v1.0.0",
      target: "HEAD",
      tagMigrations: W,
      targetMigrations: [...W, DROP_LEGACY],
      tagCode: code,
      targetCode: code,
    });
  const tagOnly = (code: File[]) =>
    check({
      tag: "v1.0.0",
      target: "HEAD",
      tagMigrations: W,
      targetMigrations: [...W, DROP_LEGACY],
      tagCode: code,
      targetCode: [],
    });
  const cases: [string, string, string][] = [
    [
      "an insert with no column list",
      'db.prepare("insert into widgets values (?, ?)").bind(id, legacy).run();',
      "insert with no column list",
    ],
    [
      "select * with a field read",
      'const row = await db.prepare("select * from widgets where id = ?").bind(id).first();\nreturn row.legacy;',
      "select * reads every column",
    ],
    [
      "a qualified wildcard",
      'db.prepare("select w.*, 1 as n from widgets w");',
      "select * reads every column",
    ],
    [
      "a helper given the table name",
      'const legacyOf = (db, table: string) => db.prepare(`select legacy from ${table} where id = ?`);\nlegacyOf(db, "widgets");',
      "SQL naming legacy with an unresolved table name: table",
    ],
  ];
  // Review on 2b73511f.
  cases.push(
    [
      "a helper reading select * from a table it is given",
      'const rowOf = (db, t: string) => db.prepare(`select * from ${t} where id = ?`);\nconst legacy = (await rowOf(db, "widgets").first()).legacy;',
      "select * reads every column (unresolved table name: t)",
    ],
    [
      "a schema-qualified insert with no column list",
      'db.prepare("INSERT INTO main.widgets VALUES (?, ?)");',
      "insert with no column list",
    ],
    [
      "a quoted, schema-qualified insert with no column list",
      'db.prepare(\'insert into "main"."widgets" values (?, ?)\');',
      "insert with no column list",
    ],
    [
      "a helper inserting a whole row into a table it is given",
      "const put = (db, t: string) => db.prepare(`insert into ${t} values (?, ?)`);",
      "insert with no column list writes every column (unresolved table name: t)",
    ],
  );
  for (const [name, src, why] of cases) {
    it(`${name} fails at HEAD and in the previous release`, () => {
      const at = both([c("w.ts", src)]);
      expect(at).toHaveLength(1);
      expect(at[0]).toContain(why);
      const prev = tagOnly([c("w.ts", src)]);
      expect(prev).toHaveLength(1);
      expect(prev[0]).toContain(`v1.0.0:${CODE}/w.ts`);
    });
  }

  it("count(*), multiplication, an insert with a column list and a helper for another table do not count", () => {
    expect(
      both([
        c(
          "w.ts",
          [
            'db.prepare("select count(*) as n, sum(id * 2) as s from widgets");',
            'db.prepare("insert into widgets (id) values (?)");',
            'db.prepare("insert or ignore into widgets (id) select id from other");',
            "const idOf = (db, table: string) => db.prepare(`select id from ${table}`);",
          ].join("\n"),
        ),
      ]),
    ).toEqual([]);
  });

  it("the two-release removal still passes", () => {
    expect(
      check({
        tag: "v1.0.0",
        target: "HEAD",
        tagMigrations: W,
        targetMigrations: [...W, DROP_LEGACY],
        tagCode: [c("w.ts", 'db.prepare("select id from widgets");')],
        targetCode: [c("w.ts", 'db.prepare("select id from widgets");')],
      }),
    ).toEqual([]);
  });
});

describe("git end to end", () => {
  const script = join(
    dirname(fileURLToPath(import.meta.url)),
    "check-removals.ts",
  );

  function repo() {
    const dir = mkdtempSync(join(tmpdir(), "removals-"));
    const git = (...a: string[]) =>
      execFileSync("git", a, { cwd: dir, encoding: "utf8" });
    git("init", "-q", "-b", "main");
    git("config", "user.email", "t@example.com");
    git("config", "user.name", "t");
    mkdirSync(join(dir, MIGRATIONS), { recursive: true });
    mkdirSync(join(dir, CODE, "services"), { recursive: true });
    const write = (f: File) => writeFileSync(join(dir, f.path), f.text);
    const commit = (msg: string) => {
      git("add", "-A");
      git("commit", "-q", "-m", msg);
    };
    for (const f of BASE) write(f);
    write(USES);
    commit("release 1");
    git("tag", "v1.0.0");
    return { dir, git, write, commit };
  }
  const cli = (dir: string) =>
    spawnSync(
      process.execPath,
      ["--experimental-strip-types", "--no-warnings", script],
      { env: { ...process.env, ROOT: dir }, encoding: "utf8" },
    );

  it("fails a drop in the release that stops reading it, passes it one release later", () => {
    const r = repo();
    r.write(CLEAN);
    r.write(DROP);
    r.commit("stop reading and drop at once");
    expect(run(r.dir)).toHaveLength(1);
    const bad = cli(r.dir);
    expect(bad.status).toBe(1);
    expect(bad.stdout).toContain(
      "::error title=Non-additive migration::t.gone",
    );

    // The two-release way: release 2 stops reading, release 3 drops.
    r.git("reset", "-q", "--hard", "v1.0.0");
    r.write(CLEAN);
    r.commit("stop reading t.gone");
    r.git("tag", "v1.1.0");
    r.write(DROP);
    r.commit("drop t.gone");
    expect(run(r.dir)).toEqual([]);
    const ok = cli(r.dir);
    expect(ok.status).toBe(0);
    expect(ok.stdout).toContain("ok:");
  });

  it("fails closed with no release tag", () => {
    const r = repo();
    r.git("tag", "-d", "v1.0.0");
    const out = cli(r.dir);
    expect(out.status).toBe(1);
    expect(out.stdout).toContain("no release tag");
  });
});
