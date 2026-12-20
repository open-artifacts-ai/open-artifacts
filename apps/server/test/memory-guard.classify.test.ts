// #1218: the memory guard's classification (wired in memory-guard-check.ts and
// tested in memory.guard.test.ts). Like mcp.write-tools.3593.test.ts, it fails until a
// new tool or write route is classified.
import {
  AttachArtifactInputSchema,
  HostedAiDraftInputSchema,
  PlaceAskBodySchema,
  PublishInputSchema,
  SitePutSchema,
  WithdrawBodySchema,
} from "@oa/shared";
import { describe, expect, it } from "vitest";
import { NewWatch } from "../src/ai/watch-store.js";
import { ROUTE_POLICY, TOOL_POLICY } from "../src/auth/route-policy.js";
import {
  MEMORY_GUARD_ROUTES,
  MEMORY_GUARD_TOOLS,
  memoryTargets,
  SESSION_ONLY_ROUTES,
} from "../src/mcp/memory-guard.js";
import { TOOL_DEFS } from "../src/mcp/tool-defs.js";
import { READ_TOOLS } from "../src/mcp/write-tools.js";
import ai from "../src/routes/ai.ts?raw";
import watches from "../src/routes/ai-watches.ts?raw";
import artifacts from "../src/routes/artifacts.ts?raw";
import attachments from "../src/routes/attachments.ts?raw";
import comments from "../src/routes/comments.ts?raw";
import sites from "../src/routes/sites.ts?raw";
import uploads from "../src/routes/uploads.ts?raw";

// biome-ignore lint/suspicious/noExplicitAny: zod internals
type Z = any;

const schemaOf = (name: string): Z =>
  TOOL_DEFS.find((d) => d.name === name)?.inputSchema;

/** The object shapes a schema can be at one level: unwraps optional, nullable and unions. */
const objectsIn = (schema: Z): Z[] => {
  if (!schema) return [];
  const def = schema.def ?? {};
  if (schema.shape) return [schema];
  if (def.innerType) return objectsIn(def.innerType);
  if (def.in) return objectsIn(def.in);
  if (Array.isArray(def.options)) return def.options.flatMap(objectsIn);
  if (def.element) return objectsIn(def.element);
  return [];
};

/** True when a dotted path resolves through the schema (through optional or union wrappers). */
const pathInSchema = (schema: Z, path: string): boolean => {
  const [head, ...rest] = path.split(".");
  return objectsIn(schema).some((o) => {
    const field = o.shape[head as string];
    if (!field) return false;
    return rest.length === 0 || pathInSchema(field, rest.join("."));
  });
};

/** Every id-like key (id, *artifactId) in a tool's input shape, as a dotted path. */
const idPaths = (schema: Z, prefix = "", depth = 0): string[] => {
  if (depth > 6) return [];
  const out: string[] = [];
  for (const o of objectsIn(schema))
    for (const [k, field] of Object.entries<Z>(o.shape)) {
      const path = prefix ? `${prefix}.${k}` : k;
      if (/^id$|artifactId$/i.test(k)) out.push(path);
      out.push(...idPaths(field, path, depth + 1));
    }
  return [...new Set(out)];
};

/** Id-like input fields that name no artifact the tool writes, with the reason. */
const IGNORED_ID_FIELDS: Record<string, string> = {
  "add_comment.ask.options.id": "the id of an answer option, not an artifact",
  "design_create.pages.id": "a page in the new Design",
  "design_create.pages.boards.id": "an artboard in the new Design",
  "design_create.pages.boards.elements.id": "a layer in the new Design",
  "design_apply.changes.value.id":
    "a page id inside the target Design's layout, not an artifact",
  "design_apply.changes.value.boards.id":
    "an artboard id inside the target Design, not an artifact",
  "design_apply.changes.value.boards.elements.id":
    "a layer id inside the target Design, not an artifact",
  "design_apply.componentOp.nodes.id":
    "a component definition's layer id, not an artifact",
  "design_apply.componentOp.edit.wrapper.id":
    "a grouping layer id inside the target Design, not an artifact",
  "design_apply.componentOp.measured.edit.wrapper.id":
    "a measured grouping layer id, not an artifact",
};

