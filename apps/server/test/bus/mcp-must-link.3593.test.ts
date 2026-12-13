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

      const picture = await tool(bare, "create_comment_picture", {
        id: (ok.structuredContent as { id: string }).id,
        type: "image/png",
        bytes: 1,
      });
      expect(picture.isError).toBe(true);
      expect(textOf(picture)).toMatch(/^not_linked: /);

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

  it("an authorization denial wins over the link refusal; the authorized write is still refused (#3593 review)", async () => {
    // A: another member's private artifact.
    const a = await member();
    const aPat = await createPat(e, a.userId, "owner");
    const ac = await connect(aPat.token, { env: e });
    let aId: string;
    try {
      const r = await tool(ac, "publish_artifact", pub("Owner private"));
      expect(r.isError, textOf(r)).toBeFalsy();
      aId = (r.structuredContent as { id: string }).id;
    } finally {
      await close(ac);
    }
    // B: a member with a bus machine, hub down (verdict unknown).
    const b = await bound(proofOf());
    const bPat = await createPat(e, b.userId, "intruder");
    const c = await connect(bPat.token, { env: downHub() });
    try {
      const denied = await tool(c, "publish_artifact", {
        id: aId,
        format: "markdown",
        content: "v2",
      });
      expect(denied.isError).toBe(true);
      expect(textOf(denied)).not.toMatch(/^not_linked: /);
      expect(textOf(denied)).toMatch(/^(not_found|forbidden):/);
      const own = await tool(c, "publish_artifact", pub("Own write"));
      expect(own.isError).toBe(true);
      expect(textOf(own)).toMatch(/^not_linked: /);

      // Parity: A's private artifact, an id nobody has, and A's outstanding
      // reservation all get the one and the same denial (no existence leak).
      const ac2 = await connect(aPat.token, { env: e });
      let aReserved: string;
      try {
        const up = await tool(ac2, "create_upload", {
          path: "index.md",
          size: 2,
        });
        expect(up.isError, textOf(up)).toBeFalsy();
        aReserved = (up.structuredContent as { artifactId: string }).artifactId;
      } finally {
        await close(ac2);
      }
      const attempt = async (id: string) =>
        textOf(
          await tool(c, "publish_artifact", {
            id,
            format: "markdown",
            content: "v2",
          }),
        );
      const privateText = await attempt(aId);
      expect(privateText).toMatch(/^(not_found|forbidden):/);
      expect(await attempt(`zz${aId.slice(2)}`)).toBe(privateText);
      expect(await attempt(aReserved)).toBe(privateText);
    } finally {
      await close(c);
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

/**
 * #3593 review: proof lookup works but the must-link registration (the
 * linkVerdict RPC) fails. The linked write must not be acknowledged, or the
 * must-link state is lost and a later proof-less write goes through.
 */
const flakyVerdict = (state: { down: boolean }) => {
  const real = e.BUS_HUB as unknown as DurableObjectNamespace;
  return {
    ...e,
    BUS_HUB: {
      idFromName: (n: string) => real.idFromName(n),
      newUniqueId: () => real.newUniqueId(),
      get: (id: DurableObjectId) => {
        const stub = real.get(id) as unknown as Record<string, unknown>;
        return new Proxy(stub, {
          get: (t, k) => {
            if (k === "linkVerdict" && state.down)
              return () => Promise.reject(new Error("registration failed"));
            // RPC stubs answer any name; call through the stub itself.
            return typeof k === "string" && k !== "then"
              ? (...args: unknown[]) =>
                  (t as Record<string, (...a: unknown[]) => unknown>)[k]?.(
                    ...args,
                  )
              : Reflect.get(t, k);
          },
        });
      },
    },
  };
};

describe("must-link registration failure (#3593 review)", () => {
  it("a linked write whose registration fails is refused; after recovery the link is recorded and a proof-less write is refused", async () => {
    const proof = proofOf();
    const m = await bound(proof);
    const pat = await createPat(e, m.userId, "flaky-registration");
    const state = { down: true };
    const env = flakyVerdict(state);
    const linked = await connect(pat.token, {
      env,
      headers: { [LINK_PROOF_HEADER]: proof },
    });
    const bare = await connect(pat.token, { env });
    try {
      const fault = await tool(linked, "publish_artifact", pub("Fault write"));
      expect(fault.isError).toBe(true);
      expect(textOf(fault)).toMatch(/^not_linked: /);
      expect(textOf(fault)).toContain("Nothing was written");
      expect(fault.structuredContent).toMatchObject({ retryable: true });
      // Nothing recorded on the hub, nothing written.
      expect((await (await hubOf(m.userId)).linkReport()).creds).toEqual([]);

      state.down = false;
      const ok = await tool(linked, "publish_artifact", pub("Recovered write"));
      expect(ok.isError, textOf(ok)).toBeFalsy();
      expect(
        (await (await hubOf(m.userId)).linkReport()).creds.map((c) => c.cred),
      ).toEqual([expect.stringMatching(/^token:/)]);

      const anon = await tool(bare, "publish_artifact", pub("Bare write"));
      expect(anon.isError).toBe(true);
      expect(textOf(anon)).toMatch(/^not_linked: /);

      const seen = await titles(bare);
      expect(seen).toContain("Recovered write");
      expect(seen).not.toContain("Fault write");
      expect(seen).not.toContain("Bare write");
    } finally {
      await close(linked);
      await close(bare);
    }
  });
});

describe("must-link refusal keeps the normal write path's target semantics (#3593 review)", () => {
  it("a reserved first publish that lost its proof is refused retryable; the reservation stays; the relinked retry publishes", async () => {
    const proof = proofOf();
    const m = await bound(proof);
    const pat = await createPat(e, m.userId, "reserved-first");
    const linked = await connect(pat.token, {
      env: e,
      headers: { [LINK_PROOF_HEADER]: proof },
    });
    const bare = await connect(pat.token, { env: e });
    try {
      const up = await tool(linked, "create_upload", {
        path: "index.md",
        size: 2,
      });
      expect(up.isError, textOf(up)).toBeFalsy();
      const id = (up.structuredContent as { artifactId: string }).artifactId;
      const body = { id, title: "Reserved", format: "markdown", content: "v1" };

      const refused = await tool(bare, "publish_artifact", body);
      expect(refused.isError).toBe(true);
      expect(textOf(refused)).toMatch(/^not_linked: /);
      expect(refused.structuredContent).toMatchObject({ retryable: true });
      const row = (sql: string) => e.DB.prepare(sql).bind(id).first();
      expect(
        await row("select 1 as x from reserved_artifacts where id = ?"),
      ).not.toBeNull();
      expect(await row("select 1 as x from artifacts where id = ?")).toBeNull();

      const ok = await tool(linked, "publish_artifact", body);
      expect(ok.isError, textOf(ok)).toBeFalsy();
      expect((ok.structuredContent as { id: string }).id).toBe(id);
    } finally {
      await close(linked);
      await close(bare);
    }
  });
});
