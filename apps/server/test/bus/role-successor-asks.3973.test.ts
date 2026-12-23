// #3973: role-aware ask.replaces and withdraw_ask.
// When a bus role (e.g. Manager) hands over to a successor session (#3314),
// the current holder of that role (acting for the same user) may supersede
// (add_comment with ask.replaces, same-page or cross-page) or withdraw
// (withdraw_ask) open asks posted while holding that role.
// Former holders, other roles / unrelated agents for the same user, agents for
// other users, and already-answered/withdrawn asks remain strictly rejected.
// Real hub, real daemon sockets, real /mcp link proofs, real REST routes;
// zero sleeps.

import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import {
  BUS_CAPS,
  type ClientFrame,
  LINK_PROOF_HEADER,
  MAILBOX_RETAIN_MS,
} from "@oa/bus-protocol";
import {
  type CommentList,
  type Member,
  NOTICE_SENDER,
  R,
  STATUS_FOR,
} from "@oa/shared";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createApp } from "../../src/app.js";
import { callerOf } from "../../src/auth/authz.js";
import { createPat } from "../../src/auth/pat.js";
import { BusHub } from "../../src/bus/hub.js";
import { roleForward } from "../../src/bus/roles.js";
import type { Env } from "../../src/env.js";
import { publish } from "../../src/services/artifacts.js";
import {
  FACE_LOOKUP_MS,
  LINK_LOOKUP_MS,
  lookupBounds,
} from "../../src/services/bus.js";
import {
  addThread,
  type CommentViewer,
  type CommentWho,
  withdrawAsk,
} from "../../src/services/comments.js";
import { putShare } from "../../src/services/shares.js";
import { getUser } from "../../src/services/users.js";
import { sha256Hex } from "../../src/util/crypto.js";
import { api, requestCallerFor } from "../helpers.js";
import { close, connect, E, tool } from "../mcp-helpers.js";
import {
  daemon,
  e,
  fence,
  hello,
  hubOf,
  machine,
  member,
  ns,
  up,
  waitFor,
} from "./helpers.js";

const app = createApp();
const proofOf = () =>
  `${"q".repeat(11)}${crypto.randomUUID().replaceAll("-", "")}`;
let seq = 0;
const id = (t: string) => `${t}-${++seq}`;

async function openLinkedSession(
  userId: string,
  pat: string,
  machineLabel: string,
  ref: string,
  name: string,
  namespace: string,
  clients: Awaited<ReturnType<typeof connect>>[],
) {
  const m = await machine(machineLabel, userId);
  const d = await daemon(m.token);
  d.send({
    ...hello(id("h")),
    machine_label: machineLabel,
    caps: [BUS_CAPS.link, BUS_CAPS.follow, BUS_CAPS.roles, BUS_CAPS.rename],
  } as never);
  await waitFor(d, "hello_ok");
  d.send({
    ...up(id("u"), ref, name, namespace),
    name_chosen: true,
  } as ClientFrame);
  const busName = (await waitFor(d, "agent_ok")).bus_name;
  const proof = proofOf();
  const proofHash = await sha256Hex(proof);
  d.send({
    v: 1,
    id: id("b"),
    type: "link_bind",
    agent_ref: ref,
    hash: proofHash,
  } as never);
  await waitFor(d, "link_bound");
  const mcp = await connect(pat, {
    headers: { [LINK_PROOF_HEADER]: proof },
  });
  clients.push(mcp);
  const hub = await hubOf(userId);
  const agent = (await hub.snapshot()).agents.find((a) => a.name === busName);
  if (!agent) throw new Error(`missing agent ${busName}`);
  const ident = await hub.agentByProof(proofHash);
  if (!ident) throw new Error(`missing identity for ${busName}`);
  return {
    d,
    mcp,
    agentId: agent.id,
    identityId: ident.identityId,
    ref,
    busName,
    machineId: m.id,
  };
}

async function assignRole(
  cookie: string,
  namespace: string,
  name: string,
  agentId: string | null,
  opts?: { replace?: boolean },
) {
  const res = await api(app, R.busRoles, cookie, {
    method: "PUT",
    body: {
      namespace,
      name,
      agentId,
      ...(opts?.replace ? { replace: true } : {}),
    },
  });
  expect(res.status, await res.clone().text()).toBe(200);
}

const OPTS = [
  { id: "a", label: "Ship now" },
  { id: "b", label: "Hold" },
];

async function postAsk(
  mcp: Awaited<ReturnType<typeof connect>>,
  artifactId: string,
  question: string,
  extra: {
    threadId?: string;
    replaces?:
      | string
      | { artifactId: string; threadId: string; commentId: string };
  } = {},
) {
  const res = await tool(mcp, "add_comment", {
    id: artifactId,
    ...(extra.threadId ? { threadId: extra.threadId } : {}),
    body: question,
    ask: {
      question,
      options: OPTS,
      to: [{ key: "me" }],
      ...(extra.replaces ? { replaces: extra.replaces } : {}),
    },
  });
  return res;
}

const askIndexCount = async (artifactId: string, commentId: string) =>
  (
    await e.DB.prepare(
      "select count(*) as n from artifact_asks where artifact_id = ? and comment_id = ?",
    )
      .bind(artifactId, commentId)
      .first<{ n: number }>()
  )?.n;

const toolText = (r: Awaited<ReturnType<typeof tool>>) =>
  r.content.map((c) => ("text" in c ? c.text : "")).join("\n");