/** Write routes that can touch an artifact: under /artifacts or /uploads. */
/** Bulk member routes rewrite or delete artifacts without naming one. */
const BULK_MEMBER_ROUTES = [
  "POST /api/v1/members/:id/transfer",
  "POST /api/v1/members/:id/erase",
  "DELETE /api/v1/members/:id",
];

/** Routes outside /artifacts and /uploads that take an artifact id in the body or serve one. */
const BODY_TARGET_ROUTES = [
  "POST /api/v1/ai/watches",
  "POST /api/v1/ai/draft",
  "POST /api/v1/design",
  "PUT /api/v1/sites/:host",
  "DELETE /api/v1/sites/:host",
];

const touchesArtifact = (key: string): boolean => {
  const [method, path = ""] = key.split(" ");
  if (method === "GET" || method === "HEAD") return false;
  // Explicitly classify personal connector mutations as exempt. Their :id
  // is a connector, never a page or a folder.
  if (
    path === "/api/v1/ai/connectors" ||
    path.startsWith("/api/v1/ai/connectors/")
  )
    return true;
  if (key === "PATCH /api/v1/ai/github-reads") return true;
  if (key === "POST /api/v1/ai/watches/:id/stop") return true;
  if (BULK_MEMBER_ROUTES.includes(key)) return true;
  if (BODY_TARGET_ROUTES.includes(key)) return true;
  if (SESSION_ONLY_ROUTES.some(([k]) => k === key)) return true;
  return (
    path === "/api/v1/artifacts" ||
    path.startsWith("/api/v1/artifacts/:id") ||
    path === "/api/v1/uploads" ||
    path.startsWith("/api/v1/uploads/")
  );
};

describe("memory guard tool classification (#1218)", () => {
  // READ_TOOLS (write-tools.ts) is the one list of read tools: a read tool
  // needs no entry here, and a tool in neither list fails the test.
  it("every TOOL_POLICY tool is in MEMORY_GUARD_TOOLS or READ_TOOLS, never both", () => {
    const unclassified = Object.keys(TOOL_POLICY).filter(
      (k) => !(k in MEMORY_GUARD_TOOLS) && !READ_TOOLS.has(k),
    );
    expect(unclassified).toEqual([]);
    expect(
      Object.keys(MEMORY_GUARD_TOOLS).filter((k) => READ_TOOLS.has(k)),
    ).toEqual([]);
  });

  it("names no tool that does not exist", () => {
    expect(
      Object.keys(MEMORY_GUARD_TOOLS).filter((k) => !(k in TOOL_POLICY)),
    ).toEqual([]);
  });

  it("each targets field exists in the tool's input schema", () => {
    const bad: string[] = [];
    for (const [name, e] of Object.entries(MEMORY_GUARD_TOOLS)) {
      if ("exempt" in e) continue;
      expect(e.targets.length, name).toBeGreaterThan(0);
      for (const t of e.targets)
        if (!pathInSchema(schemaOf(name), t)) bad.push(`${name}.${t}`);
    }
    expect(bad).toEqual([]);
  });

  // The reverse check: a new id-like field on a write tool must be a target or
  // carry a reason it is not one.
  it("every id-like input field of a classified tool is a target or ignored with a reason", () => {
    const missing: string[] = [];
    const used = new Set<string>();
    for (const [name, e] of Object.entries(MEMORY_GUARD_TOOLS)) {
      const targets = "targets" in e ? e.targets : [];
      for (const p of idPaths(schemaOf(name))) {
        const key = `${name}.${p}`;
        if (targets.includes(p)) continue;
        if (key in IGNORED_ID_FIELDS) used.add(key);
        else if (!("exempt" in e)) missing.push(key);
      }
    }
    expect(missing).toEqual([]);
    expect([...used].sort()).toEqual(Object.keys(IGNORED_ID_FIELDS).sort());
  });

  it("every exempt entry gives a reason", () => {
    for (const e of [
      ...Object.values(MEMORY_GUARD_TOOLS),
      ...Object.values(MEMORY_GUARD_ROUTES),
    ])
      if ("exempt" in e) expect(e.exempt.length).toBeGreaterThan(10);
  });

  it("guards asks, data and uploads on a memory item", () => {
    for (const t of [
      "place_ask",
      "remove_ask_slot",
      "artifact_data_set",
      "artifact_data_update",
      "artifact_data_delete",
      "create_upload",
      "create_comment_picture",
      "edit_doc",
      "design_apply",
      "design_undo",
    ]) {
      expect(MEMORY_GUARD_TOOLS[t], t).toHaveProperty("targets");
      expect(MEMORY_GUARD_TOOLS[t], t).not.toHaveProperty("thread");
    }
  });

  // #4333: a memory item's comment thread is not its content.
  it("classifies comment thread writes as thread writes, each thread field a target", () => {
    const THREAD_TOOLS = [
      "add_comment",
      "edit_comment",
      "resolve_comment",
      "react_to_comment",
      "withdraw_ask",
    ];
    for (const t of THREAD_TOOLS) {
      const e = MEMORY_GUARD_TOOLS[t];
      expect(e, t).toHaveProperty("thread");
      if (!e || !("thread" in e) || !e.thread) continue;
      expect(e.thread.page, t).toBe("id");
      for (const f of [e.thread.page, ...e.thread.crossPage])
        expect(e.targets, `${t} ${f}`).toContain(f);
    }
    expect(
      Object.entries(MEMORY_GUARD_TOOLS)
        .filter(([, e]) => "thread" in e)
        .map(([k]) => k)
        .sort(),
    ).toEqual([...THREAD_TOOLS].sort());
  });
});

