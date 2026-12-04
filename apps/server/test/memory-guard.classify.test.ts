// #1218: the memory guard's classification (not wired; the runtime check comes
// with folders slice 1). Like mcp.write-tools.3593.test.ts, it fails until a
// new tool or write route is classified.
import { describe, expect, it } from "vitest";
import { ROUTE_POLICY, TOOL_POLICY } from "../src/auth/route-policy.js";
import {
  MEMORY_GUARD_ROUTES,
  MEMORY_GUARD_TOOLS,
  memoryTargets,
} from "../src/mcp/memory-guard.js";
import { TOOL_DEFS } from "../src/mcp/tool-defs.js";
import { READ_TOOLS } from "../src/mcp/write-tools.js";

const shapeOf = (name: string): Record<string, unknown> => {
  const def = TOOL_DEFS.find((d) => d.name === name);
  // biome-ignore lint/suspicious/noExplicitAny: zod object shape
  return (def?.inputSchema as any)?.shape ?? {};
};

/** Write routes that can touch an artifact: under /artifacts or /uploads. */
const touchesArtifact = (key: string): boolean => {
  const [method, path = ""] = key.split(" ");
  if (method === "GET" || method === "HEAD") return false;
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
        if (!(t in shapeOf(name))) bad.push(`${name}.${t}`);
    }
    expect(bad).toEqual([]);
  });

  it("every exempt entry gives a reason", () => {
    for (const e of [
      ...Object.values(MEMORY_GUARD_TOOLS),
      ...Object.values(MEMORY_GUARD_ROUTES),
    ])
      if ("exempt" in e) expect(e.exempt.length).toBeGreaterThan(10);
  });

  it("guards comments, chat, asks, data and uploads on a memory item", () => {
    for (const t of [
      "add_comment",
      "edit_comment",
      "resolve_comment",
      "post_chat",
      "withdraw_ask",
      "place_ask",
      "remove_ask_slot",
      "artifact_data_set",
      "artifact_data_update",
      "artifact_data_delete",
      "create_upload",
      "edit_doc",
    ])
      expect(MEMORY_GUARD_TOOLS[t], t).toHaveProperty("targets");
  });
});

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
          // The only body-targeted route is the upload reservation.
          if (!(t.slice(5) in shapeOf("create_upload")))
            bad.push(`${key} ${t}`);
        } else bad.push(`${key} ${t}`);
      }
    }
    expect(bad).toEqual([]);
  });

  it("guards the memory-specific writes on a memory item", () => {
    for (const k of [
      "POST /api/v1/artifacts/:id/comments",
      "POST /api/v1/artifacts/:id/chat",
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
    ])
      expect(MEMORY_GUARD_ROUTES[k], k).toHaveProperty("targets");
  });
});

describe("memoryTargets (#1218)", () => {
  it("tool with id", () => {
    expect(
      memoryTargets("tool", "add_comment", { input: { id: "A1" } }),
    ).toEqual(["A1"]);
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
