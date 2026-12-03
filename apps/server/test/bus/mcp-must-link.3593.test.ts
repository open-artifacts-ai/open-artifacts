// #3593: a credential that has linked once is must-link. Its later write
// that carries no valid proof is refused (not_linked, retryable) before
// anything is written; its reads still work; a credential that never linked,
// or another credential of the same member, stays anonymous and is never
// refused. Driven through the Worker with a real PAT and a real OAuth grant.
import {
  BUS_CAPS,
  type ClientFrame,
  LINK_PROOF_HEADER,
} from "@oa/bus-protocol";
import { describe, expect, it } from "vitest";
import { createPat } from "../../src/auth/pat.js";
import { sha256Hex } from "../../src/util/crypto.js";
import { close, connect, oauthToken, textOf, tool } from "../mcp-helpers.js";
import {
  daemon,
  e,
  hello,
  hubOf,
  machine,
  member,
  ns,
  up,
  waitFor,
} from "./helpers.js";

let seq = 0;
const proofOf = () =>
  `${"m".repeat(11)}${crypto.randomUUID().replaceAll("-", "")}`;

/** A member with a connected machine and one agent whose proof is bound. */
async function bound(proof: string) {
  const m = await member();
  const mach = await machine("Laptop", m.userId);
  const d = await daemon(mach.token);
  d.send({ ...hello(`h${++seq}`), caps: [BUS_CAPS.link] } as ClientFrame);
  await waitFor(d, "hello_ok");
  const ref = `ml-ref-${++seq}`;
  d.send(up(`u${++seq}`, ref, `Lead${seq}`, ns("mustlink")));
  await waitFor(d, "agent_ok");
  d.send({
    v: 1,
    id: `b${++seq}`,
    type: "link_bind",
    agent_ref: ref,
    hash: await sha256Hex(proof),
  } as never);
  await waitFor(d, "link_bound");
  return m;
}

const pub = (title: string) => ({
  title,
  format: "markdown",
  content: "v1",
});
const titles = async (c: Awaited<ReturnType<typeof connect>>) => {
  const r = await tool(c, "list_artifacts", {});
  return JSON.stringify(r.structuredContent);
};

