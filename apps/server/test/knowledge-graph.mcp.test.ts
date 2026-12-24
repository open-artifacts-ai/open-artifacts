import { env } from "cloudflare:workers";
import { KNOWLEDGE_GRAPH_FLAG, newId } from "@oa/shared";
import { describe, expect, it } from "vitest";
import { createPat } from "../src/auth/pat.js";
import type { Env } from "../src/env.js";
import { indexArtifactGraph } from "../src/page-reads/knowledge-graph.js";
import { publish } from "../src/services/artifacts.js";
import { getUser } from "../src/services/users.js";
import { login } from "./helpers.js";
import { close, connect, textOf, tool } from "./mcp-helpers.js";

const E = env as unknown as Env;
const kgTools = [
  "get_backlinks",
  "list_entities",
  "get_entity_timeline",
  "link_artifacts",
  "tag_entity",
];

async function makeMember(prefix: string, domain: string) {
  const { userId } = await login(
    `${prefix}-${newId().slice(0, 6)}@${domain}`,
    "member",
  );
  const user = await getUser(E, userId);
  if (!user) throw new Error("Failed to load test user");
  return user;
}

describe("Knowledge Graph MCP tools (#5718)", () => {
  it("omits tools from tools/list and fails closed when knowledge.graph is off", async () => {
    const user = await makeMember("kg-mcp-off", "acme.example");
    const { token } = await createPat(E, user.id, "kg-off");
    const client = await connect(token, {
      env: { ...E, FLAG_OVERRIDES: `${KNOWLEDGE_GRAPH_FLAG}=false` },
    });
    try {
      const listed = await client.listTools();
      const names = listed.tools.map((t) => t.name);
      for (const name of kgTools) {
        expect(names).not.toContain(name);
      }
      const res = await tool(client, "list_entities", {});
      expect(res.isError).toBe(true);
    } finally {
      await close(client);
    }
  });

  it("exposes tools and supports backlinks, lineage, tagging, review, and timelines when on", async () => {
    const user = await makeMember("kg-mcp-on", "finqore.example");
    const other = await makeMember("kg-mcp-other", "other.example");
    const onEnv: Env = {
      ...E,
      FLAG_OVERRIDES: `${KNOWLEDGE_GRAPH_FLAG}=true`,
    };

    const older = await publish(
      E,
      user,
      { format: "markdown", title: "Discovery Call", content: "hi" } as never,
      null,
    );
    const newer = await publish(
      E,
      user,
      { format: "markdown", title: "Final Proposal", content: "hi" } as never,
      null,
    );
    const privateOther = await publish(
      E,
      other,
      { format: "markdown", title: "Other Private", content: "hi" } as never,
      null,
    );

    await indexArtifactGraph(onEnv, newer.id, {
      bodyText: `Builds on /a/${older.id}`,
    });
    await indexArtifactGraph(onEnv, privateOther.id, {
      bodyText: `Secret /a/${older.id} contact x@hidden.example`,
    });

    const { token } = await createPat(E, user.id, "kg-on");
    const client = await connect(token, { env: onEnv });
    try {
      const listed = await client.listTools();
      const names = listed.tools.map((t) => t.name);
      for (const name of kgTools) {
        expect(names).toContain(name);
      }

      // Link supersedes lineage.
      const linkRes = await tool(client, "link_artifacts", {
        action: "link",
        sourceArtifactId: newer.id,
        targetArtifactId: older.id,
      });
      expect(linkRes.isError, textOf(linkRes)).toBeFalsy();

      // Backlinks show ONLY user's readable artifact (zero leak from other user!).
      const blRes = await tool(client, "get_backlinks", {
        artifactId: older.id,
      });
      expect(blRes.isError, textOf(blRes)).toBeFalsy();
      expect(blRes.structuredContent).toMatchObject({
        total: 1,
        backlinks: [{ sourceArtifactId: newer.id }],
        supersededBy: [{ artifactId: newer.id }],
      });

      // Tag capture_ai suggestion -> confirm -> visible in timeline.
      const tagRes = await tool(client, "tag_entity", {
        action: "tag",
        artifactId: newer.id,
        kind: "company",
        displayName: "acme-corp.example",
        source: "capture_ai",
      });
      expect(tagRes.isError, textOf(tagRes)).toBeFalsy();
      const tagged = tagRes.structuredContent as {
        entityId: string;
        status: string;
      };
      expect(tagged.status).toBe("suggested");

      const confirmRes = await tool(client, "tag_entity", {
        action: "confirm",
        artifactId: newer.id,
        entityId: tagged.entityId,
      });
      expect(confirmRes.isError, textOf(confirmRes)).toBeFalsy();

      const tlRes = await tool(client, "get_entity_timeline", {
        entity: "domain:acme-corp.example",
      });
      expect(tlRes.isError, textOf(tlRes)).toBeFalsy();
      expect(tlRes.structuredContent).toMatchObject({
        items: [{ artifactId: newer.id }],
      });

      // Cannot probe another user's private entity.
      const hiddenRes = await tool(client, "get_entity_timeline", {
        entity: "domain:hidden.example",
      });
      expect(hiddenRes.isError).toBe(true);
    } finally {
      await close(client);
    }
  });
});
