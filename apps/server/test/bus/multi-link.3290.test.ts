// #3290: a session authed to a second instance links on its VERY FIRST write
// (proof_seen -> guest_up + link_bind, event-driven wait, zero sleeps), and
// every linking failure explains why in plain words on the write result
// instead of a silent "not linked".
import { runInDurableObject } from "cloudflare:test";
import {
  BUS_CAPS,
  type ClientFrame,
  LINK_PROOF_HEADER,
  LINK_WHY_HEADER,
} from "@oa/bus-protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createPat } from "../../src/auth/pat.js";
import type { BusHub } from "../../src/bus/hub.js";
import { createServer } from "../../src/mcp/server.js";
import { linkRequest } from "../../src/services/bus.js";
import { getUser } from "../../src/services/users.js";
import { close, connect, textOf, tool } from "../mcp-helpers.js";
import {
  type Daemon,
  daemon,
  e,
  framesSeen,
  hello,
  hubOf,
  machine,
  member,
  waitFor,
} from "./helpers.js";

afterEach(() => vi.restoreAllMocks());

let seq = 0;
const id = (p: string) => `${p}${++seq}`;
const proofOf = () =>
  `${"m".repeat(11)}${crypto.randomUUID().replaceAll("-", "")}`;
const NOTE = /isn't linked to its bus session/;
const GUEST_CAPS = [
  BUS_CAPS.link,
  BUS_CAPS.guest,
  BUS_CAPS.noticeMeta,
  BUS_CAPS.ids,
];

async function connectGuestDaemon(userId: string) {
  const mach = await machine("Laptop", userId);
  const d = await daemon(mach.token);
  d.send({ ...hello(id("h")), caps: GUEST_CAPS } as ClientFrame);
  await waitFor(d, "hello_ok");
  return { mach, d };
}

/** Reacts event-driven to `proof_seen` by joining as a guest and binding the hash. */
function autoJoinGuest(d: Daemon, ref: string, name: string) {
  let seen = 0;
  const onMsg = (ev: MessageEvent) => {
    const raw = typeof ev.data === "string" ? ev.data : "";
    if (!raw.includes('"proof_seen"')) return;
    let f: { type?: string; hash?: string };
    try {
      f = JSON.parse(raw);
    } catch {
      return;
    }
    if (f.type !== "proof_seen" || typeof f.hash !== "string") return;
    seen++;
    d.send({
      v: 1,
      id: id("gu"),
      type: "guest_up",
      agent_ref: ref,
      kind: "claude-code",
      proposed_name: name,
    } as ClientFrame);
    d.send({
      v: 1,
      id: id("lb"),
      type: "link_bind",
      agent_ref: ref,
      hash: f.hash,
    } as never);
  };
  d.ws.addEventListener("message", onMsg);
  return {
    count: () => seen,
    stop: () => d.ws.removeEventListener("message", onMsg),
  };
}

async function clientFor(
  userId: string,
  proof?: string,
  extraHeaders?: Record<string, string>,
) {
  const pat = await createPat(e, userId, "claude-code");
  const headers: Record<string, string> = {
    ...(proof === undefined ? {} : { [LINK_PROOF_HEADER]: proof }),
    ...(extraHeaders ?? {}),
  };
  return connect(pat.token, {
    env: e,
    ...(Object.keys(headers).length === 0 ? {} : { headers }),
  });
}

