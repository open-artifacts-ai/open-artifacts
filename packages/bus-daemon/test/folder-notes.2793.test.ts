// #2793 S6: the daemon wires the folder map (S2) into its routing (S3): the
// default lookup is the folder map, namespaces read the home instance's own
// approvals, a session in an unmapped folder is told how to answer, and a
// changed repo suggestion is said once and moves nothing.
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { callTool, TOOLS } from "@oa/bus-adapter-claude-code";
import { ADAPTER_CAPS, daemonLinkProof, daemonStatus } from "@oa/bus-ipc";
import { afterEach, describe, expect, it, vi } from "vitest";
import { NO_INSTANCE, writeFolders } from "../src/folders.ts";
import { daemonHarness, stopAll } from "./helpers.ts";

afterEach(stopAll);

const TOKEN_A = "oa_machine_SECRETSECRETSECRET11111111111111";
const TOKEN_B = `oa_machine_${"b".repeat(28)}7f3a`;
const HASH_A = "a".repeat(64);
const scratch = (p: string) => realpathSync(mkdtempSync(join(tmpdir(), p)));

function twoInstanceHome() {
  const home = scratch("ob-s6-home-");
  writeFileSync(
    join(home, "machine.json"),
    JSON.stringify({
      hub: "https://a.example.test",
      machine_id: "m",
      label: "l",
      machine_token: TOKEN_A,
    }),
    { mode: 0o600 },
  );
  mkdirSync(join(home, "instances"), { recursive: true, mode: 0o700 });
  writeFileSync(
    join(home, "instances", "b.json"),
    JSON.stringify({
      name: "b",
      hub: "https://b.example.test",
      machine_id: "",
      label: "l",
      machine_token: TOKEN_B,
    }),
    { mode: 0o600 },
  );
  return home;
}

const filesOf = async (
  h: Awaited<ReturnType<typeof daemonHarness>>,
  ref: string,
  cwd: string,
) => {
  const c = await h.adapter(ref, { cwd });
  const me = await c.request({ type: "self", row: true });
  return me.type === "agent" ? (me.agent?.config_files ?? []) : [];
};

