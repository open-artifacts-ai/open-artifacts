// #3652: a session a person named must never be listed under "Not named yet"
// (the dashboard's `unnamed` row flag), whichever harness it runs in. The hub
// reads one flag: `name_chosen` on agent_up or on a rename. A name with no
// flag, or a default the harness minted, stays unnamed.
import { env } from "cloudflare:workers";
import { BUS_CAPS, type ClientFrame } from "@oa/bus-protocol";
import { newId, R } from "@oa/shared";
import { describe, expect, it } from "vitest";
import { createApp } from "../../src/app.js";
import { api, login } from "../helpers.js";
import { daemon, hello, hubOf, machine, ns, up, waitFor } from "./helpers.js";

const app = createApp();
const tag = newId().slice(0, 6).toLowerCase();
let seq = 0;
const id = (t: string) => `${t}${++seq}`;

type Kind = "cyberstrike" | "pi" | "codex";
const KINDS: { kind: Kind; named: string; auto: string }[] = [
  { kind: "cyberstrike", named: "OA Security", auto: "opencode-2" },
  { kind: "pi", named: "OA Docs Pi", auto: "pi-2" },
  { kind: "codex", named: "OA Backend Codex", auto: "codex" },
];

/** The agents the dashboard's /agents page reads, in each deployment mode. */
const MODES = [
  ["self-hosted", env],
  ["hosted", { ...env, HOSTED: "1", FEATURES: "bus" }],
] as const;

const unnamedOf = async (
  cookie: string,
  ev: unknown,
): Promise<Record<string, boolean>> => {
  const r = await api(app, R.busAgents, cookie, {}, ev);
  expect(r.status).toBe(200);
  const j = (await r.json()) as {
    agents: { name: string; unnamed?: boolean }[];
  };
  return Object.fromEntries(j.agents.map((a) => [a.name, a.unnamed === true]));
};

describe("user-named sessions are never 'Not named yet' (#3652)", () => {
  it("CyberStrike, Pi and Codex: a chosen name is named, a default or unflagged name stays unnamed, a later chosen rename names it", async () => {
    const leo = await login(`named-kinds-${tag}@team.test`, "member");
    const mach = await machine("Laptop", leo.userId);
    const d = await daemon(mach.token);
    d.send({
      ...hello(id("h")),
      caps: [BUS_CAPS.follow, BUS_CAPS.nameChosen],
    } as ClientFrame);
    await waitFor(d, "hello_ok");
    const space = ns("named-kinds");

    const refs: Record<string, string> = {};
    for (const { kind, named, auto } of KINDS) {
      // Registered with the flag: named.
      refs[`${kind}-named`] = `${kind}-n-${tag}-${++seq}`;
      d.send({
        ...up(id("u"), refs[`${kind}-named`] as string, named, space),
        kind,
        name_chosen: true,
      } as ClientFrame);
      await waitFor(d, "agent_ok");

      // Registered with a harness default: unnamed.
      refs[`${kind}-auto`] = `${kind}-a-${tag}-${++seq}`;
      d.send({
        ...up(id("u"), refs[`${kind}-auto`] as string, auto, space),
        kind,
      } as ClientFrame);
      await waitFor(d, "agent_ok");

      // A title with no provenance: unnamed, until a person renames it.
      const title = `${named} Draft`;
      refs[`${kind}-title`] = `${kind}-t-${tag}-${++seq}`;
      d.send({
        ...up(id("u"), refs[`${kind}-title`] as string, title, space),
        kind,
      } as ClientFrame);
      await waitFor(d, "agent_ok");
    }

    const hub = await hubOf(leo.userId);
    const before = (await hub.snapshot()).agents;
    for (const { kind, named, auto } of KINDS) {
      expect(before.find((a) => a.name === named)?.unnamed, kind).toBe(
        undefined,
      );
      expect(before.find((a) => a.name === auto)?.unnamed, kind).toBe(true);
      expect(before.find((a) => a.name === `${named} Draft`)?.unnamed).toBe(
        true,
      );
    }
    for (const [mode, ev] of MODES) {
      const rows = await unnamedOf(leo.cookie, ev);
      for (const { named, auto } of KINDS) {
        expect(rows[named], `${mode} ${named}`).toBe(false);
        expect(rows[auto], `${mode} ${auto}`).toBe(true);
        expect(rows[`${named} Draft`], `${mode} draft`).toBe(true);
      }
    }

    // A person's rename names the session in both modes.
    for (const { kind, named } of KINDS) {
      d.send({
        v: 1,
        id: id("r"),
        type: "rename",
        agent_ref: refs[`${kind}-title`] as string,
        proposed_name: `${named} Renamed`,
        name_kind: "chosen",
        name_chosen: true,
      } as ClientFrame);
      await waitFor(d, "renamed");
    }
    for (const [mode, ev] of MODES) {
      const rows = await unnamedOf(leo.cookie, ev);
      for (const { named } of KINDS)
        expect(rows[`${named} Renamed`], `${mode} ${named}`).toBe(false);
    }
  });

  it("a reconnect that repeats the person's name keeps it named", async () => {
    const leo = await login(`named-kinds-rc-${tag}@team.test`, "member");
    const mach = await machine("Laptop", leo.userId);
    const d = await daemon(mach.token);
    d.send({
      ...hello(id("h")),
      caps: [BUS_CAPS.follow, BUS_CAPS.nameChosen],
    } as ClientFrame);
    await waitFor(d, "hello_ok");
    const space = ns("named-kinds-rc");
    const ref = `cyberstrike-rc-${tag}`;
    d.send({
      ...up(id("u"), ref, "OA Security", space),
      kind: "cyberstrike",
      name_chosen: true,
    } as ClientFrame);
    await waitFor(d, "agent_ok");
    // The same session announces again (a daemon restart or auto-upgrade)
    // with the name and no flag: the hub never undoes what it recorded.
    d.send({
      ...up(id("u"), ref, "OA Security", space),
      kind: "cyberstrike",
    } as ClientFrame);
    await waitFor(d, "agent_ok");
    for (const [mode, ev] of MODES) {
      const rows = await unnamedOf(leo.cookie, ev);
      expect(rows["OA Security"], mode).toBe(false);
    }
  });
});