describe("first write on a second instance links immediately (#3290)", () => {
  it("publish_artifact and add_comment link on the very first tools/call under the session's own name", async () => {
    const m = await member();
    const { d } = await connectGuestDaemon(m.userId);
    const guestRef = `g-${"A".repeat(22)}`;
    const watcher = autoJoinGuest(d, guestRef, "OA Product L");
    const proof = proofOf();
    const c = await clientFor(m.userId, proof);
    try {
      // Connect (initialize + notifications/initialized) must NOT send proof_seen (#2793 S3b).
      expect(watcher.count()).toBe(0);

      // VERY FIRST tools/call: publish_artifact links immediately under "OA Product L".
      const pub = await tool(c, "publish_artifact", {
        title: "Cross-instance page",
        format: "markdown",
        content: "hello",
      });
      expect(pub.isError).toBeFalsy();
      expect(textOf(pub)).not.toMatch(NOTE);
      expect(watcher.count()).toBe(1);

      const artId = (pub.structuredContent as { id: string }).id;
      const ver = await e.DB.prepare(
        "select agent_identity from versions where artifact_id = ? and version = 1",
      )
        .bind(artId)
        .first<{ agent_identity: string | null }>();
      expect(ver?.agent_identity).toBeTruthy();
      expect(JSON.parse(ver?.agent_identity as string)).toMatchObject({
        name: "OA Product L",
        kind: "claude-code",
        namespace: "guest",
      });

      // Second write hits agentByProof directly with no extra proof_seen.
      const com = await tool(c, "add_comment", {
        id: artId,
        body: "Linked follow-up",
      });
      expect(com.isError).toBeFalsy();
      expect(textOf(com)).not.toMatch(NOTE);
      expect(watcher.count()).toBe(1);
    } finally {
      watcher.stop();
      await close(c);
      d.close();
    }
  });

  it("links a first-ever add_comment on a second instance after connect and tools/list sent zero proof_seen", async () => {
    const m = await member();
    const { d } = await connectGuestDaemon(m.userId);
    // Seed a page with an unlinked client so the second-instance session's very first tool call is add_comment.
    const seeder = await clientFor(m.userId);
    const seeded = await tool(seeder, "publish_artifact", {
      title: "Target",
      format: "markdown",
      content: "body",
    });
    const artId = (seeded.structuredContent as { id: string }).id;
    await close(seeder);

    const proof = proofOf();
    const watcher = autoJoinGuest(d, `g-${"B".repeat(22)}`, "OA Product L");
    const c = await clientFor(m.userId, proof);
    try {
      await c.listTools();
      expect(watcher.count()).toBe(0);
      expect(framesSeen(d).filter((f) => f.type === "proof_seen")).toEqual([]);

      const com = await tool(c, "add_comment", {
        id: artId,
        body: "First touch comment",
      });
      expect(com.isError).toBeFalsy();
      expect(textOf(com)).not.toMatch(NOTE);
      expect(watcher.count()).toBe(1);

      const list = await tool(c, "list_comments", { id: artId });
      const threads = (
        list.structuredContent as {
          threads: {
            comments: {
              author: {
                kind: string;
                name?: string;
                linked?: boolean;
              };
            }[];
          }[];
        }
      ).threads;
      expect(threads[0]?.comments[0]?.author).toMatchObject({
        kind: "agent",
        name: "OA Product L",
        linked: true,
      });
    } finally {
      watcher.stop();
      await close(c);
      d.close();
    }
  });
});