describe("role successor ask.replaces and withdraw_ask (#3973)", () => {
  const clients: Awaited<ReturnType<typeof connect>>[] = [];

  beforeAll(() => {
    lookupBounds.link = null;
    lookupBounds.face = null;
  });

  afterAll(async () => {
    lookupBounds.link = LINK_LOOKUP_MS;
    lookupBounds.face = FACE_LOOKUP_MS;
    await Promise.all(clients.map((c) => close(c)));
  });

  it("successor can withdraw and supersede (same-page & cross-page) prior holder asks; former holder, other roles, and other users are rejected", async () => {
    const owner = await member();
    const ownerUser = (await getUser(e, owner.userId)) as Member;
    const { token: ownerPat } = await createPat(e, owner.userId, "roles-3973");

    const other = await member();
    const otherUser = (await getUser(e, other.userId)) as Member;
    const { token: otherPat } = await createPat(e, other.userId, "other-3973");

    const space = ns("r3973");
    const page1 = await publish(
      E(),
      ownerUser,
      {
        title: "Plan 1",
        format: "html",
        content: "<p>Decision page 1</p>",
        comments: "everyone",
      } as never,
      null,
      undefined,
      "create",
    );
    const page2 = await publish(
      E(),
      ownerUser,
      {
        title: "Plan 2",
        format: "html",
        content: "<p>Decision page 2</p>",
        comments: "everyone",
      } as never,
      null,
      undefined,
      "create",
    );
    // Share page1 & page2 with `other` as editor so any refusal is purely ask-ownership auth.
    await putShare(E(), ownerUser, page1.id, {
      email: otherUser.email,
      role: "editor",
    });
    await putShare(E(), ownerUser, page2.id, {
      email: otherUser.email,
      role: "editor",
    });

    // Session A (will hold Manager), Session B (successor), Session R2 (different role Reviewer),
    // and OtherUserManager (different user U2, also holding role "Manager").
    const sA = await openLinkedSession(
      owner.userId,
      ownerPat,
      "LaptopA",
      "refA",
      "Session A",
      space,
      clients,
    );
    const sB = await openLinkedSession(
      owner.userId,
      ownerPat,
      "LaptopB",
      "refB",
      "Session B",
      space,
      clients,
    );
    const sR2 = await openLinkedSession(
      owner.userId,
      ownerPat,
      "LaptopR2",
      "refR2",
      "Session R2",
      space,
      clients,
    );
    const sOther = await openLinkedSession(
      other.userId,
      otherPat,
      "OtherBox",
      "refOther",
      "Other Session",
      space,
      clients,
    );

    // Pre-role ask posted by A BEFORE holding Manager — must NOT transfer on handover.
    const preRoleRes = await postAsk(
      sA.mcp,
      page1.id,
      "Personal pre-role ask?",
    );
    expect(preRoleRes.isError, toolText(preRoleRes)).toBeFalsy();
    const preRole = preRoleRes.structuredContent as {
      threadId: string;
      commentId: string;
    };

    // Assign roles: A -> Manager, R2 -> Reviewer, Other -> Manager (in other's hub).
    await assignRole(owner.cookie, space, "Manager", sA.agentId);
    await waitFor(sA.d, "renamed");
    await assignRole(owner.cookie, space, "Reviewer", sR2.agentId);
    await waitFor(sR2.d, "renamed");
    await assignRole(other.cookie, space, "Manager", sOther.agentId);
    await waitFor(sOther.d, "renamed");

    // While holding Manager, A posts 4 open asks on page1:
    // ask1: will be withdrawn by successor B
    // ask2: will be replaced on same page by successor B
    // ask3: will be replaced across pages (page1 -> page2) by successor B
    // ask4: will be answered before B tries to withdraw/replace
    const postOpen = async (q: string) => {
      const r = await postAsk(sA.mcp, page1.id, q);
      expect(r.isError, toolText(r)).toBeFalsy();
      return r.structuredContent as { threadId: string; commentId: string };
    };
    const ask1 = await postOpen("Ask 1 (to withdraw)");
    const ask2 = await postOpen("Ask 2 (same-page replace)");
    const ask3 = await postOpen("Ask 3 (cross-page replace)");
    const ask4 = await postOpen("Ask 4 (answered)");

    // Hand over Manager from A to B.
    await assignRole(owner.cookie, space, "Manager", sB.agentId);
    await waitFor(sA.d, "renamed");
    await waitFor(sB.d, "renamed");

    // --- Security boundary 1: Different role (Reviewer) for same user U is REJECTED ---
    const r2Withdraw = await tool(sR2.mcp, "withdraw_ask", {
      id: page1.id,
      threadId: ask1.threadId,
      commentId: ask1.commentId,
    });
    expect(r2Withdraw.isError).toBe(true);
    expect(toolText(r2Withdraw)).toContain(
      "Only the person who asked, or the agent that asked, can withdraw it",
    );

    const r2ReplaceSame = await postAsk(sR2.mcp, page1.id, "Hijack same", {
      threadId: ask2.threadId,
      replaces: ask2.commentId,
    });
    expect(r2ReplaceSame.isError).toBe(true);
    expect(toolText(r2ReplaceSame)).toContain(
      "`replaces` must be an ask you posted yourself",
    );

    const r2ReplaceCross = await postAsk(sR2.mcp, page2.id, "Hijack cross", {
      replaces: {
        artifactId: page1.id,
        threadId: ask3.threadId,
        commentId: ask3.commentId,
      },
    });
    expect(r2ReplaceCross.isError).toBe(true);
    expect(toolText(r2ReplaceCross)).toContain(
      "`replaces` must be an ask you posted yourself",
    );

    // --- Security boundary 2: Different user U2 (even holding role "Manager") is REJECTED ---
    const otherWithdraw = await tool(sOther.mcp, "withdraw_ask", {
      id: page1.id,
      threadId: ask1.threadId,
      commentId: ask1.commentId,
    });
    expect(otherWithdraw.isError).toBe(true);
    expect(toolText(otherWithdraw)).toContain(
      "Only the person who asked, or the agent that asked, can withdraw it",
    );

    const otherReplaceSame = await postAsk(
      sOther.mcp,
      page1.id,
      "Other user same",
      {
        threadId: ask2.threadId,
        replaces: ask2.commentId,
      },
    );
    expect(otherReplaceSame.isError).toBe(true);
    expect(toolText(otherReplaceSame)).toContain(
      "`replaces` must be an ask you posted yourself",
    );

    const otherReplaceCross = await postAsk(
      sOther.mcp,
      page2.id,
      "Other user cross",
      {
        replaces: {
          artifactId: page1.id,
          threadId: ask3.threadId,
          commentId: ask3.commentId,
        },
      },
    );
    expect(otherReplaceCross.isError).toBe(true);
    expect(toolText(otherReplaceCross)).toContain(
      "`replaces` must be an ask you posted yourself",
    );

    // --- Security boundary 3: Former holder A after handover to B is REJECTED ---
    const formerWithdraw = await tool(sA.mcp, "withdraw_ask", {
      id: page1.id,
      threadId: ask1.threadId,
      commentId: ask1.commentId,
    });
    expect(formerWithdraw.isError).toBe(true);
    expect(toolText(formerWithdraw)).toContain(
      "Only the person who asked, or the agent that asked, can withdraw it",
    );

    const formerReplaceSame = await postAsk(sA.mcp, page1.id, "Former same", {
      threadId: ask2.threadId,
      replaces: ask2.commentId,
    });
    expect(formerReplaceSame.isError).toBe(true);
    expect(toolText(formerReplaceSame)).toContain(
      "`replaces` must be an ask you posted yourself",
    );

    const formerReplaceCross = await postAsk(sA.mcp, page2.id, "Former cross", {
      replaces: {
        artifactId: page1.id,
        threadId: ask3.threadId,
        commentId: ask3.commentId,
      },
    });
    expect(formerReplaceCross.isError).toBe(true);
    expect(toolText(formerReplaceCross)).toContain(
      "`replaces` must be an ask you posted yourself",
    );

    // --- Security boundary 4: Pre-role personal ask did NOT move to B; A still owns it ---
    const bOnPreRole = await tool(sB.mcp, "withdraw_ask", {
      id: page1.id,
      threadId: preRole.threadId,
      commentId: preRole.commentId,
    });
    expect(bOnPreRole.isError).toBe(true);

    const bReplacePreRole = await postAsk(
      sB.mcp,
      page1.id,
      "Replace pre-role",
      {
        threadId: preRole.threadId,
        replaces: preRole.commentId,
      },
    );
    expect(bReplacePreRole.isError).toBe(true);

    const aOwnPreRole = await tool(sA.mcp, "withdraw_ask", {
      id: page1.id,
      threadId: preRole.threadId,
      commentId: preRole.commentId,
    });
    expect(aOwnPreRole.isError, toolText(aOwnPreRole)).toBeFalsy();

    // --- Happy path 1: Successor B withdraws ask1 ---
    expect(await askIndexCount(page1.id, ask1.commentId)).toBeGreaterThan(0);
    const bWithdraw = await tool(sB.mcp, "withdraw_ask", {
      id: page1.id,
      threadId: ask1.threadId,
      commentId: ask1.commentId,
      verbose: true,
    });
    expect(bWithdraw.isError, toolText(bWithdraw)).toBeFalsy();
    expect(await askIndexCount(page1.id, ask1.commentId)).toBe(0);

    // Already-withdrawn ask1 cannot be replaced (same-page OR cross-page) even by successor B.
    const bReplaceWithdrawn = await postAsk(
      sB.mcp,
      page1.id,
      "After withdraw",
      {
        threadId: ask1.threadId,
        replaces: ask1.commentId,
      },
    );
    expect(bReplaceWithdrawn.isError).toBe(true);
    expect(toolText(bReplaceWithdrawn)).toContain("withdrawn");

    const bReplaceWithdrawnCross = await postAsk(
      sB.mcp,
      page2.id,
      "After withdraw cross-page",
      {
        replaces: {
          artifactId: page1.id,
          threadId: ask1.threadId,
          commentId: ask1.commentId,
        },
      },
    );
    expect(bReplaceWithdrawnCross.isError).toBe(true);
    expect(toolText(bReplaceWithdrawnCross)).toContain("withdrawn");

    // --- Happy path 2: Successor B supersedes ask2 on the same page ---
    expect(await askIndexCount(page1.id, ask2.commentId)).toBeGreaterThan(0);
    const bReplaceSame = await postAsk(sB.mcp, page1.id, "Ask 2 superseded", {
      threadId: ask2.threadId,
      replaces: ask2.commentId,
    });
    expect(bReplaceSame.isError, toolText(bReplaceSame)).toBeFalsy();
    const ask2New = bReplaceSame.structuredContent as {
      threadId: string;
      commentId: string;
    };
    expect(await askIndexCount(page1.id, ask2.commentId)).toBe(0);
    expect(await askIndexCount(page1.id, ask2New.commentId)).toBeGreaterThan(0);

    // Verify link state in thread: old has replacedBy, new has replaces.
    const listAfterSame = (await (
      await api(app, R.comments(page1.id), owner.cookie)
    ).json()) as CommentList;
    const t2 = listAfterSame.threads.find((t) => t.id === ask2.threadId);
    const old2 = t2?.comments.find((c) => c.id === ask2.commentId);
    const new2 = t2?.comments.find((c) => c.id === ask2New.commentId);
    expect(old2?.ask?.replacedBy).toBe(ask2New.commentId);
    expect(new2?.ask?.replaces).toBe(ask2.commentId);

    // Second replace of ask2 is rejected (already_replaced).
    const bReplaceTwice = await postAsk(sB.mcp, page1.id, "Second replace", {
      threadId: ask2.threadId,
      replaces: ask2.commentId,
    });
    expect(bReplaceTwice.isError).toBe(true);
    expect(toolText(bReplaceTwice)).toContain("already replaced");

    // --- Happy path 3: Successor B supersedes ask3 across pages (page1 -> page2) ---
    expect(await askIndexCount(page1.id, ask3.commentId)).toBeGreaterThan(0);
    const bReplaceCross = await postAsk(
      sB.mcp,
      page2.id,
      "Ask 3 moved to page 2",
      {
        replaces: {
          artifactId: page1.id,
          threadId: ask3.threadId,
          commentId: ask3.commentId,
        },
      },
    );
    expect(bReplaceCross.isError, toolText(bReplaceCross)).toBeFalsy();
    const ask3New = bReplaceCross.structuredContent as {
      threadId: string;
      commentId: string;
    };
    expect(await askIndexCount(page1.id, ask3.commentId)).toBe(0);
    expect(await askIndexCount(page2.id, ask3New.commentId)).toBeGreaterThan(0);

    const listAfterCross = (await (
      await api(app, R.comments(page1.id), owner.cookie)
    ).json()) as CommentList;
    const old3 = listAfterCross.threads
      .find((t) => t.id === ask3.threadId)
      ?.comments.find((c) => c.id === ask3.commentId);
    expect(old3?.ask?.withdrawn?.replacedBy).toMatchObject({
      artifactId: page2.id,
      threadId: ask3New.threadId,
      commentId: ask3New.commentId,
    });

    // --- Security boundary 5: Already-answered ask4 is STILL rejected for successor B ---
    const answerRes = await api(
      app,
      R.commentAnswer(page1.id, ask4.threadId, ask4.commentId),
      owner.cookie,
      { method: "POST", body: { optionId: "a" } },
    );
    expect(answerRes.status, await answerRes.clone().text()).toBe(200);

    const bWithdrawAnswered = await tool(sB.mcp, "withdraw_ask", {
      id: page1.id,
      threadId: ask4.threadId,
      commentId: ask4.commentId,
    });
    expect(bWithdrawAnswered.isError).toBe(true);
    expect(toolText(bWithdrawAnswered)).toContain("already_answered");

    const bReplaceAnswered = await postAsk(
      sB.mcp,
      page1.id,
      "Replace answered",
      {
        threadId: ask4.threadId,
        replaces: ask4.commentId,
      },
    );
    expect(bReplaceAnswered.isError).toBe(true);
    expect(toolText(bReplaceAnswered)).toContain("answered");
  });

  it("chained handover A -> B -> C grants access only to C, and revokes A even if role is deleted", async () => {
    const owner = await member();
    const ownerUser = (await getUser(e, owner.userId)) as Member;
    const { token: ownerPat } = await createPat(e, owner.userId, "chain-3973");
    const space = ns("c3973");

    const doc = await publish(
      E(),
      ownerUser,
      {
        title: "Chain plan",
        format: "html",
        content: "<p>Chain</p>",
        comments: "everyone",
      } as never,
      null,
      undefined,
      "create",
    );

    const sA = await openLinkedSession(
      owner.userId,
      ownerPat,
      "BoxA",
      "cA",
      "Chain A",
      space,
      clients,
    );
    const sB = await openLinkedSession(
      owner.userId,
      ownerPat,
      "BoxB",
      "cB",
      "Chain B",
      space,
      clients,
    );
    const sC = await openLinkedSession(
      owner.userId,
      ownerPat,
      "BoxC",
      "cC",
      "Chain C",
      space,
      clients,
    );

    await assignRole(owner.cookie, space, "Lead", sA.agentId);
    await waitFor(sA.d, "renamed");

    const a1 = (await postAsk(sA.mcp, doc.id, "Chain ask 1"))
      .structuredContent as { threadId: string; commentId: string };
    const a2 = (await postAsk(sA.mcp, doc.id, "Chain ask 2"))
      .structuredContent as { threadId: string; commentId: string };

    // A -> B
    await assignRole(owner.cookie, space, "Lead", sB.agentId);
    await waitFor(sA.d, "renamed");
    await waitFor(sB.d, "renamed");

    // B -> C
    await assignRole(owner.cookie, space, "Lead", sC.agentId);
    await waitFor(sB.d, "renamed");
    await waitFor(sC.d, "renamed");

    // A and B are both former holders -> rejected.
    expect(
      (
        await tool(sA.mcp, "withdraw_ask", {
          id: doc.id,
          threadId: a1.threadId,
          commentId: a1.commentId,
        })
      ).isError,
    ).toBe(true);
    expect(
      (
        await tool(sB.mcp, "withdraw_ask", {
          id: doc.id,
          threadId: a1.threadId,
          commentId: a1.commentId,
        })
      ).isError,
    ).toBe(true);

    // C (current holder) succeeds on a1.
    const cReplace = await postAsk(
      sC.mcp,
      doc.id,
      "Chain ask 1 replaced by C",
      {
        threadId: a1.threadId,
        replaces: a1.commentId,
      },
    );
    expect(cReplace.isError, toolText(cReplace)).toBeFalsy();

    // Delete role Lead: former holder A STILL cannot withdraw a2.
    const rolesRes = await api(app, R.busRoles, owner.cookie);
    const rolesBody = (await rolesRes.json()) as {
      roles: { id: string; name: string }[];
    };
    const lead = rolesBody.roles.find((r) => r.name === "Lead");
    expect(lead).toBeDefined();
    const delRes = await api(app, `${R.busRoles}/${lead?.id}`, owner.cookie, {
      method: "DELETE",
    });
    expect(delRes.status).toBe(204);

    expect(
      (
        await tool(sA.mcp, "withdraw_ask", {
          id: doc.id,
          threadId: a2.threadId,
          commentId: a2.commentId,
        })
      ).isError,
    ).toBe(true);
  });

  it("A -> vacant revokes A (even after moving to R2), A -> vacant -> B transfers to B, and direct role deletion revokes outgoing A", async () => {
    const owner = await member();
    const ownerUser = (await getUser(e, owner.userId)) as Member;
    const { token: ownerPat } = await createPat(e, owner.userId, "vacant-3973");
    const space = ns("v3973");

    const doc = await publish(
      E(),
      ownerUser,
      {
        title: "Vacant plan",
        format: "html",
        content: "<p>Vacant</p>",
        comments: "everyone",
      } as never,
      null,
      undefined,
      "create",
    );

    const sA = await openLinkedSession(
      owner.userId,
      ownerPat,
      "VacBoxA",
      "vA",
      "Vac A",
      space,
      clients,
    );
    const sB = await openLinkedSession(
      owner.userId,
      ownerPat,
      "VacBoxB",
      "vB",
      "Vac B",
      space,
      clients,
    );

    // A holds role R ("Ops") and posts two open asks.
    await assignRole(owner.cookie, space, "Ops", sA.agentId);
    await waitFor(sA.d, "renamed");

    const askWithdraw = (await postAsk(sA.mcp, doc.id, "Ops ask 1"))
      .structuredContent as { threadId: string; commentId: string };
    const askReplace = (await postAsk(sA.mcp, doc.id, "Ops ask 2"))
      .structuredContent as { threadId: string; commentId: string };

    // A -> vacant (clear role Ops).
    await assignRole(owner.cookie, space, "Ops", null);
    await waitFor(sA.d, "renamed");

    // Vacancy records a role_moves row with to_agent_id = '', which handedOver must exclude.
    const vacHub = await hubOf(owner.userId);
    const vacMoveCount = await runInDurableObject(
      vacHub,
      (_, s) =>
        s.storage.sql
          .exec<{ n: number }>(
            "select count(*) as n from role_moves where from_agent_id = ? and to_agent_id = ''",
            sA.agentId,
          )
          .one().n,
    );
    expect(vacMoveCount).toBeGreaterThan(0);
    const vacAgent = (await vacHub.snapshot()).agents.find(
      (a) => a.id === sA.agentId,
    );
    expect(vacAgent).toBeDefined();
    expect(vacAgent?.handedOver).toBeUndefined();

    // Outgoing holder A immediately loses authority over Ops asks.
    expect(
      (
        await tool(sA.mcp, "withdraw_ask", {
          id: doc.id,
          threadId: askWithdraw.threadId,
          commentId: askWithdraw.commentId,
        })
      ).isError,
    ).toBe(true);
    expect(
      (
        await postAsk(sA.mcp, doc.id, "A replace after vacate", {
          threadId: askReplace.threadId,
          replaces: askReplace.commentId,
        })
      ).isError,
    ).toBe(true);

    // Even after A moves to another role R2 ("Triage"), A STILL cannot touch Ops asks.
    await assignRole(owner.cookie, space, "Triage", sA.agentId);
    await waitFor(sA.d, "renamed");

    expect(
      (
        await tool(sA.mcp, "withdraw_ask", {
          id: doc.id,
          threadId: askWithdraw.threadId,
          commentId: askWithdraw.commentId,
        })
      ).isError,
    ).toBe(true);

    // A -> vacant -> B: B assumes vacant role Ops and inherits A's open Ops asks.
    await assignRole(owner.cookie, space, "Ops", sB.agentId);
    await waitFor(sB.d, "renamed");

    const bWithdraw = await tool(sB.mcp, "withdraw_ask", {
      id: doc.id,
      threadId: askWithdraw.threadId,
      commentId: askWithdraw.commentId,
    });
    expect(bWithdraw.isError, toolText(bWithdraw)).toBeFalsy();

    const bReplace = await postAsk(sB.mcp, doc.id, "Ops ask 2 by B", {
      threadId: askReplace.threadId,
      replaces: askReplace.commentId,
    });
    expect(bReplace.isError, toolText(bReplace)).toBeFalsy();

    // A is still rejected on Ops asks (already withdrawn/replaced too, and unauthorized).
    expect(
      (
        await tool(sA.mcp, "withdraw_ask", {
          id: doc.id,
          threadId: askReplace.threadId,
          commentId: askReplace.commentId,
        })
      ).isError,
    ).toBe(true);

    // Direct deletion of role R2 ("Triage") while held by A revokes A on its Triage ask.
    const askTriage = (await postAsk(sA.mcp, doc.id, "Triage ask"))
      .structuredContent as { threadId: string; commentId: string };
    const rolesRes = await api(app, R.busRoles, owner.cookie);
    const rolesBody = (await rolesRes.json()) as {
      roles: { id: string; name: string }[];
    };
    const triage = rolesBody.roles.find((r) => r.name === "Triage");
    expect(triage).toBeDefined();
    const delRes = await api(app, `${R.busRoles}/${triage?.id}`, owner.cookie, {
      method: "DELETE",
    });
    expect(delRes.status).toBe(204);
    await waitFor(sA.d, "renamed");

    expect(
      (
        await tool(sA.mcp, "withdraw_ask", {
          id: doc.id,
          threadId: askTriage.threadId,
          commentId: askTriage.commentId,
        })
      ).isError,
    ).toBe(true);
    expect(
      (
        await postAsk(sA.mcp, doc.id, "A replace after delete", {
          threadId: askTriage.threadId,
          replaces: askTriage.commentId,
        })
      ).isError,
    ).toBe(true);
  });

  it("fails closed on bus hub lookup failure after A -> B handover for BOTH former holder A and successor B", async () => {
    const owner = await member();
    const ownerUser = (await getUser(e, owner.userId)) as Member;
    const { token: ownerPat } = await createPat(
      e,
      owner.userId,
      "failclosed-3973",
    );
    const space = ns("fc3973");

    const doc = await publish(
      E(),
      ownerUser,
      {
        title: "Fail-closed plan",
        format: "html",
        content: "<p>Fail closed</p>",
        comments: "everyone",
      } as never,
      null,
      undefined,
      "create",
    );

    const sA = await openLinkedSession(
      owner.userId,
      ownerPat,
      "FcBoxA",
      "fcA",
      "FC A",
      space,
      clients,
    );
    const sB = await openLinkedSession(
      owner.userId,
      ownerPat,
      "FcBoxB",
      "fcB",
      "FC B",
      space,
      clients,
    );

    await assignRole(owner.cookie, space, "Release", sA.agentId);
    await waitFor(sA.d, "renamed");

    const ask = (await postAsk(sA.mcp, doc.id, "Release gate?"))
      .structuredContent as { threadId: string; commentId: string };

    // Hand over Release from A to B.
    await assignRole(owner.cookie, space, "Release", sB.agentId);
    await waitFor(sA.d, "renamed");
    await waitFor(sB.d, "renamed");

    // Fetch current bus names from the hub snapshot; identities come from openLinkedSession.
    const hub = await hubOf(owner.userId);
    const snap = await hub.snapshot();
    const agentA = snap.agents.find((a) => a.id === sA.agentId);
    const agentB = snap.agents.find((a) => a.id === sB.agentId);
    expect(sA.identityId).toBeTruthy();
    expect(sB.identityId).toBeTruthy();

    const whoFor = (name: string, identityId: string): CommentWho => ({
      kind: "user",
      id: owner.userId,
      agent: {
        name,
        version: null,
        via: { kind: "token", id: `tok-${name}` },
        identity: {
          identityId,
          namespace: space,
          name,
          kind: "claude-code",
        },
      },
    });
    const viewerFor = (who: CommentWho): CommentViewer => ({
      userId: owner.userId,
      short: null,
      moderator: true,
      agent: who.kind === "user" ? (who.agent ?? null) : undefined,
      caller: requestCallerFor(callerOf(ownerUser)),
    });

    const whoA = whoFor(agentA?.name ?? "FC A", sA.identityId);
    const whoB = whoFor(agentB?.name ?? "FC B", sB.identityId);

    // Simulate a hub failure (roleAskOwner throws) on BUS_HUB.
    const realBus = e.BUS_HUB as unknown as DurableObjectNamespace;
    const proxyBus = (
      roleAskOwner: (
        target: DurableObjectStub & {
          roleAskOwner: (
            identityId: string,
            originAt: number,
          ) => Promise<unknown>;
        },
        identityId: string,
        originAt: number,
      ) => Promise<unknown>,
    ) =>
      E({
        BUS_HUB: {
          idFromName: (n: string) => realBus.idFromName(n),
          get: (doId: DurableObjectId) => {
            const stub = realBus.get(doId) as DurableObjectStub & {
              roleAskOwner: (
                identityId: string,
                originAt: number,
              ) => Promise<unknown>;
            };
            return new Proxy(stub, {
              get(target, prop) {
                if (prop === "roleAskOwner") {
                  return (identityId: string, originAt: number) =>
                    roleAskOwner(target, identityId, originAt);
                }
                if (prop === "then") return undefined;
                const v = Reflect.get(target, prop, target);
                if (typeof v === "function") {
                  return (...args: unknown[]) =>
                    (v as (...a: unknown[]) => unknown)(...args);
                }
                return v;
              },
            });
          },
        } as unknown as Env["BUS_HUB"],
      });

    const brokenEnv = proxyBus(async () => {
      throw new Error("hub temporarily down");
    });

    // Former holder A MUST fail closed (storage_unavailable), NOT regain authority.
    await expect(
      withdrawAsk(
        brokenEnv,
        doc.id,
        ask.threadId,
        ask.commentId,
        whoA,
        viewerFor(whoA),
      ),
    ).rejects.toMatchObject({ code: "storage_unavailable" });

    // Successor B MUST also fail closed cleanly (storage_unavailable).
    await expect(
      withdrawAsk(
        brokenEnv,
        doc.id,
        ask.threadId,
        ask.commentId,
        whoB,
        viewerFor(whoB),
      ),
    ).rejects.toMatchObject({ code: "storage_unavailable" });

    // Same-page replace also fails closed for former holder A.
    await expect(
      addThread(
        brokenEnv,
        { id: doc.id, format: "html", currentVersion: 1 } as never,
        whoA,
        viewerFor(whoA),
        {
          anchor: { kind: "note" },
          body: "Former holder replace during hub outage",
          ask: {
            question: "Sneak replace?",
            options: OPTS,
            to: [{ key: "me" }],
            replaces: ask.commentId,
          },
        } as never,
        { moderator: true },
      ),
    ).rejects.toMatchObject({ code: "storage_unavailable" });

    // Ask remains open and untouched in the index.
    expect(await askIndexCount(doc.id, ask.commentId)).toBeGreaterThan(0);

    // Cross-page supersede during hub outage fails BEFORE posting the new card
    // (clean 503 storage_unavailable; neither card duplicated).
    const doc2 = await publish(
      E(),
      ownerUser,
      {
        title: "Fail-closed cross target",
        format: "html",
        content: "<p>Cross target</p>",
        comments: "everyone",
      } as never,
      null,
      undefined,
      "create",
    );
    const crossCount = async (artifactId: string) =>
      (
        await e.DB.prepare(
          "select count(*) as n from artifact_asks where artifact_id = ?",
        )
          .bind(artifactId)
          .first<{ n: number }>()
      )?.n;

    await expect(
      addThread(
        brokenEnv,
        { id: doc2.id, format: "html", currentVersion: 1 } as never,
        whoB,
        viewerFor(whoB),
        {
          anchor: { kind: "note" },
          body: "Cross-page replace during hub outage",
          ask: {
            question: "Cross replace while hub down?",
            options: OPTS,
            to: [{ key: "me" }],
            replaces: {
              artifactId: doc.id,
              threadId: ask.threadId,
              commentId: ask.commentId,
            },
          },
        } as never,
        { moderator: true },
      ),
    ).rejects.toMatchObject({ code: "storage_unavailable" });
    expect(STATUS_FOR.storage_unavailable).toBe(503);
    expect(await askIndexCount(doc.id, ask.commentId)).toBeGreaterThan(0);
    expect(await crossCount(doc2.id)).toBe(0);

    // Hub timeout path (with fake timers, zero real sleeps) maps to 503 storage_unavailable.
    let resolveHang!: () => void;
    let markEntered!: () => void;
    const entered = new Promise<void>((r) => {
      markEntered = r;
    });
    const hangPromise = new Promise<never>((_res, rej) => {
      resolveHang = () => rej(new Error("cleanup"));
    });
    hangPromise.catch(() => {});
    const hangingEnv = proxyBus(() => {
      markEntered();
      return hangPromise;
    });

    lookupBounds.link = LINK_LOOKUP_MS;
    lookupBounds.face = FACE_LOOKUP_MS;
    vi.useFakeTimers();
    try {
      const pending = expect(
        withdrawAsk(
          hangingEnv,
          doc.id,
          ask.threadId,
          ask.commentId,
          whoB,
          viewerFor(whoB),
        ),
      ).rejects.toMatchObject({ code: "storage_unavailable" });
      await entered;
      await vi.advanceTimersByTimeAsync(LINK_LOOKUP_MS);
      await pending;
    } finally {
      vi.useRealTimers();
      lookupBounds.link = null;
      lookupBounds.face = null;
      resolveHang();
    }
    expect(await askIndexCount(doc.id, ask.commentId)).toBeGreaterThan(0);

    // If the hub fails AFTER pre-check succeeds (while finishCrossReplace runs),
    // cross-page supersede still withdraws the old card cleanly without leaving
    // both cards open or returning a retry notice.
    let roleOwnerCalls = 0;
    const failAfterFirstEnv = proxyBus(async (target, identityId, originAt) => {
      roleOwnerCalls += 1;
      if (roleOwnerCalls > 1) {
        throw new Error("hub failed after new card posted");
      }
      return await target.roleAskOwner(identityId, originAt);
    });

    const replaced = await addThread(
      failAfterFirstEnv,
      { id: doc2.id, format: "html", currentVersion: 1 } as never,
      whoB,
      viewerFor(whoB),
      {
        anchor: { kind: "note" },
        body: "Cross-page replace when hub fails mid-flight",
        ask: {
          question: "Cross replace atomic?",
          options: OPTS,
          to: [{ key: "me" }],
          replaces: {
            artifactId: doc.id,
            threadId: ask.threadId,
            commentId: ask.commentId,
          },
        },
      } as never,
      { moderator: true },
    );
    expect(replaced.comments[0]?.notice).toBeUndefined();
    expect(roleOwnerCalls).toBe(1);
    expect(await askIndexCount(doc.id, ask.commentId)).toBe(0);
    expect(
      await askIndexCount(doc2.id, replaced.comments[0]?.id ?? ""),
    ).toBeGreaterThan(0);
  });

  it("purging a closed agent holding a role preserves tenure so a later successor inherits open asks", async () => {
    const owner = await member();
    const ownerUser = (await getUser(e, owner.userId)) as Member;
    const { token: ownerPat } = await createPat(e, owner.userId, "purge-3973");
    const space = ns("purge3973");

    const doc = await publish(
      E(),
      ownerUser,
      {
        title: "Purge plan",
        format: "html",
        content: "<p>Purge continuity</p>",
        comments: "everyone",
      } as never,
      null,
      undefined,
      "create",
    );

    const sA = await openLinkedSession(
      owner.userId,
      ownerPat,
      "PurgeBoxA",
      "purgeA",
      "Purge A",
      space,
      clients,
    );
    const sB = await openLinkedSession(
      owner.userId,
      ownerPat,
      "PurgeBoxB",
      "purgeB",
      "Purge B",
      space,
      clients,
    );

    await assignRole(owner.cookie, space, "Lead", sA.agentId);
    await waitFor(sA.d, "renamed");

    const askWithdraw = (
      await postAsk(sA.mcp, doc.id, "Purged-holder ask to withdraw?")
    ).structuredContent as { threadId: string; commentId: string };
    const askReplace = (
      await postAsk(sA.mcp, doc.id, "Purged-holder ask to replace?")
    ).structuredContent as { threadId: string; commentId: string };

    // Close A while it still holds Lead, then advance the hub clock past
    // MAILBOX_RETAIN_MS and run alarms so #purgeClosedAgents deletes A's row.
    sA.d.send({
      v: 1,
      id: id("down"),
      type: "agent_down",
      agent_ref: sA.ref,
    });
    await fence(sA.d);

    const hub = await hubOf(owner.userId);
    try {
      const futureMs = Date.now() + MAILBOX_RETAIN_MS + 60_000;
      await runInDurableObject(hub, (i: BusHub) =>
        BusHub.setTestClock(i, futureMs),
      );
      for (let k = 0; k < 5; k++) {
        if (!(await runDurableObjectAlarm(hub))) break;
      }
      const remaining = await runInDurableObject(
        hub,
        (_, s) =>
          s.storage.sql
            .exec<{ n: number }>(
              "select count(*) as n from agents where id = ?",
              sA.agentId,
            )
            .one().n,
      );
      expect(remaining).toBe(0);
    } finally {
      await runInDurableObject(hub, (i: BusHub) =>
        BusHub.setTestClock(i, null),
      );
    }

    // Between agent purge and vacancy: roles.agent_id still references purged A,
    // so the left-joined agents row has live === null and roleAskOwner reports moved.
    const roleJoin = await runInDurableObject(hub, (_, s) =>
      s.storage.sql
        .exec<{ agentId: string | null; live: number | null }>(
          `select r.agent_id as agentId, a.live as live
               from roles r
               left join agents a on a.id = r.agent_id
              where r.namespace = ? and r.name = ?`,
          space,
          "Lead",
        )
        .one(),
    );
    expect(roleJoin.agentId).toBe(sA.agentId);
    expect(roleJoin.live).toBeNull();
    const askListRes = await api(app, R.comments(doc.id), owner.cookie);
    const askList = (await askListRes.json()) as CommentList;
    const askOriginAt = Date.parse(
      askList.threads
        .flatMap((t) => t.comments)
        .find((c) => c.id === askWithdraw.commentId)?.createdAt ?? "",
    );
    expect(await hub.roleAskOwner(sA.identityId, askOriginAt)).toEqual({
      moved: true,
      holderIdentityId: null,
    });

    // Vacate Lead (A's agents row is already gone), then assign Lead to B.
    await assignRole(owner.cookie, space, "Lead", null);
    await assignRole(owner.cookie, space, "Lead", sB.agentId);
    await waitFor(sB.d, "renamed");

    // Successor B inherits A's open asks and can withdraw & supersede them.
    const bWithdraw = await tool(sB.mcp, "withdraw_ask", {
      id: doc.id,
      threadId: askWithdraw.threadId,
      commentId: askWithdraw.commentId,
    });
    expect(bWithdraw.isError, toolText(bWithdraw)).toBeFalsy();
    expect(await askIndexCount(doc.id, askWithdraw.commentId)).toBe(0);

    const bReplace = await postAsk(sB.mcp, doc.id, "Superseding purged A ask", {
      threadId: askReplace.threadId,
      replaces: askReplace.commentId,
    });
    expect(bReplace.isError, toolText(bReplace)).toBeFalsy();
    expect(await askIndexCount(doc.id, askReplace.commentId)).toBe(0);
  });

  it("implicit otherHeld vacancy when A moves from R1 to R2 revokes A on R1 asks and transfers them to B taking R1", async () => {
    const owner = await member();
    const ownerUser = (await getUser(e, owner.userId)) as Member;
    const { token: ownerPat } = await createPat(
      e,
      owner.userId,
      "otherheld-3973",
    );
    const space = ns("otherheld3973");

    const doc = await publish(
      E(),
      ownerUser,
      {
        title: "OtherHeld plan",
        format: "html",
        content: "<p>Implicit vacancy</p>",
        comments: "everyone",
      } as never,
      null,
      undefined,
      "create",
    );

    const sA = await openLinkedSession(
      owner.userId,
      ownerPat,
      "MoveBoxA",
      "moveA",
      "Move A",
      space,
      clients,
    );
    const sB = await openLinkedSession(
      owner.userId,
      ownerPat,
      "MoveBoxB",
      "moveB",
      "Move B",
      space,
      clients,
    );

    // A holds R1 ("Dispatch") and posts two open asks.
    await assignRole(owner.cookie, space, "Dispatch", sA.agentId);
    await waitFor(sA.d, "renamed");

    const askWithdraw = (await postAsk(sA.mcp, doc.id, "R1 ask to withdraw?"))
      .structuredContent as { threadId: string; commentId: string };
    const askReplace = (await postAsk(sA.mcp, doc.id, "R1 ask to replace?"))
      .structuredContent as { threadId: string; commentId: string };

    // Move A from R1 ("Dispatch") to R2 ("Triage") with replace: true,
    // implicitly vacating R1 via otherHeld.
    await assignRole(owner.cookie, space, "Triage", sA.agentId, {
      replace: true,
    });
    await waitFor(sA.d, "renamed");

    // A immediately loses authority over R1's asks (both withdraw and replace).
    expect(
      (
        await tool(sA.mcp, "withdraw_ask", {
          id: doc.id,
          threadId: askWithdraw.threadId,
          commentId: askWithdraw.commentId,
        })
      ).isError,
    ).toBe(true);
    expect(
      (
        await postAsk(sA.mcp, doc.id, "A replace after moving off R1", {
          threadId: askReplace.threadId,
          replaces: askReplace.commentId,
        })
      ).isError,
    ).toBe(true);
    expect(await askIndexCount(doc.id, askWithdraw.commentId)).toBeGreaterThan(
      0,
    );
    expect(await askIndexCount(doc.id, askReplace.commentId)).toBeGreaterThan(
      0,
    );

    // B takes vacant R1 ("Dispatch") and inherits R1's open asks.
    await assignRole(owner.cookie, space, "Dispatch", sB.agentId);
    await waitFor(sB.d, "renamed");

    const bWithdraw = await tool(sB.mcp, "withdraw_ask", {
      id: doc.id,
      threadId: askWithdraw.threadId,
      commentId: askWithdraw.commentId,
    });
    expect(bWithdraw.isError, toolText(bWithdraw)).toBeFalsy();
    expect(await askIndexCount(doc.id, askWithdraw.commentId)).toBe(0);

    const bReplace = await postAsk(sB.mcp, doc.id, "B supersedes R1 ask", {
      threadId: askReplace.threadId,
      replaces: askReplace.commentId,
    });
    expect(bReplace.isError, toolText(bReplace)).toBeFalsy();
    expect(await askIndexCount(doc.id, askReplace.commentId)).toBe(0);
  });

  it("undated personal mention to A after vacate + B takes role does NOT forward to B, while ask inheritance still works", async () => {
    const owner = await member();
    const ownerUser = (await getUser(e, owner.userId)) as Member;
    const { token: ownerPat } = await createPat(
      e,
      owner.userId,
      "vacate-undated-3973",
    );
    const space = ns("vacateundated3973");
    const doc = await publish(
      E(),
      ownerUser,
      {
        title: "Vacate Undated Forward Doc",
        format: "html",
        content: "<p>Doc</p>",
        comments: "everyone",
      } as never,
      null,
      undefined,
      "create",
    );

    const sA = await openLinkedSession(
      owner.userId,
      ownerPat,
      "UndatedBoxA",
      "undatedA",
      "Undated A",
      space,
      clients,
    );
    const sB = await openLinkedSession(
      owner.userId,
      ownerPat,
      "UndatedBoxB",
      "undatedB",
      "Undated B",
      space,
      clients,
    );

    // A holds role R ("Ops") and posts an ask during A's tenure.
    await assignRole(owner.cookie, space, "Ops", sA.agentId);
    await waitFor(sA.d, "renamed");

    const askDuringTenure = (await postAsk(sA.mcp, doc.id, "Tenure ask?"))
      .structuredContent as { threadId: string; commentId: string };

    // A vacates role R (holds no current role), then B takes role R.
    await assignRole(owner.cookie, space, "Ops", null);
    await waitFor(sA.d, "renamed");
    await assignRole(owner.cookie, space, "Ops", sB.agentId);
    await waitFor(sB.d, "renamed");

    const hub = await hubOf(owner.userId);
    const aRow = (await hub.snapshot()).agents.find((a) => a.id === sA.agentId);
    expect(aRow).toBeDefined();
    if (!aRow) throw new Error("expected agent A in hub snapshot");
    const aIdentity = sA.identityId;

    // Undated roleForward (both by A's identity and by name) must exclude vacancy rows.
    const fwdByIdentity = await runInDurableObject(hub, (_, st) =>
      roleForward(st.storage.sql, "owner", space, "ops", aIdentity, null),
    );
    expect(fwdByIdentity).toBeNull();

    const fwdByName = await runInDurableObject(hub, (_, st) =>
      roleForward(st.storage.sql, "owner", space, "ops", null, null),
    );
    expect(fwdByName).toBeNull();

    // Real hub undated mention addressed to A's identity at A's old role name is
    // NOT forwarded to B (dropped on identity mismatch), while a mention to A's
    // identity at A's current name still reaches A.
    const docUrl = `https://app.test/a/${doc.id}`;
    const mentionOldName = await hub.deliverNotice({
      id: id("mention-old"),
      to: { namespace: space, name: "Ops" },
      toIdentity: aIdentity,
      kind: "comment",
      text: "personal mention for A (old name)",
      artifactId: doc.id,
      version: 1,
      url: docUrl,
      coalesceKey: `${doc.id}:old`,
      from: NOTICE_SENDER,
    });
    expect(mentionOldName).toBe("dropped");

    const mentionCurrentName = await hub.deliverNotice({
      id: id("mention-cur"),
      to: { namespace: space, name: aRow.name },
      toIdentity: aIdentity,
      kind: "comment",
      text: "personal mention for A (current name)",
      artifactId: doc.id,
      version: 1,
      url: docUrl,
      coalesceKey: `${doc.id}:cur`,
      from: NOTICE_SENDER,
    });
    expect(mentionCurrentName).toBe("delivered");
    const deliveredToA = await waitFor(sA.d, "deliver");
    expect(deliveredToA.to_ref).toBe("undatedA");
    expect(deliveredToA.body).toContain(
      "personal mention for A (current name)",
    );

    // Role-scoped ask inheritance for asks posted during A's tenure still works for B.
    const bWithdraw = await tool(sB.mcp, "withdraw_ask", {
      id: doc.id,
      threadId: askDuringTenure.threadId,
      commentId: askDuringTenure.commentId,
    });
    expect(bWithdraw.isError, toolText(bWithdraw)).toBeFalsy();
    expect(await askIndexCount(doc.id, askDuringTenure.commentId)).toBe(0);
  });

  it("repeated tenure (A -> C -> A -> vacate -> B): undated forward/mention for A does NOT fall back to earlier handover to C and reach B, while B still inherits A's asks", async () => {
    const owner = await member();
    const ownerUser = (await getUser(e, owner.userId)) as Member;
    const { token: ownerPat } = await createPat(
      e,
      owner.userId,
      "repeated-tenure-3973",
    );
    const space = ns("repeatedtenure3973");
    const doc = await publish(
      E(),
      ownerUser,
      {
        title: "Repeated Tenure Doc",
        format: "html",
        content: "<p>Doc</p>",
        comments: "everyone",
      } as never,
      null,
      undefined,
      "create",
    );

    const sA = await openLinkedSession(
      owner.userId,
      ownerPat,
      "RepBoxA",
      "repA",
      "Rep A",
      space,
      clients,
    );
    const sC = await openLinkedSession(
      owner.userId,
      ownerPat,
      "RepBoxC",
      "repC",
      "Rep C",
      space,
      clients,
    );
    const sB = await openLinkedSession(
      owner.userId,
      ownerPat,
      "RepBoxB",
      "repB",
      "Rep B",
      space,
      clients,
    );

    // 1. A holds R ("Ops") and posts an ask during A's first tenure.
    await assignRole(owner.cookie, space, "Ops", sA.agentId);
    await waitFor(sA.d, "renamed");
    const askTenure1 = (await postAsk(sA.mcp, doc.id, "First tenure ask?"))
      .structuredContent as { threadId: string; commentId: string };

    // 2. A hands R to C.
    await assignRole(owner.cookie, space, "Ops", sC.agentId);
    await waitFor(sA.d, "renamed");
    await waitFor(sC.d, "renamed");

    // 3. C hands R back to A, and A posts an ask during A's second tenure.
    await assignRole(owner.cookie, space, "Ops", sA.agentId);
    await waitFor(sC.d, "renamed");
    await waitFor(sA.d, "renamed");
    const askTenure2 = (await postAsk(sA.mcp, doc.id, "Second tenure ask?"))
      .structuredContent as { threadId: string; commentId: string };

    // 4. A vacates R, then B takes R.
    await assignRole(owner.cookie, space, "Ops", null);
    await waitFor(sA.d, "renamed");
    await assignRole(owner.cookie, space, "Ops", sB.agentId);
    await waitFor(sB.d, "renamed");

    const hub = await hubOf(owner.userId);
    const aRow = (await hub.snapshot()).agents.find((a) => a.id === sA.agentId);
    expect(aRow).toBeDefined();
    if (!aRow) throw new Error("expected agent A in hub snapshot");

    // Undated roleForward must see A's latest move (vacancy) and return null
    // rather than falling back to A's earlier handover to C.
    const fwdByIdentity = await runInDurableObject(hub, (_, st) =>
      roleForward(st.storage.sql, "owner", space, "ops", sA.identityId, null),
    );
    expect(fwdByIdentity).toBeNull();

    const fwdByName = await runInDurableObject(hub, (_, st) =>
      roleForward(st.storage.sql, "owner", space, "ops", null, null),
    );
    expect(fwdByName).toBeNull();

    // Real hub undated mention for A's identity at old role name must NOT reach B.
    const docUrl = `https://app.test/a/${doc.id}`;
    const mentionOldName = await hub.deliverNotice({
      id: id("rep-mention-old"),
      to: { namespace: space, name: "Ops" },
      toIdentity: sA.identityId,
      kind: "comment",
      text: "personal mention for A after repeated tenure",
      artifactId: doc.id,
      version: 1,
      url: docUrl,
      coalesceKey: `${doc.id}:rep-old`,
      from: NOTICE_SENDER,
    });
    expect(mentionOldName).toBe("dropped");

    // Mention to A's current name still reaches A.
    const mentionCurrentName = await hub.deliverNotice({
      id: id("rep-mention-cur"),
      to: { namespace: space, name: aRow.name },
      toIdentity: sA.identityId,
      kind: "comment",
      text: "personal mention for A (current name, repeated tenure)",
      artifactId: doc.id,
      version: 1,
      url: docUrl,
      coalesceKey: `${doc.id}:rep-cur`,
      from: NOTICE_SENDER,
    });
    expect(mentionCurrentName).toBe("delivered");
    const deliveredToA = await waitFor(sA.d, "deliver");
    expect(deliveredToA.to_ref).toBe("repA");
    expect(deliveredToA.body).toContain(
      "personal mention for A (current name, repeated tenure)",
    );

    // B still inherits and can withdraw asks posted during both of A's tenures.
    const bWithdraw1 = await tool(sB.mcp, "withdraw_ask", {
      id: doc.id,
      threadId: askTenure1.threadId,
      commentId: askTenure1.commentId,
    });
    expect(bWithdraw1.isError, toolText(bWithdraw1)).toBeFalsy();
    expect(await askIndexCount(doc.id, askTenure1.commentId)).toBe(0);

    const bWithdraw2 = await tool(sB.mcp, "withdraw_ask", {
      id: doc.id,
      threadId: askTenure2.threadId,
      commentId: askTenure2.commentId,
    });
    expect(bWithdraw2.isError, toolText(bWithdraw2)).toBeFalsy();
    expect(await askIndexCount(doc.id, askTenure2.commentId)).toBe(0);
  });
});
