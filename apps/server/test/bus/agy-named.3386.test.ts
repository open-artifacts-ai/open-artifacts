// #3386: an Antigravity session named by a person (/rename or Name in Open
// Artifacts) shows in the @ list (including on another person's page where the
// member can comment), receives mentions, and stays named across close/reopen;
// an automatic summary alone stays unnamed and hidden.
import { BUS_CAPS, type ClientFrame } from "@oa/bus-protocol";
import { type ArtifactAgent, type Member, newId, R } from "@oa/shared";
import { describe, expect, it } from "vitest";
import { createApp } from "../../src/app.js";
import { publish } from "../../src/services/artifacts.js";
import { getUser } from "../../src/services/users.js";
import { api, login } from "../helpers.js";
import {
  daemon,
  e,
  fence,
  hello,
  hubOf,
  machine,
  ns,
  up,
  waitFor,
} from "./helpers.js";

const app = createApp();
const tag = newId().slice(0, 6).toLowerCase();
let seq = 0;
const id = (t: string) => `${t}${++seq}`;
const uniq = (t: string) => `${t}${++seq}x${Date.now() % 1e8}`;

async function sharedPage(
  owner: { cookie: string; userId: string },
  commenterEmail: string,
): Promise<string> {
  const user = (await getUser(e, owner.userId)) as Member;
  const page = await publish(
    e,
    user,
    {
      title: "Team doc",
      format: "html",
      content: "<p>Hello</p>",
      visibility: "private",
    },
    null,
  );
  const share = await api(app, R.shares(page.id), owner.cookie, {
    method: "PUT",
    body: { email: commenterEmail, role: "commenter" },
  });
  expect(share.status).toBe(200);
  return page.id;
}

const listed = async (pageId: string, cookie: string) => {
  const r = await api(app, R.artifactAgents(pageId), cookie);
  expect(r.status).toBe(200);
  const j = (await r.json()) as ArtifactAgent[] | { agents: ArtifactAgent[] };
  return Array.isArray(j) ? j : j.agents;
};