it("classifies Design creates separately from existing-artifact writes and reads", () => {
  expect(
    memoryTargets("tool", "design_create", { input: { folderId: "folder" } }),
  ).toEqual(["folder"]);
  expect(
    memoryTargets("route", "POST /api/v1/design", {
      body: { folderId: "folder" },
    }),
  ).toEqual(["folder"]);
  expect(MEMORY_GUARD_TOOLS.design_create).toHaveProperty("folderPaths", [
    "folderPath",
  ]);
  expect(MEMORY_GUARD_ROUTES["POST /api/v1/design"]).toHaveProperty(
    "folderPaths",
    ["body.folderPath"],
  );
  expect(READ_TOOLS.has("design_inspect")).toBe(true);
  expect(MEMORY_GUARD_TOOLS).not.toHaveProperty("design_inspect");
  for (const name of ["design_apply", "design_undo"]) {
    expect(memoryTargets("tool", name, { input: { id: "native" } })).toEqual([
      "native",
    ]);
  }
  for (const name of [
    "POST /api/v1/artifacts/:id/design",
    "POST /api/v1/artifacts/:id/design/undo",
  ]) {
    expect(memoryTargets("route", name, { params: { id: "native" } })).toEqual([
      "native",
    ]);
  }
});

/** The body schema of each body-targeted route; a body target with no entry fails. */
const BODY_SCHEMAS: Record<string, Z> = {
  "POST /api/v1/ai/watches": NewWatch,
  "POST /api/v1/ai/draft": HostedAiDraftInputSchema,
  "POST /api/v1/artifacts": PublishInputSchema,
  "POST /api/v1/design": schemaOf("design_create"),
  "POST /api/v1/artifacts/:id/attachments": AttachArtifactInputSchema,
  "POST /api/v1/uploads": schemaOf("create_upload"),
  "PUT /api/v1/artifacts/:id/ask-slots/:key": PlaceAskBodySchema,
  "PUT /api/v1/sites/:host": SitePutSchema,
  "POST /api/v1/artifacts/:id/comments/:threadId/comments/:commentId/withdraw":
    WithdrawBodySchema,
};