describe("failure paths say why in plain words, never silent 'not linked' (#3290)", () => {
  it("proof sent to an instance with no approved bus machine says so in plain words; no proof stays silent", async () => {
    const m = await member();
    const withProof = await clientFor(m.userId, proofOf());
    const plain = await clientFor(m.userId);
    try {
      const r1 = await tool(withProof, "publish_artifact", {
        title: "Not added",
        format: "markdown",
        content: "x",
      });
      expect(r1.isError).toBeFalsy();
      expect(textOf(r1)).toMatch(NOTE);
      expect(textOf(r1)).toContain(
        "this computer isn't connected to this instance's bus yet",
      );
      expect(textOf(r1)).toContain("oa-bus add");

      // A member with no bus machine who sends no proof gets no note.
      const r2 = await tool(plain, "publish_artifact", {
        title: "Plain user",
        format: "markdown",
        content: "x",
      });
      expect(r2.isError).toBeFalsy();
      expect(textOf(r2)).not.toMatch(NOTE);
    } finally {
      await close(withProof);
      await close(plain);
    }
  });

  it("machine approved via oa-bus add before daemon ever connects says no bus daemon is connected (with or without proof)", async () => {
    const m = await member();
    // Approved in D1, last_used_at IS NULL (daemon hasn't restarted to connect yet).
    await machine("Laptop", m.userId);
    const withProof = await clientFor(m.userId, proofOf());
    const noProof = await clientFor(m.userId);
    try {
      const r1 = await tool(withProof, "publish_artifact", {
        title: "Pending restart 1",
        format: "markdown",
        content: "x",
      });
      expect(textOf(r1)).toMatch(NOTE);
      expect(textOf(r1)).toContain(
        "no bus daemon is connected to this instance",
      );

      const r2 = await tool(noProof, "publish_artifact", {
        title: "Pending restart 2",
        format: "markdown",
        content: "x",
      });
      expect(textOf(r2)).toMatch(NOTE);
      expect(textOf(r2)).toContain(
        "no bus daemon is connected to this instance",
      );
    } finally {
      await close(withProof);
      await close(noProof);
    }
  });

  it("machine connected earlier whose daemon is now offline says no bus daemon is connected", async () => {
    const m = await member();
    const { d } = await connectGuestDaemon(m.userId);
    d.close();
    await d.closed;
    const c = await clientFor(m.userId, proofOf());
    try {
      const r = await tool(c, "publish_artifact", {
        title: "Offline daemon",
        format: "markdown",
        content: "x",
      });
      expect(textOf(r)).toMatch(NOTE);
      expect(textOf(r)).toContain(
        "no bus daemon is connected to this instance",
      );
    } finally {
      await close(c);
    }
  });

  it("all machines revoked on this instance says the computer's approval was revoked (even for a fresh proof or no proof)", async () => {
    const m = await member();
    const { mach, d } = await connectGuestDaemon(m.userId);
    await e.DB.prepare("update bus_machines set revoked_at = ? where id = ?")
      .bind(Date.now(), mach.id)
      .run();
    await runInDurableObject(await hubOf(m.userId), (i: BusHub) =>
      i.revokeMachine(mach.id),
    );
    await d.closed;

    const withProof = await clientFor(m.userId, proofOf());
    const noProof = await clientFor(m.userId);
    try {
      const r1 = await tool(withProof, "publish_artifact", {
        title: "Revoked 1",
        format: "markdown",
        content: "x",
      });
      expect(textOf(r1)).toMatch(NOTE);
      expect(textOf(r1)).toContain("this computer's approval was revoked");

      const r2 = await tool(noProof, "publish_artifact", {
        title: "Revoked 2",
        format: "markdown",
        content: "x",
      });
      expect(textOf(r2)).toMatch(NOTE);
      expect(textOf(r2)).toContain("this computer's approval was revoked");
    } finally {
      await close(withProof);
      await close(noProof);
    }
  });

  it("daemon connected and ignores proof_seen reports unbound in plain words", async () => {
    const m = await member();
    const { d } = await connectGuestDaemon(m.userId);
    const proof = proofOf();
    const c = await clientFor(m.userId, proof);
    try {
      const r = await tool(c, "publish_artifact", {
        title: "Ignored proof",
        format: "markdown",
        content: "x",
      });
      expect(textOf(r)).toMatch(NOTE);
      expect(textOf(r)).toContain(
        "no bus session holds this connection's proof",
      );
      expect(
        framesSeen(d).some((f) => f.type === "proof_seen" && f.hash === ""),
      ).toBe(false);
      expect(framesSeen(d).filter((f) => f.type === "proof_seen")).toHaveLength(
        1,
      );
    } finally {
      await close(c);
      d.close();
    }
  });

  it("X-OA-Agent-Link-Why reports not_added/revoked on B even with 0 machines while genuine non-bus users stay silent", async () => {
    const m = await member();
    const notAdded = await clientFor(m.userId, undefined, {
      [LINK_WHY_HEADER]: "not_added",
    });
    const revoked = await clientFor(m.userId, undefined, {
      [LINK_WHY_HEADER]: "revoked",
    });
    const junk = await clientFor(m.userId, undefined, {
      [LINK_WHY_HEADER]: "anything-else",
    });
    const plain = await clientFor(m.userId);
    try {
      const pub = await tool(plain, "publish_artifact", {
        title: "Non-bus page",
        format: "markdown",
        content: "hello",
      });
      expect(pub.isError).toBeFalsy();
      expect(textOf(pub)).not.toMatch(NOTE);
      const artId = pub.structuredContent?.id as string;

      // Bus session on A writing to B where machine was never added to B:
      const c1 = await tool(notAdded, "add_comment", {
        id: artId,
        body: "comment from bus session",
      });
      expect(c1.isError).toBeFalsy();
      expect(textOf(c1)).toMatch(NOTE);
      expect(textOf(c1)).toContain(
        "this computer isn't connected to this instance's bus yet",
      );
      expect(textOf(c1)).toContain("oa-bus add");
      // Also visible on structuredContent.notLinked for clients like Claude Code that render structuredContent verbatim.
      expect(
        (c1.structuredContent as { notLinked?: string }).notLinked,
      ).toMatch(
        /^not linked: this computer isn't connected to this instance's bus yet, .+oa-bus add/,
      );

      // Bus session whose lane on B was revoked:
      const c2 = await tool(revoked, "add_comment", {
        id: artId,
        body: "comment from revoked session",
      });
      expect(c2.isError).toBeFalsy();
      expect(textOf(c2)).toMatch(NOTE);
      expect(textOf(c2)).toContain("this computer's approval was revoked");

      // Unrecognized header value is ignored (treated as no_proof -> silent).
      const c3 = await tool(junk, "add_comment", {
        id: artId,
        body: "comment with junk header",
      });
      expect(c3.isError).toBeFalsy();
      expect(textOf(c3)).not.toMatch(NOTE);

      // Genuine non-bus user stays silent on add_comment too.
      const c4 = await tool(plain, "add_comment", {
        id: artId,
        body: "comment from non-bus user",
      });
      expect(c4.isError).toBeFalsy();
      expect(textOf(c4)).not.toMatch(NOTE);
      expect(
        (c4.structuredContent as { notLinked?: string }).notLinked,
      ).toBeUndefined();

      // linkRequest always strips X-OA-Agent-Link-Why so handlers never see it.
      for (const value of ["not_added", "revoked", "junk"]) {
        const res = await linkRequest(
          e,
          m.userId,
          new Request("https://example.test/mcp", {
            method: "POST",
            headers: { [LINK_WHY_HEADER]: value },
            body: JSON.stringify({
              jsonrpc: "2.0",
              id: 1,
              method: "tools/list",
            }),
          }),
        );
        expect(res.req.headers.has(LINK_WHY_HEADER)).toBe(false);
        expect(res.why).toBe(value === "junk" ? "no_proof" : value);
      }
    } finally {
      await close(notAdded);
      await close(revoked);
      await close(junk);
      await close(plain);
    }
  });

  it("restore_version carries the unlinked note too", async () => {
    const m = await member();
    const user = await getUser(e, m.userId);
    expect(user).not.toBeNull();
    if (!user) return;
    const s = createServer({
      env: e,
      user,
      sessionEpoch: 0,
      agent: { name: "A", version: null, unlinked: "daemon_offline" },
    });
    const d = s as unknown as {
      _registeredTools: Record<string, unknown>;
      executeToolHandler: (
        t: unknown,
        a: unknown,
        c: unknown,
      ) => Promise<{
        isError?: boolean;
        content: { text: string }[];
        structuredContent?: Record<string, unknown>;
      }>;
    };
    const run = (name: string, args: Record<string, unknown>) =>
      d.executeToolHandler(d._registeredTools[name], args, {});

    const v1 = await run("publish_artifact", {
      title: "V",
      format: "markdown",
      content: "one",
    });
    const artId = v1.structuredContent?.id as string;
    await run("publish_artifact", {
      id: artId,
      format: "markdown",
      content: "two",
    });
    const restored = await run("restore_version", { id: artId, version: 1 });
    expect(restored.isError).toBeFalsy();
    expect(restored.content.map((c) => c.text).join("\n")).toContain(
      "no bus daemon is connected to this instance",
    );
  });
});
