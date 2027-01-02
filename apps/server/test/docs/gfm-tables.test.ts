// #6117: Full GFM + tables through publish_artifact (format: "doc"), edit_doc,
// DocRoom Yjs sync, and saved version HTML/Markdown snapshots.
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import {
  docFragment,
  docFromJSON,
  docToMarkdown,
  markdownToDoc,
  yXmlFragmentToDoc,
} from "@oa/doc-schema";
import { type Member, newId, R } from "@oa/shared";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import * as Y from "yjs";
import { createApp } from "../../src/app.js";
import { createPat } from "../../src/auth/pat.js";
import { docToHtml } from "../../src/docs/render.js";
import type { DocRoom } from "../../src/docs/room.js";
import { DOC_SWITCH } from "../../src/services/doc-switch.js";
import { getUser } from "../../src/services/users.js";
import { api, login } from "../helpers.js";
import { connect as mcpConnect, textOf, tool } from "../mcp-helpers.js";

const app = createApp();
const tag = newId().slice(0, 6).toLowerCase();
let owner: { cookie: string; userId: string; member: Member };
let ownerPat: string;
const savedDocSwitch = DOC_SWITCH.creation;
DOC_SWITCH.creation = true;
const savedPlan = (env as { PLAN?: string }).PLAN;

beforeAll(async () => {
  (env as { PLAN?: string }).PLAN = "paid";
  const o = await login(`gfm-o-${tag}@x.com`);
  const om = await getUser(env, o.userId);
  if (!om) throw new Error("no user");
  owner = { ...o, member: om };
  ownerPat = (await createPat(env, owner.userId, "GFM Bot")).token;
});

afterAll(() => {
  (env as { PLAN?: string }).PLAN = savedPlan;
  DOC_SWITCH.creation = savedDocSwitch;
});

const CUSTOMER_GFM_DOC = `# Integration Spec

#### Endpoint Matrix

| Field | Type | Required | Notes |
| :--- | :---: | :---: | ---: |
| \`event_id\` | \`string\` | **Yes** | See https://example.com/spec |
| \`payload\` | \`object\` | ~~No~~ | Supports \`a \\| b\` values[^1] |

> [!WARNING]
> Always verify signatures before processing.

- [x] Schema reviewed
- Pending load test
- [ ] Enable webhook

[^1]: Pipe characters inside code cells are escaped cleanly.
`;

async function fileText(id: string, version: number, path: string) {
  const row = await env.DB.prepare(
    "select manifest from versions where artifact_id = ? and version = ?",
  )
    .bind(id, version)
    .first<{ manifest: string }>();
  const files = JSON.parse(row?.manifest ?? "[]") as {
    path: string;
    key: string;
  }[];
  const entry = files.find((f) => f.path === path);
  if (!entry) return null;
  const obj = await env.FILES.get(entry.key);
  return obj ? obj.text() : null;
}