describe("memory guard route classification (#1218)", () => {
  it("every write route that can touch an artifact is classified", () => {
    const unclassified = Object.keys(ROUTE_POLICY).filter(
      (k) => touchesArtifact(k) && !(k in MEMORY_GUARD_ROUTES),
    );
    expect(unclassified).toEqual([]);
  });

  it("names no route that does not exist or is not a write", () => {
    expect(
      Object.keys(MEMORY_GUARD_ROUTES).filter(
        (k) => !(k in ROUTE_POLICY) || !touchesArtifact(k),
      ),
    ).toEqual([]);
  });

  it("route targets name a path param or a known body field", () => {
    const bad: string[] = [];
    for (const [key, e] of Object.entries(MEMORY_GUARD_ROUTES)) {
      if ("exempt" in e) continue;
      const path = key.split(" ")[1] ?? "";
      for (const t of e.targets) {
        if (t.startsWith("param.")) {
          if (!path.split("/").includes(`:${t.slice(6)}`))
            bad.push(`${key} ${t}`);
        } else if (t.startsWith("body.")) {
          const schema = BODY_SCHEMAS[key];
          if (!schema || !pathInSchema(schema, t.slice(5)))
            bad.push(`${key} ${t}`);
        } else bad.push(`${key} ${t}`);
      }
    }
    expect(bad).toEqual([]);
  });

  it("every body-target route's handler reads its body through the capped read the guard shares", () => {
    // The guard reads a body target once (readCappedAhead) and hands the bytes
    // to readCapped; a handler that reads the stream itself (jsonBody) would
    // find it spent and answer 400. Map each body-target route to its source.
    const SOURCE: Record<string, string> = {
      "POST /api/v1/ai/watches": watches,
      "POST /api/v1/ai/draft": ai,
      "POST /api/v1/artifacts": artifacts,
      "POST /api/v1/design": artifacts,
      "POST /api/v1/artifacts/:id/attachments": attachments,
      "PUT /api/v1/artifacts/:id/ask-slots/:key": comments,
      "POST /api/v1/artifacts/:id/comments/:threadId/comments/:commentId/withdraw":
        comments,
      "POST /api/v1/artifacts/:id/comments": comments,
      "POST /api/v1/artifacts/:id/comments/:threadId/replies": comments,
      "POST /api/v1/uploads": uploads,
      "PUT /api/v1/sites/:host": sites,
    };
    const withBody = Object.entries(MEMORY_GUARD_ROUTES)
      .filter(
        ([, e]) =>
          "targets" in e &&
          (e.targets.some((t) => t.startsWith("body.")) ||
            Boolean(e.thread?.slot?.startsWith("body."))),
      )
      .map(([k]) => k);
    // A new body-target route must be added to SOURCE, and so be checked here.
    expect(withBody.filter((k) => !(k in SOURCE))).toEqual([]);
    for (const k of withBody) {
      const src = SOURCE[k] as string;
      expect(src, k).not.toMatch(/\bjsonBody\b/);
      expect(src, k).toMatch(/readCapped\(|cappedJson\(/);
    }
  });

  it("guards the memory-specific writes on a memory item", () => {
    for (const k of [
      "POST /api/v1/ai/watches",
      "POST /api/v1/ai/draft",
      "POST /api/v1/artifacts/:id/ai/ask",
      "POST /api/v1/artifacts/:id/agent-actions",
      "POST /api/v1/artifacts/:id/agent-actions/:runId/cancel",
      "PUT /api/v1/artifacts/:id/ask-slots/:key",
      "PUT /api/v1/artifacts/:id/data",
      "POST /api/v1/artifacts/:id/doc/ops",
      "PUT /api/v1/artifacts/:id/storage/:key",
      "PUT /api/v1/artifacts/:id/thumbnail",
      "POST /api/v1/artifacts/:id/copy",
      "POST /api/v1/artifacts/:id/transfer",
      "POST /api/v1/artifacts/:id/move",
      "PUT /api/v1/artifacts/:id/shares",
      "POST /api/v1/uploads",
      "PATCH /api/v1/artifacts/:id",
      "DELETE /api/v1/artifacts/:id",
    ]) {
      expect(MEMORY_GUARD_ROUTES[k], k).toHaveProperty("targets");
      expect(MEMORY_GUARD_ROUTES[k], k).not.toHaveProperty("thread");
    }
  });

  // #4333: the REST twins of the MCP thread writes, and only those.
  it("classifies the REST comment thread writes as thread writes on param.id", () => {
    const THREAD_ROUTES = [
      "POST /api/v1/artifacts/:id/comments",
      "POST /api/v1/artifacts/:id/comments/:threadId/replies",
      "PATCH /api/v1/artifacts/:id/comments/:threadId",
      "PATCH /api/v1/artifacts/:id/comments/:threadId/comments/:commentId",
      "POST /api/v1/artifacts/:id/comments/:threadId/:commentId/reactions",
      "POST /api/v1/artifacts/:id/comments/:threadId/comments/:commentId/withdraw",
    ];
    for (const k of THREAD_ROUTES) {
      const e = MEMORY_GUARD_ROUTES[k];
      expect(e, k).toHaveProperty("thread");
      if (!e || !("thread" in e) || !e.thread) continue;
      expect(e.thread.page, k).toBe("param.id");
      for (const f of [e.thread.page, ...e.thread.crossPage])
        expect(e.targets, `${k} ${f}`).toContain(f);
    }
    expect(
      Object.entries(MEMORY_GUARD_ROUTES)
        .filter(([, e]) => "thread" in e)
        .map(([k]) => k)
        .sort(),
    ).toEqual([...THREAD_ROUTES].sort());
  });
});

describe("site binding (#1218)", () => {
  it("PUT names the bound artifact; no MCP tool binds a site", () => {
    expect(
      memoryTargets("route", "PUT /api/v1/sites/:host", {
        params: { host: "a.example.com" },
        body: { artifactId: "S1", mode: "single" },
      }),
    ).toEqual(["S1"]);
    expect(BODY_TARGET_ROUTES.every((k) => k in ROUTE_POLICY)).toBe(true);
    expect(
      TOOL_DEFS.filter((d) => /site/i.test(d.name)).map((d) => d.name),
    ).toEqual([]);
  });
});

describe("bulk member routes (#1218)", () => {
  it("are classified, exempt with a sealed-folder reason", () => {
    for (const k of BULK_MEMBER_ROUTES) {
      expect(k in ROUTE_POLICY, k).toBe(true);
      expect(MEMORY_GUARD_ROUTES[k], k).toHaveProperty("exempt");
    }
  });
});

describe("memoryTargets (#1218)", () => {
  it("tool with id", () => {
    expect(
      memoryTargets("tool", "delete_artifact", { input: { id: "A1" } }),
    ).toEqual(["A1"]);
  });
  it("a thread write on one page names nothing to guard (#4333)", () => {
    expect(
      memoryTargets("tool", "add_comment", { input: { id: "A1" } }),
    ).toEqual([]);
    for (const t of ["resolve_comment", "edit_comment", "react_to_comment"])
      expect(memoryTargets("tool", t, { input: { id: "A1" } }), t).toEqual([]);
    expect(
      memoryTargets("route", "POST /api/v1/artifacts/:id/comments", {
        params: { id: "A1" },
      }),
    ).toEqual([]);
  });
  it("a thread write that places its ask in a slot guards the thread page, like place_ask", () => {
    for (const ask of [{ slot: "k" }, { slot: "k", replaces: "c1" }])
      expect(
        memoryTargets("tool", "add_comment", { input: { id: "A1", ask } }),
      ).toEqual(["A1"]);
    // An empty or non-string slot names no slot.
    for (const slot of ["", null, 3])
      expect(
        memoryTargets("tool", "add_comment", {
          input: { id: "A1", ask: { slot } },
        }),
      ).toEqual([]);
    for (const route of [
      "POST /api/v1/artifacts/:id/comments",
      "POST /api/v1/artifacts/:id/comments/:threadId/replies",
    ]) {
      expect(
        memoryTargets("route", route, {
          params: { id: "A1" },
          body: { ask: { slot: "k" } },
        }),
        route,
      ).toEqual(["A1"]);
      expect(
        memoryTargets("route", route, {
          params: { id: "A1" },
          body: { ask: {} },
        }),
        route,
      ).toEqual([]);
    }
  });
  it("tool with an optional id left out names nothing", () => {
    expect(
      memoryTargets("tool", "publish_artifact", { input: { title: "t" } }),
    ).toEqual([]);
  });
  it("tool with optional artifactId", () => {
    expect(
      memoryTargets("tool", "create_upload", { input: { artifactId: "U1" } }),
    ).toEqual(["U1"]);
    expect(
      memoryTargets("tool", "create_upload", { input: { path: "a" } }),
    ).toEqual([]);
  });
  it("tool with id plus homeArtifactId, deduplicated", () => {
    expect(
      memoryTargets("tool", "place_ask", {
        input: { id: "A1", homeArtifactId: "H1" },
      }),
    ).toEqual(["A1", "H1"]);
    expect(
      memoryTargets("tool", "place_ask", {
        input: { id: "A1", homeArtifactId: "A1" },
      }),
    ).toEqual(["A1"]);
  });
  it("tool with a nested field path", () => {
    // A cross-page replace names both pages, the thread page included.
    expect(
      memoryTargets("tool", "add_comment", {
        input: {
          id: "A1",
          ask: {
            replaces: { artifactId: "M1", threadId: "t", commentId: "c" },
          },
        },
      }),
    ).toEqual(["A1", "M1"]);
    // The same-page string form of `replaces` names no second artifact, nor
    // does an object form naming the thread page itself.
    expect(
      memoryTargets("tool", "add_comment", {
        input: { id: "A1", ask: { replaces: "c1" } },
      }),
    ).toEqual([]);
    expect(
      memoryTargets("tool", "add_comment", {
        input: {
          id: "A1",
          ask: {
            replaces: { artifactId: "A1", threadId: "t", commentId: "c" },
          },
        },
      }),
    ).toEqual([]);
    expect(
      memoryTargets("tool", "add_comment", { input: { id: "A1", ask: null } }),
    ).toEqual([]);
  });
  it("route param", () => {
    expect(
      memoryTargets("route", "PUT /api/v1/artifacts/:id/data", {
        params: { id: "R1" },
      }),
    ).toEqual(["R1"]);
  });
  it("route body field", () => {
    expect(
      memoryTargets("route", "POST /api/v1/uploads", {
        body: { artifactId: "B1" },
      }),
    ).toEqual(["B1"]);
    expect(
      memoryTargets("route", "POST /api/v1/uploads", { body: {} }),
    ).toEqual([]);
    expect(memoryTargets("route", "POST /api/v1/uploads", {})).toEqual([]);
  });
  it("MCP place_ask and REST ask-slots PUT name the same two distinct ids", () => {
    const viaTool = memoryTargets("tool", "place_ask", {
      input: { id: "A1", homeArtifactId: "H1", key: "k" },
    });
    const viaRoute = memoryTargets(
      "route",
      "PUT /api/v1/artifacts/:id/ask-slots/:key",
      { params: { id: "A1", key: "k" }, body: { homeArtifactId: "H1" } },
    );
    expect(new Set(viaTool)).toEqual(new Set(["A1", "H1"]));
    expect(new Set(viaRoute)).toEqual(new Set(viaTool));
    expect(viaRoute).toHaveLength(2);
  });
  it("withdraw names its replacement artifact on MCP and REST, and nothing without one", () => {
    const route =
      "POST /api/v1/artifacts/:id/comments/:threadId/comments/:commentId/withdraw";
    const ref = { artifactId: "M1", threadId: "t", commentId: "c" };
    const params = { id: "A1", threadId: "t", commentId: "c" };
    expect(
      new Set(
        memoryTargets("tool", "withdraw_ask", {
          input: { id: "A1", threadId: "t", commentId: "c", replacedBy: ref },
        }),
      ),
    ).toEqual(new Set(["A1", "M1"]));
    expect(
      new Set(
        memoryTargets("route", route, { params, body: { replacedBy: ref } }),
      ),
    ).toEqual(new Set(["A1", "M1"]));
    expect(
      memoryTargets("tool", "withdraw_ask", {
        input: { id: "A1", threadId: "t", commentId: "c" },
      }),
    ).toEqual([]);
    expect(memoryTargets("route", route, { params, body: {} })).toEqual([]);
  });
  it("ignores non-string values", () => {
    expect(
      memoryTargets("tool", "delete_artifact", { input: { id: 5 } }),
    ).toEqual([]);
  });
  it("an exempt entry names nothing", () => {
    expect(
      memoryTargets("tool", "bus_role_propose", { input: { id: "A1" } }),
    ).toEqual([]);
    expect(
      memoryTargets("route", "PUT /api/v1/uploads/:uploadId", {
        params: { uploadId: "u" },
      }),
    ).toEqual([]);
  });
  it("an unclassified name throws, including inherited keys", () => {
    expect(() => memoryTargets("tool", "nope", {})).toThrow(/unclassified/);
    expect(() => memoryTargets("route", "GET /x", {})).toThrow(/unclassified/);
    expect(() => memoryTargets("tool", "constructor", {})).toThrow(
      /unclassified/,
    );
  });
});
