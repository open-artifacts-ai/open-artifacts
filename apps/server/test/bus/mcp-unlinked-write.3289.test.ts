// #3289: an unlinked agent's first write carries a plain "not linked: <reason>, <what to do>"
// line in structuredContent.notLinked (visible to Claude Code, which reads structuredContent)
// as well as content[], and once the daemon binds the same proof hash, the next write with
// the exact same header succeeds linked with no /mcp reconnect and no warning.
import {
  BUS_CAPS,
  type ClientFrame,
  LINK_PROOF_HEADER,
} from "@oa/bus-protocol";
import { describe, expect, it } from "vitest";
import { createPat } from "../../src/auth/pat.js";
import { sha256Hex } from "../../src/util/crypto.js";
import { close, connect, textOf, tool } from "../mcp-helpers.js";
import {
  daemon,
  e,
  hello,
  machine,
  member,
  ns,
  up,
  waitFor,
} from "./helpers.js";

let seq = 0;
const proofOf = () =>
  `${"q".repeat(11)}${crypto.randomUUID().replaceAll("-", "")}`;

describe("unlinked write plain notice & seamless relink (#3289)", () => {
  it("first write with unbound proof exposes 'not linked: <reason>, <what to do>' in structuredContent.notLinked; after link_bind, the same proof links without /mcp reconnect", async () => {
    const m = await member();
    const mach = await machine("Laptop", m.userId);
    const d = await daemon(mach.token);
    d.send({ ...hello(`h${++seq}`), caps: [BUS_CAPS.link] } as ClientFrame);
    await waitFor(d, "hello_ok");
    const ref = `claude-ref-${++seq}`;
    d.send(up(`u${++seq}`, ref, `Design${seq}`, ns("retry")));
    await waitFor(d, "agent_ok");

    const proof = proofOf();
    const pat = await createPat(e, m.userId, "claude-pat");
    const client = await connect(pat.token, {
      env: e,
      headers: { [LINK_PROOF_HEADER]: proof },
    });
    try {
      // Write 1 while daemon has not yet bound the spooled proof hash.
      const first = await tool(client, "publish_artifact", {
        title: "Before bind",
        format: "markdown",
        content: "v1",
      });
      expect(first.isError, textOf(first)).toBeFalsy();
      const firstSc = first.structuredContent as {
        id: string;
        notLinked?: string;
      };
      expect(firstSc.notLinked).toMatch(
        /^not linked: no bus session holds this connection's proof, .+/i,
      );
      expect(firstSc.notLinked).toContain("/mcp");
      expect(textOf(first)).toContain("isn't linked to its bus session");

      // Reads never carry notLinked.
      const read = await tool(client, "get_artifact", { id: firstSc.id });
      expect(read.isError, textOf(read)).toBeFalsy();
      expect(
        (read.structuredContent as { notLinked?: string }).notLinked,
      ).toBeUndefined();

      // Daemon retries and binds the hash for the same proof Claude already holds.
      d.send({
        v: 1,
        id: `b${++seq}`,
        type: "link_bind",
        agent_ref: ref,
        hash: await sha256Hex(proof),
      } as never);
      await waitFor(d, "link_bound");

      // Write 2 with the exact same client/header (zero /mcp reconnect): now linked!
      const second = await tool(client, "add_comment", {
        id: firstSc.id,
        body: "Now linked automatically",
      });
      expect(second.isError, textOf(second)).toBeFalsy();
      expect(
        (second.structuredContent as { notLinked?: string }).notLinked,
      ).toBeUndefined();
      expect(textOf(second)).not.toContain("isn't linked");

      const comments = await tool(client, "list_comments", { id: firstSc.id });
      const threads = (
        comments.structuredContent as {
          threads: { comments: { author: { linked?: boolean } }[] }[];
        }
      ).threads;
      expect(threads[0]?.comments[0]?.author.linked).toBe(true);
    } finally {
      await close(client);
    }
  });

  it("first write with no proof also carries structuredContent.notLinked", async () => {
    const m = await member();
    const mach = await machine("Laptop", m.userId);
    const d = await daemon(mach.token);
    d.send({ ...hello(`h${++seq}`), caps: [BUS_CAPS.link] } as ClientFrame);
    await waitFor(d, "hello_ok");

    const pat = await createPat(e, m.userId, "claude-no-proof");
    const client = await connect(pat.token, { env: e });
    try {
      const pub = await tool(client, "publish_artifact", {
        title: "No proof",
        format: "markdown",
        content: "v1",
      });
      expect(pub.isError, textOf(pub)).toBeFalsy();
      const sc = pub.structuredContent as { notLinked?: string };
      expect(sc.notLinked).toMatch(
        /^not linked: this connection sent no link proof, .+/i,
      );
      expect(sc.notLinked).toContain("oa-bus doctor");
    } finally {
      await close(client);
    }
  });
});