describe("Docs full GFM + tables over publish_artifact, edit_doc, and DocRoom (#6117)", () => {
  it("publishes a GFM table Doc via MCP publish_artifact, syncs through DocRoom Yjs, and edits via edit_doc", async () => {
    const client = await mcpConnect(ownerPat);
    try {
      const pubRes = await tool(client, "publish_artifact", {
        title: "GFM Table Spec",
        format: "doc",
        content: CUSTOMER_GFM_DOC,
      });
      const pubText = textOf(pubRes);
      const idMatch = /\/a\/([A-Za-z0-9_-]+)/.exec(pubText);
      const artifactId = idMatch?.[1];
      expect(artifactId).toBeTruthy();
      if (!artifactId) return;

      // Verify DocRoom Yjs state holds real table, H4, alert, mixed list, footnote nodes.
      const ns = env.DOC_ROOM;
      if (!ns) throw new Error("DOC_ROOM unbound");
      const stub = ns.get(ns.idFromName(artifactId));
      const stateBytes = await runInDurableObject(
        stub,
        async (room: DocRoom) => {
          const st = await room.state(`u:${owner.userId}`);
          if ("refused" in st) throw new Error(st.refused);
          return st.update;
        },
      );
      const ydoc = new Y.Doc();
      Y.applyUpdate(ydoc, stateBytes);
      const pmDoc = yXmlFragmentToDoc(docFragment(ydoc));
      const types = new Set<string>();
      pmDoc.descendants((n) => {
        types.add(n.type.name);
        return true;
      });
      expect(types.has("table")).toBe(true);
      expect(types.has("tableRow")).toBe(true);
      expect(types.has("tableHeader")).toBe(true);
      expect(types.has("tableCell")).toBe(true);
      expect(types.has("footnoteDef")).toBe(true);
      expect(types.has("footnoteRef")).toBe(true);
      const exported = docToMarkdown(pmDoc);
      expect(exported).toContain("#### Endpoint Matrix");
      expect(exported).toContain("| `event_id` | `string` | **Yes** |");
      expect(exported).toContain("> [!WARNING]");
      expect(exported).toContain("[^1]: Pipe characters inside code cells");
      ydoc.destroy();

      // Edit a table cell and mixed-list item via edit_doc and verify lossless round-trip.
      const editRes = await tool(client, "edit_doc", {
        id: artifactId,
        ops: [
          {
            op: "replace",
            quote: "Pending load test",
            with: "Load test complete",
          },
          {
            op: "replace",
            quote: "event_id",
            with: "delivery_id",
          },
        ],
      });
      expect(editRes.isError).not.toBe(true);

      const getRes = await tool(client, "get_artifact", {
        id: artifactId,
        includeContent: true,
      });
      const body = String(getRes.structuredContent?.content ?? "");
      expect(body).toContain("| `delivery_id` | `string` | **Yes** |");
      expect(body).toContain("- Load test complete");
    } finally {
      await client.close();
    }
  });

  it("creates a GFM table Doc via REST POST /api/v1/artifacts and renders table HTML in saved version", async () => {
    const r = await api(app, R.artifacts, owner.cookie, {
      method: "POST",
      body: {
        title: "REST Table Doc",
        format: "doc",
        content: CUSTOMER_GFM_DOC,
      },
    });
    expect(r.status).toBe(201);
    const { id } = (await r.json()) as { id: string };

    // Initial v1 doc.md preserves table and full GFM syntax.
    const mdText = await fileText(id, 1, "doc.md");
    expect(mdText).toContain("| `event_id` | `string` | **Yes** |");
    expect(mdText).toContain("#### Endpoint Matrix");
    expect(mdText).toContain("> [!WARNING]");

    // Hydrate DocRoom from v1 doc.md, save v2, and verify index.html renders real table/alert/footnote HTML.
    const ns = env.DOC_ROOM;
    if (!ns) throw new Error("DOC_ROOM unbound");
    const stub = ns.get(ns.idFromName(id));
    await runInDurableObject(stub, async (room: DocRoom) => {
      await room.state(`u:${owner.userId}`);
      await room.saveVersion({
        name: "With GFM table",
        by: { kind: "person", key: owner.userId, userId: owner.userId },
      });
    });
    const html = await fileText(id, 2, "index.html");
    expect(html).toContain('<div class="oa-table-wrap"><table><thead>');
    expect(html).toContain("<h4>Endpoint Matrix</h4>");
    expect(html).toContain('data-alert="warning"');
    expect(html).toContain('data-footnote-def="1"');
  });

  it("renders persisted table width presets and custom pixel widths cleanly in static doc HTML (#6207)", () => {
    const { json } = markdownToDoc(CUSTOMER_GFM_DOC);
    const withWidth = (width: unknown) => ({
      ...json,
      content: (json.content ?? []).map((n) =>
        n.type === "table" ? { ...n, attrs: { width } } : n,
      ),
    });

    const fitHtml = docToHtml(docFromJSON(withWidth("fit")).toJSON(), "Fit");
    expect(fitHtml).toContain('<div class="oa-table-wrap"><table><thead>');

    const wideHtml = docToHtml(docFromJSON(withWidth("wide")).toJSON(), "Wide");
    expect(wideHtml).toContain(
      '<div class="oa-table-wrap" data-width="wide"><table><thead>',
    );

    const fullHtml = docToHtml(docFromJSON(withWidth("full")).toJSON(), "Full");
    expect(fullHtml).toContain(
      '<div class="oa-table-wrap" data-width="full"><table><thead>',
    );

    const customHtml = docToHtml(
      docFromJSON(withWidth("920px")).toJSON(),
      "Custom",
    );
    expect(customHtml).toContain(
      '<div class="oa-table-wrap" data-width="920px" style="--oa-table-w:920px"><table><thead>',
    );

    // Unknown / untrusted raw JSON value falls back safely to Fit.
    const unknownHtml = docToHtml(withWidth('999px" onclick="x()'), "Unknown");
    expect(unknownHtml).toContain('<div class="oa-table-wrap"><table><thead>');
    expect(unknownHtml).not.toContain("onclick");
  });
});