describe("folder map wired into the daemon (#2793 S6)", () => {
  it("all nine tools show only the attested folder and configured aliases (#4995)", async () => {
    const home = twoInstanceHome();
    const dir = scratch("ob-s6-u-");
    writeFolders(
      {
        map: { "/unrelated/project": "b", [dir]: NO_INSTANCE },
        no: {},
        seen: {},
      },
      home,
    );
    const h = await daemonHarness({
      instancesHome: home,
      attest: () => ({ ok: true, cwd: dir }),
    });
    const client = await h.adapter("u1", {
      cwd: "/unrelated/project",
      caps: [ADAPTER_CAPS.follow, ADAPTER_CAPS.reach],
    });
    const expected = `The folder "${dir}" is not mapped to an Open Artifacts instance. The configured instances are main and b. Ask the user to run \`oa-bus use <instance>\` in this folder, or start the session in a connected folder listed by \`oa-bus status --instances\`. To reach agents in another project on the same instance, run \`oa-bus link . <other-folder>\`.`;
    expect(await client.request({ type: "self", row: true })).toMatchObject({
      type: "error",
      code: "hub_unavailable",
      message: expected,
      unmapped: { cwd: dir, instances: ["main", "b"] },
    });
    const args = {
      to: "other",
      text: "private-message",
      msg_id: "mmmmmmmmmmmmmmm1",
      state: "working",
      artifact: "project",
      namespaces: ["example"],
    };
    for (const { name } of TOOLS) {
      const out = await callTool(name, args, client);
      expect(out, name).toEqual({
        isError: true,
        content: [{ type: "text", text: expected }],
      });
      expect(JSON.stringify(out)).not.toMatch(
        /SECRET|oa_machine_|example\.test|unrelated|private-message/,
      );
    }
    // Internal identity and habits still work, without sending to a guessed hub.
    expect(await client.request({ type: "self" })).toMatchObject({
      type: "agent",
      agent: { live: false },
    });
    expect((await client.request({ type: "habits" })).type).toBe("habits");
    expect(h.daemon.agents.byRef("u1")?.instance).toBeUndefined();
    await h.barrier();
    expect(h.of("agent_up")).toEqual([]);
    expect(h.of("send")).toEqual([]);
  });

  it("does not advertise a placeholder main when no instance is configured (#4995)", async () => {
    const h = await daemonHarness({
      instancesHome: scratch("ob-empty-"),
      homeLookup: () => ({ unmapped: true }),
    });
    const client = await h.adapter("empty", { cwd: "/work/oa-mac-test" });
    expect(await callTool("self", {}, client)).toEqual({
      isError: true,
      content: [
        {
          type: "text",
          text: 'The folder "/work/oa-mac-test" is not mapped to an Open Artifacts instance. No instances are configured. Run `oa-bus install` first. Ask the user to run `oa-bus use <instance>` in this folder, or start the session in a connected folder listed by `oa-bus status --instances`. To reach agents in another project on the same instance, run `oa-bus link . <other-folder>`.',
        },
      ],
    });
  });

  it("omits unreadable aliases, addresses and credential-shaped directory names from the IPC error (#4995)", async () => {
    const home = twoInstanceHome();
    writeFileSync(join(home, "instances", "b.json"), "malformed-SECRET");
    writeFileSync(
      join(home, "instances", "oa_pat_SECRET.json"),
      JSON.stringify({ hub: "https://private.example.test" }),
      { mode: 0o600 },
    );
    writeFolders({ map: { "/work": NO_INSTANCE }, no: {}, seen: {} }, home);
    const h = await daemonHarness({ instancesHome: home });
    const client = await h.adapter("u2", {
      cwd: `/work/${TOKEN_B}/oa_pat_SECRET/subfolder`,
    });
    const response = await client.request({ type: "self", row: true });
    expect(response).toMatchObject({
      type: "error",
      unmapped: {
        cwd: "/work/[redacted]/[redacted]/subfolder",
        instances: ["main"],
      },
      message: expect.stringContaining("The configured instance is main."),
    });
    expect(JSON.stringify(response)).not.toMatch(
      /SECRET|oa_machine_|example\.test|machine\.json/,
    );
  });

  it("a mapped folder gets no note; a changed suggestion is said once and moves nothing", async () => {
    const home = twoInstanceHome();
    const dir = scratch("ob-s6-m-");
    writeFolders({ map: { [dir]: "main" }, no: {}, seen: {} }, home);
    writeFileSync(
      join(dir, ".oa-bus.json"),
      JSON.stringify({ instance: "https://xn--80ak6aa92e.example.com" }),
      { mode: 0o600 },
    );
    const h = await daemonHarness({ instancesHome: home });
    const first = await filesOf(h, "m1", dir);
    expect(first).toEqual([
      expect.objectContaining({
        state: "noted",
        reason:
          "This repo now suggests https://xn--80ak6aa92e.example.com. Nothing changed: this folder keeps its answer.",
      }),
    ]);
    expect(h.daemon.agents.byRef("m1")?.instance).toBe("main");
    // Said once: the next session in the folder hears nothing.
    expect(await filesOf(h, "m2", dir)).toEqual([]);
  });

  it("a suggestion equal to the saved one is not news", async () => {
    const home = twoInstanceHome();
    const dir = scratch("ob-s6-s-");
    const addr = "https://same.example.com";
    writeFolders(
      { map: { [dir]: "main" }, no: {}, seen: { [dir]: addr } },
      home,
    );
    writeFileSync(
      join(dir, ".oa-bus.json"),
      JSON.stringify({ instance: addr }),
      { mode: 0o600 },
    );
    const h = await daemonHarness({ instancesHome: home });
    expect(await filesOf(h, "s1", dir)).toEqual([]);
  });

  it("a live session keeps its hub when an instance is added; only later sessions use the new map", async () => {
    // Main only: every folder is main.
    const home = scratch("ob-s6-add-");
    writeFileSync(
      join(home, "machine.json"),
      JSON.stringify({
        hub: "https://a.example.test",
        machine_id: "m",
        label: "l",
        machine_token: TOKEN_A,
      }),
      { mode: 0o600 },
    );
    const dir = scratch("ob-s6-live-");
    const h = await daemonHarness({ instancesHome: home });
    await h.adapter("early", { cwd: dir });
    expect(h.daemon.agents.byRef("early")?.instance).toBe("main");
    await h.next("agent_up");
    // `oa-bus add` completes: a second instance; unmapped folders default to main (#5288).
    mkdirSync(join(home, "instances"), { recursive: true, mode: 0o700 });
    writeFileSync(
      join(home, "instances", "b.json"),
      JSON.stringify({
        name: "b",
        hub: "https://b.example.test",
        machine_id: "",
        label: "l",
        machine_token: TOKEN_B,
      }),
      { mode: 0o600 },
    );
    await h.adapter("late", { cwd: dir });
    expect(h.daemon.agents.byRef("early")?.instance).toBe("main");
    expect(h.daemon.agents.byRef("early")?.live).toBe(true);
    expect(h.daemon.agents.byRef("late")?.instance).toBe("main");
    // Explicit opt-out applies to new sessions without moving live ones.
    writeFolders({ map: { [dir]: NO_INSTANCE }, no: {}, seen: {} }, home);
    const optedOut = await h.adapter("opted-out", { cwd: dir });
    expect(h.daemon.agents.byRef("early")?.instance).toBe("main");
    expect(h.daemon.agents.byRef("opted-out")?.instance).toBeUndefined();
    expect(await optedOut.request({ type: "self", row: true })).toMatchObject({
      type: "error",
      code: "hub_unavailable",
    });
    await vi.waitFor(() => expect(h.daemon.hub.open).toBe(true));
  });

  it("an opted-out Claude session after adding a secondary before daemon restart does not link on main (#5288)", async () => {
    const home = scratch("ob-s6-prerestart-");
    writeFileSync(
      join(home, "machine.json"),
      JSON.stringify({
        hub: "https://a.example.test",
        machine_id: "m",
        label: "l",
        machine_token: TOKEN_A,
      }),
      { mode: 0o600 },
    );
    const sessions = scratch("ob-s6-claude-");
    const dir = scratch("ob-s6-optout-");
    const h = await daemonHarness({
      instancesHome: home,
      claude: {
        sessionsDir: sessions,
        socketsDir: join(sessions, "r"),
        syncMs: 20,
        procStart: () => "t0",
        isRunning: () => true,
      },
    });
    // Add secondary + opt out folder while daemon is still single-lane (before restart).
    mkdirSync(join(home, "instances"), { recursive: true, mode: 0o700 });
    writeFileSync(
      join(home, "instances", "b.json"),
      JSON.stringify({
        name: "b",
        hub: "https://b.example.test",
        machine_id: "",
        label: "l",
        machine_token: TOKEN_B,
      }),
      { mode: 0o600 },
    );
    writeFolders({ map: { [dir]: NO_INSTANCE }, no: {}, seen: {} }, home);
    writeFileSync(
      join(sessions, "4545.json"),
      JSON.stringify({
        pid: 4545,
        sessionId: "so",
        procStart: "t0",
        name: "name-so",
        messagingSocketPath: "",
        cwd: dir,
      }),
      { mode: 0o600 },
    );
    await vi.waitFor(() => expect(h.daemon.agents.byRef("so")).toBeDefined());
    expect(h.daemon.agents.byRef("so")?.instance).toBeUndefined();
    expect(
      await daemonLinkProof({ path: h.socketPath, pid: 4545, hash: HASH_A }),
    ).toBe(true);
    await h.barrier();
    expect(h.of("link_bind")).toEqual([]);
    const st = await daemonStatus({ path: h.socketPath, timeoutMs: 3000 });
    const optSession = st.claude_sessions?.find((s) => s.cwd === dir);
    expect(optSession).toBeDefined();
    expect(optSession?.state).not.toBe("linked");
    expect(st.unbound_proofs).toContainEqual(
      expect.objectContaining({ pid: 4545, cause: "unmapped_folder" }),
    );

    // Explicit mapping to the newly added secondary before restart also must not link on main.
    const dirB = scratch("ob-s6-sec-");
    writeFolders(
      { map: { [dir]: NO_INSTANCE, [dirB]: "b" }, no: {}, seen: {} },
      home,
    );
    writeFileSync(
      join(sessions, "4646.json"),
      JSON.stringify({
        pid: 4646,
        sessionId: "sb-pre",
        procStart: "t0",
        name: "name-sb-pre",
        messagingSocketPath: "",
        cwd: dirB,
      }),
      { mode: 0o600 },
    );
    await vi.waitFor(() =>
      expect(h.daemon.agents.byRef("sb-pre")).toBeDefined(),
    );
    expect(h.daemon.agents.byRef("sb-pre")?.instance).toBeUndefined();
    expect(
      await daemonLinkProof({ path: h.socketPath, pid: 4646, hash: HASH_A }),
    ).toBe(true);
    await h.barrier();
    expect(h.of("link_bind")).toEqual([]);
    const st2 = await daemonStatus({ path: h.socketPath, timeoutMs: 3000 });
    const secSession = st2.claude_sessions?.find((s) => s.cwd === dirB);
    expect(secSession).toBeDefined();
    expect(secSession?.state).not.toBe("linked");
    expect(st2.unbound_proofs).toContainEqual(
      expect.objectContaining({ pid: 4646, cause: "unmapped_folder" }),
    );

    // Deleted/stale instance mapping before restart also holds the proof and does not link on main.
    const dirGone = scratch("ob-s6-gone-");
    writeFolders(
      {
        map: { [dir]: NO_INSTANCE, [dirB]: "b", [dirGone]: "deleted" },
        no: {},
        seen: {},
      },
      home,
    );
    writeFileSync(
      join(sessions, "4747.json"),
      JSON.stringify({
        pid: 4747,
        sessionId: "sgone-pre",
        procStart: "t0",
        name: "name-sgone-pre",
        messagingSocketPath: "",
        cwd: dirGone,
      }),
      { mode: 0o600 },
    );
    await vi.waitFor(() =>
      expect(h.daemon.agents.byRef("sgone-pre")).toBeDefined(),
    );
    expect(h.daemon.agents.byRef("sgone-pre")?.instance).toBeUndefined();
    expect(
      await daemonLinkProof({ path: h.socketPath, pid: 4747, hash: HASH_A }),
    ).toBe(true);
    await h.barrier();
    expect(h.of("link_bind")).toEqual([]);
    const st3 = await daemonStatus({ path: h.socketPath, timeoutMs: 3000 });
    const goneSession = st3.claude_sessions?.find((s) => s.cwd === dirGone);
    expect(goneSession).toBeDefined();
    expect(goneSession?.state).not.toBe("linked");
    expect(st3.unbound_proofs).toContainEqual(
      expect.objectContaining({ pid: 4747, cause: "unmapped_folder" }),
    );
  });

  it("namespace approval is read from the home instance's own file", async () => {
    const home = twoInstanceHome();
    const dir = scratch("ob-s6-ns-");
    writeFolders({ map: { [dir]: "b" }, no: {}, seen: {} }, home);
    writeFileSync(
      join(dir, ".oa-bus.json"),
      JSON.stringify({ namespace: "team" }),
      { mode: 0o600 },
    );
    // Approved for main only: no approval on b.
    writeFileSync(
      join(home, "namespaces.json"),
      JSON.stringify({ approved: [{ dir, namespace: "team" }] }),
      { mode: 0o600 },
    );
    const h = await daemonHarness({
      instancesHome: home,
      resolveNamespace: undefined as never,
    });
    await h.adapter("n1", { cwd: dir });
    expect(h.daemon.agents.byRef("n1")?.namespace).not.toBe("team");
    // Approved on b's own file: it counts.
    writeFileSync(
      join(home, "namespaces.b.json"),
      JSON.stringify({ approved: [{ dir, namespace: "team" }] }),
      { mode: 0o600 },
    );
    await h.adapter("n2", { cwd: dir });
    expect(h.daemon.agents.byRef("n2")?.namespace).toBe("team");
  });
});
