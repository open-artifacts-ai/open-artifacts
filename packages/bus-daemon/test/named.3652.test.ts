// #3652: a session a person named must never read as unnamed. Two places
// dropped the provenance flag for every adapter but pi: the rename frame
// (#1635's route) and the name a reconnecting adapter carries on its hello.
// CyberStrike/OpenCode renames and titles therefore read as harness defaults.
// The default a CyberStrike session mints for itself is OpenCode's, so it
// stays unnamed.
import { ADAPTER_CAPS, type Hello } from "@oa/bus-ipc";
import { BUS_CAPS, isFallbackName } from "@oa/bus-protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AgentTable } from "../src/agents.ts";
import { Pending, type RouteCtx, routeLocal } from "../src/routes.ts";
import { daemonHarness, hello, stopAll } from "./helpers.ts";

afterEach(async () => {
  await stopAll();
});

const adapterHello = (kind: string, caps?: string[]): Hello =>
  ({
    v: 1,
    id: "hello",
    type: "hello",
    kind,
    agent_ref: "A",
    pid: 1,
    attest: {},
    ...(caps ? { caps } : {}),
  }) as unknown as Hello;

const routeSetup = (kind: string) => {
  const agents = new AgentTable();
  agents.up({
    ref: "A",
    kind: kind as never,
    proposedName: "x",
    busName: "x",
    namespace: "ns",
    global: false,
    pid: 1,
    cwd: "/x",
    live: true,
  });
  const renamed: { name: string; chosen: boolean }[] = [];
  const ctx = {
    agents,
    pending: new Pending(),
    hub: { send: () => true },
    renamed: (_ref: string, name: string, chosen: boolean) =>
      renamed.push({ name, chosen }),
  } as unknown as RouteCtx;
  return { ctx, renamed };
};

describe("a rename frame's name_chosen is not pi's alone (#3652)", () => {
  for (const kind of ["pi", "cyberstrike"] as const)
    it(`keeps name_chosen from a ${kind} rename`, () => {
      const { ctx, renamed } = routeSetup(kind);
      const out = routeLocal(
        {
          v: 1,
          id: "7",
          type: "rename",
          name: "OA Security",
          name_chosen: true,
        } as never,
        adapterHello(kind, [ADAPTER_CAPS.rename, "mailbox"]),
        () => true,
        ctx,
      );
      expect(out).toBeUndefined();
      expect(renamed).toEqual([{ name: "OA Security", chosen: true }]);
    });

  it("a frame without the flag stays a harness title, not a chosen name", () => {
    const { ctx, renamed } = routeSetup("pi");
    routeLocal(
      {
        v: 1,
        id: "7",
        type: "rename",
        name: "Fixing the flaky login test",
      } as never,
      adapterHello("pi", [ADAPTER_CAPS.rename]),
      () => true,
      ctx,
    );
    expect(renamed).toEqual([
      { name: "Fixing the flaky login test", chosen: false },
    ]);
  });
});

describe("a reconnecting adapter's name keeps its name_chosen (#3652)", () => {
  /** The rename the daemon sent the hub for an adapter that reconnected. */
  async function reconnectRename(
    kind: "pi" | "cyberstrike",
    nameChosen: boolean,
  ) {
    const h = await daemonHarness({ claude: { syncMs: 20 } });
    h.toDaemon({
      id: "w",
      type: "hello_ok",
      machine_id: "1".repeat(16),
      machine_label: "laptop",
      server_version: "1",
      caps: [BUS_CAPS.ids, BUS_CAPS.mailbox, BUS_CAPS.nameChosen],
    });
    await h.quiet();
    const first = hello({
      kind,
      agent_ref: "A",
      pid: 1,
      cwd: "/x",
      proposed_name: `${kind}-2`,
    });
    await h.adapter("A", first);
    await h.quiet();
    // The same session comes back with the name a person gave it.
    await h.adapter(
      "A",
      hello({
        kind,
        agent_ref: "A",
        pid: 1,
        cwd: "/x",
        proposed_name: "OA Security",
        ...(nameChosen ? { name_chosen: true as const } : {}),
      }),
    );
    await h.quiet();
    return h
      .of("rename")
      .filter((f) => f.type === "rename" && f.proposed_name === "OA Security")
      .at(-1);
  }

  for (const kind of ["pi", "cyberstrike"] as const)
    it(`keeps name_chosen when a ${kind} session reconnects named`, async () => {
      expect(await reconnectRename(kind, true)).toMatchObject({
        proposed_name: "OA Security",
        name_chosen: true,
      });
    }, 10_000);

  it("a reconnect without the flag stays a harness title", async () => {
    // The hub takes the flag, so it says false rather than trusting the name.
    expect(await reconnectRename("cyberstrike", false)).toMatchObject({
      proposed_name: "OA Security",
      name_chosen: false,
    });
  }, 10_000);
});

describe("a first hello's name_chosen reaches the hub for pi and CyberStrike (#3652)", () => {
  async function firstUp(
    kind: "pi" | "cyberstrike",
    name: string,
    chosen: boolean,
  ) {
    const h = await daemonHarness({ claude: { syncMs: 20 } });
    h.toDaemon({
      id: "w",
      type: "hello_ok",
      machine_id: "1".repeat(16),
      machine_label: "laptop",
      server_version: "1",
      caps: [BUS_CAPS.ids, BUS_CAPS.mailbox, BUS_CAPS.nameChosen],
    });
    await h.quiet();
    await h.adapter(
      "A",
      hello({
        kind,
        agent_ref: "A",
        pid: 1,
        cwd: "/x",
        proposed_name: name,
        ...(chosen ? { name_chosen: true as const } : {}),
      }),
    );
    return h.next("agent_up");
  }

  for (const kind of ["pi", "cyberstrike"] as const) {
    it(`${kind}: a person's name registers as chosen`, async () => {
      expect(await firstUp(kind, "OA Security", true)).toMatchObject({
        kind,
        proposed_name: "OA Security",
        name_chosen: true,
      });
    }, 10_000);

    it(`${kind}: a name with no provenance stays unnamed`, async () => {
      const up = await firstUp(
        kind,
        kind === "pi" ? "pi-2" : "opencode-2",
        false,
      );
      expect(up).not.toHaveProperty("name_chosen");
    }, 10_000);
  }
});

describe("CyberStrike's own default names stay unnamed (#3652)", () => {
  for (const name of ["cyberstrike", "cyberstrike-2", "opencode", "opencode-3"])
    it(`"${name}" is a harness default`, () => {
      expect(isFallbackName(name, "cyberstrike")).toBe(true);
    });

  for (const name of ["OA Security", "OA Backend Codex", "OA Bus Pi"])
    it(`"${name}" is a person's name`, () => {
      expect(isFallbackName(name, "cyberstrike")).toBe(false);
    });
});