describe("Antigravity named sessions on the hub and @ list (#3386)", () => {
  it("hides an auto-titled agy session, lists a /rename agy on someone else's page, delivers mentions, and keeps it on reopen", async () => {
    const owner = await login(`agy-owner-${tag}@team.test`, "member");
    const leo = await login(`agy-leo-${tag}@team.test`, "member");
    const pageId = await sharedPage(owner, `agy-leo-${tag}@team.test`);

    const mach = await machine("Laptop", leo.userId);
    const d = await daemon(mach.token);
    d.send({
      ...hello(id("h")),
      caps: [BUS_CAPS.follow, BUS_CAPS.nameChosen],
    } as ClientFrame);
    await waitFor(d, "hello_ok");
    const space = ns("agy");

    const autoRef = uniq("agy-auto");
    d.send({
      ...up(id("u"), autoRef, "red-line-route-policy-fix", space),
      kind: "antigravity",
    } as ClientFrame);
    await waitFor(d, "agent_ok");

    const namedRef = uniq("agy-named");
    d.send({
      ...up(id("u"), namedRef, "agy", space),
      kind: "antigravity",
    } as ClientFrame);
    await waitFor(d, "agent_ok");

    const hub = await hubOf(leo.userId);
    // Both start unnamed and hidden from the @ list.
    const snapBefore = (await hub.snapshot()).agents;
    expect(
      snapBefore.find((a) => a.name === "red-line-route-policy-fix")?.unnamed,
    ).toBe(true);
    expect(snapBefore.find((a) => a.name === "agy")?.unnamed).toBe(true);
    expect(await listed(pageId, leo.cookie)).toEqual([]);

    // Person renames the second agy session with /rename (5 words).
    const chosenName = "OA Routes - title check";
    d.send({
      v: 1,
      id: id("r"),
      type: "rename",
      agent_ref: namedRef,
      proposed_name: chosenName,
      name_kind: "chosen",
      name_chosen: true,
    } as ClientFrame);
    expect((await waitFor(d, "renamed")).bus_name).toBe(chosenName);

    const snapAfter = (await hub.snapshot()).agents;
    expect(
      snapAfter.find((a) => a.name === chosenName)?.unnamed,
    ).toBeUndefined();
    expect(
      snapAfter.find((a) => a.name === "red-line-route-policy-fix")?.unnamed,
    ).toBe(true);

    // Appears in the @ list on someone else's page; auto-titled session stays hidden.
    const agents = await listed(pageId, leo.cookie);
    expect(agents.map((a) => a.name)).toEqual([chosenName]);

    // Mentioning it on that page delivers to the agy session.
    const target = agents[0];
    expect(target).toBeDefined();
    if (!target) throw new Error("expected named agy in @ list");
    const comment = await api(app, R.comments(pageId), leo.cookie, {
      method: "POST",
      body: {
        anchor: { kind: "note" },
        body: `@${chosenName} please check`,
        mentions: [{ key: target.key }],
      },
    });
    expect(comment.status).toBe(201);
    const delivered = await waitFor(d, "deliver");
    expect(delivered.to_ref).toBe(namedRef);
    expect(delivered.body).toContain(pageId);

    // Close and reopen (restart/resume of the same conversation) keeps exact name + named state.
    d.send({ v: 1, id: id("d"), type: "agent_down", agent_ref: namedRef });
    await fence(d);
    d.send({
      ...up(id("u"), namedRef, chosenName, space),
      kind: "antigravity",
      name_chosen: true,
    } as ClientFrame);
    expect((await waitFor(d, "agent_ok")).bus_name).toBe(chosenName);

    const snapReopen = (await hub.snapshot()).agents;
    expect(
      snapReopen.find((a) => a.name === chosenName)?.unnamed,
    ).toBeUndefined();
    expect((await listed(pageId, leo.cookie)).map((a) => a.name)).toEqual([
      chosenName,
    ]);

    // A resumed/freshly-connected agy conversation that already has a multi-word /rename
    // registers directly with name_chosen: true, keeps its exact name, and appears in @.
    const resumedRef = uniq("agy-resumed");
    const longChosen = "OA Efficiency L - stuck prompt notice";
    d.send({
      ...up(id("u"), resumedRef, longChosen, space),
      kind: "antigravity",
      name_chosen: true,
    } as ClientFrame);
    expect((await waitFor(d, "agent_ok")).bus_name).toBe(longChosen);
    expect((await listed(pageId, leo.cookie)).map((a) => a.name)).toContain(
      longChosen,
    );
  });

  it("replacing a starting agy placeholder with a pre-conversation /rename updates agentByNativeRef and lists it in @", async () => {
    const owner = await login(`agy-pre-o-${tag}@team.test`, "member");
    const leo = await login(`agy-pre-l-${tag}@team.test`, "member");
    const pageId = await sharedPage(owner, `agy-pre-l-${tag}@team.test`);

    const mach = await machine("Laptop", leo.userId);
    const d = await daemon(mach.token);
    d.send({
      ...hello(id("h")),
      caps: [
        BUS_CAPS.ids,
        BUS_CAPS.mailbox,
        BUS_CAPS.follow,
        BUS_CAPS.nameChosen,
      ],
    } as ClientFrame);
    await waitFor(d, "hello_ok");
    const space = ns("agy-pre");

    const startRef = uniq("agy-starting-56212");
    d.send({
      ...up(id("u"), startRef, "agy", space),
      kind: "antigravity",
    } as ClientFrame);
    const startOk = await waitFor(d, "agent_ok");
    expect(startOk.bus_name).toBe("agy");

    const hub = await hubOf(leo.userId);
    expect(await listed(pageId, leo.cookie)).toEqual([]);

    const preNamedRef = uniq("agy-prenamed");
    const preNamed = "agy link demo";
    d.send({
      ...up(id("u"), preNamedRef, preNamed, space),
      kind: "antigravity",
      name_chosen: true,
      replaces: startRef,
    } as ClientFrame);
    expect((await waitFor(d, "agent_ok")).bus_name).toBe(preNamed);

    const byNative = await hub.agentByNativeRef("antigravity", preNamedRef);
    expect(byNative.identity?.name).toBe(preNamed);
    const snap = (await hub.snapshot()).agents;
    expect(snap.some((a) => a.name === startOk.bus_name)).toBe(false);
    expect(snap.find((a) => a.name === preNamed)?.unnamed).toBeUndefined();
    expect((await listed(pageId, leo.cookie)).map((a) => a.name)).toEqual([
      preNamed,
    ]);
  });

  it("naming an unnamed agy session in Open Artifacts (roles) lists it in @, delivers mentions, and survives close/reopen", async () => {
    const owner = await login(`agy-ro-${tag}@team.test`, "member");
    const leo = await login(`agy-rl-${tag}@team.test`, "member");
    const pageId = await sharedPage(owner, `agy-rl-${tag}@team.test`);

    const mach = await machine("Laptop", leo.userId);
    const d = await daemon(mach.token);
    d.send({
      ...hello(id("h")),
      caps: [BUS_CAPS.follow, BUS_CAPS.nameChosen],
    } as ClientFrame);
    await waitFor(d, "hello_ok");
    const space = ns("agy-role");

    const ref = uniq("agy-oa");
    d.send({
      ...up(id("u"), ref, "auto-title-only", space),
      kind: "antigravity",
    } as ClientFrame);
    await waitFor(d, "agent_ok");

    const hub = await hubOf(leo.userId);
    const agent = (await hub.snapshot()).agents.find(
      (a) => a.name === "auto-title-only",
    );
    expect(agent?.unnamed).toBe(true);
    if (!agent) throw new Error("expected unnamed agy agent");
    expect(await listed(pageId, leo.cookie)).toEqual([]);

    const roleName = uniq("OA Agy Role");
    const put = await api(app, R.busRoles, leo.cookie, {
      method: "PUT",
      body: { namespace: space, name: roleName, agentId: agent.id },
    });
    expect(put.status).toBe(200);

    const snap = (await hub.snapshot()).agents.find((a) => a.id === agent.id);
    expect(snap?.unnamed).toBeUndefined();
    expect(snap?.role).toBe(roleName);

    const agents = await listed(pageId, leo.cookie);
    expect(agents.map((a) => a.name)).toEqual([roleName]);
    const listedRole = agents[0];
    if (!listedRole) throw new Error("expected role in @ list");

    const comment = await api(app, R.comments(pageId), leo.cookie, {
      method: "POST",
      body: {
        anchor: { kind: "note" },
        body: `@${roleName} take a look`,
        mentions: [{ key: listedRole.key }],
      },
    });
    expect(comment.status).toBe(201);
    const delivered = await waitFor(d, "deliver");
    expect(delivered.to_ref).toBe(ref);

    // Close and reopen the same agy conversation: still holds the role and stays listed.
    d.send({ v: 1, id: id("d"), type: "agent_down", agent_ref: ref });
    await fence(d);
    d.send({
      ...up(id("u"), ref, "auto-title-only", space),
      kind: "antigravity",
    } as ClientFrame);
    await waitFor(d, "agent_ok");

    const after = await listed(pageId, leo.cookie);
    expect(after).toEqual([
      expect.objectContaining({ name: roleName, online: true }),
    ]);
  });
});