describe("must-link sessions (#3593)", () => {
  it("a never-linked PAT's unlinked write succeeds with the note, as before", async () => {
    const m = await bound(proofOf());
    const pat = await createPat(e, m.userId, "never-linked");
    const c = await connect(pat.token, { env: e });
    try {
      const r = await tool(c, "publish_artifact", pub("Anon write"));
      expect(r.isError, textOf(r)).toBeFalsy();
      expect((r.structuredContent as { notLinked?: string }).notLinked).toMatch(
        /^not linked: /,
      );
    } finally {
      await close(c);
    }
  });

  it("after one linked call, a proof-less write through the SAME PAT is refused and writes nothing; reads work", async () => {
    const proof = proofOf();
    const m = await bound(proof);
    const pat = await createPat(e, m.userId, "linked-once");
    const linked = await connect(pat.token, {
      env: e,
      headers: { [LINK_PROOF_HEADER]: proof },
    });
    const bare = await connect(pat.token, { env: e });
    try {
      const ok = await tool(linked, "publish_artifact", pub("Linked write"));
      expect(ok.isError, textOf(ok)).toBeFalsy();
      expect(
        (ok.structuredContent as { notLinked?: string }).notLinked,
      ).toBeUndefined();

      const refused = await tool(
        bare,
        "publish_artifact",
        pub("Refused write"),
      );
      expect(refused.isError).toBe(true);
      expect(textOf(refused)).toMatch(/^not_linked: /);
      expect(textOf(refused)).toContain("Nothing was written");
      expect(textOf(refused)).toContain("Retry");
      expect(textOf(refused)).toContain("/mcp");
      expect(refused.structuredContent).toMatchObject({ retryable: true });
      expect(
        (refused.structuredContent as { notLinked: string }).notLinked,
      ).toMatch(/^not linked: /);
      // Another write tool is refused the same way.
      const c2 = await tool(bare, "add_comment", {
        id: (ok.structuredContent as { id: string }).id,
        body: "hello",
      });
      expect(c2.isError).toBe(true);
      expect(textOf(c2)).toMatch(/^not_linked: /);

      // Reads are never refused, and nothing was written.
      const seen = await titles(bare);
      expect(seen).toContain("Linked write");
      expect(seen).not.toContain("Refused write");
      const g = await tool(bare, "get_artifact", {
        id: (ok.structuredContent as { id: string }).id,
      });
      expect(g.isError, textOf(g)).toBeFalsy();

      // The hub recorded the refused writes as misses of this PAT.
      const report = await (await hubOf(m.userId)).linkReport();
      expect(report.creds.map((x) => x.cred)).toEqual([
        expect.stringMatching(/^token:/),
      ]);
      expect(report.misses.length).toBeGreaterThanOrEqual(2);

      // Linking again (a reconnect with the proof) lifts it.
      const again = await tool(linked, "publish_artifact", pub("Linked again"));
      expect(again.isError, textOf(again)).toBeFalsy();
    } finally {
      await close(bare);
      await close(linked);
    }
  });

  it("a different PAT of the same member that never linked stays anonymous and is not refused", async () => {
    const proof = proofOf();
    const m = await bound(proof);
    const a = await createPat(e, m.userId, "a");
    const b = await createPat(e, m.userId, "b");
    const ca = await connect(a.token, {
      env: e,
      headers: { [LINK_PROOF_HEADER]: proof },
    });
    const cb = await connect(b.token, { env: e });
    try {
      expect(
        (await tool(ca, "publish_artifact", pub("A"))).isError,
      ).toBeFalsy();
      const r = await tool(cb, "publish_artifact", pub("B anonymous"));
      expect(r.isError, textOf(r)).toBeFalsy();
      expect((r.structuredContent as { notLinked?: string }).notLinked).toMatch(
        /^not linked: /,
      );
    } finally {
      await close(ca);
      await close(cb);
    }
  });

  it("an OAuth grant is must-link per grant too", async () => {
    const proof = proofOf();
    const m = await bound(proof);
    const row = await e.DB.prepare("select email from users where id = ?")
      .bind(m.userId)
      .first<{ email: string }>();
    const { accessToken } = await oauthToken(row?.email ?? "", "Agent", {
      cookie: m.cookie,
      userId: m.userId,
    });
    const linked = await connect(accessToken, {
      env: e,
      headers: { [LINK_PROOF_HEADER]: proof },
    });
    const bare = await connect(accessToken, { env: e });
    try {
      expect(
        (await tool(linked, "publish_artifact", pub("G1"))).isError,
      ).toBeFalsy();
      const r = await tool(bare, "publish_artifact", pub("G2"));
      expect(r.isError).toBe(true);
      expect(textOf(r)).toMatch(/^not_linked: /);
    } finally {
      await close(bare);
      await close(linked);
    }
  });
});

/**
 * #3593 review: a hub that cannot answer (rejects every RPC) must not let an
 * unproven write through anonymously. The real D1 stays; only BUS_HUB fails.
 */
const downHub = () => {
  const real = e.BUS_HUB as unknown as DurableObjectNamespace;
  const stub = new Proxy(
    {},
    {
      get: (_t, k) =>
        k === "then" ? undefined : () => Promise.reject(new Error("hub down")),
    },
  );
  return {
    ...e,
    BUS_HUB: {
      idFromName: (n: string) => real.idFromName(n),
      newUniqueId: () => real.newUniqueId(),
      get: () => stub,
    },
  };
};

describe("must-link when the hub cannot answer (#3593 review)", () => {
  it("a member with a bus machine: the unproven write is refused as retryable and writes nothing; reads work", async () => {
    const m = await bound(proofOf());
    const pat = await createPat(e, m.userId, "hub-down");
    const c = await connect(pat.token, { env: downHub() });
    try {
      const r = await tool(c, "publish_artifact", pub("Hub down write"));
      expect(r.isError).toBe(true);
      expect(textOf(r)).toMatch(/^not_linked: /);
      expect(textOf(r)).toContain("Nothing was written");
      expect(r.structuredContent).toMatchObject({ retryable: true });
      const read = await tool(c, "list_artifacts", {});
      expect(read.isError, textOf(read)).toBeFalsy();
    } finally {
      await close(c);
    }
    const ok = await connect(pat.token, { env: e });
    try {
      expect(await titles(ok)).not.toContain("Hub down write");
    } finally {
      await close(ok);
    }
  });

  it("a member with no bus machine: nothing could have linked, so the write goes ahead", async () => {
    const m = await member();
    const pat = await createPat(e, m.userId, "no-machine");
    const c = await connect(pat.token, { env: downHub() });
    try {
      const r = await tool(c, "publish_artifact", pub("No machine write"));
      expect(r.isError, textOf(r)).toBeFalsy();
    } finally {
      await close(c);
    }
  });
});
