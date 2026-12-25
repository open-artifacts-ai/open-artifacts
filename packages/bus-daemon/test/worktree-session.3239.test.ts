// #3239: a session in a linked git worktree is on the same instance and in the
// same namespace as the main checkout, and sends and receives there. A folder
// with no instance says so in `self` exactly as in `send`.
import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { callTool } from "@oa/bus-adapter-claude-code";
import { PING, PONG } from "@oa/bus-protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { WebSocket } from "ws";
import { NO_INSTANCE, writeFolders } from "../src/folders.ts";
import { resolveNamespace } from "../src/namespace.ts";
import { writeApprovals } from "../src/namespaces.ts";
import {
  daemonHarness,
  deliverFrame,
  PROBE,
  stopAll,
  wsServer,
} from "./helpers.ts";

afterEach(async () => {
  vi.unstubAllEnvs();
  await stopAll();
});

const scratch = (p: string) => realpathSync(mkdtempSync(join(tmpdir(), p)));

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", [
    "-C",
    cwd,
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.org",
    "-c",
    "commit.gpgsign=false",
    ...args,
  ]);

/** A repo with one commit and a worktree outside it. `tracked` is committed. */
function repo(tracked: Record<string, string> = {}) {
  const primary = join(scratch("ob-3239-p-"), "project");
  mkdirSync(primary);
  git(primary, "init", "-q");
  for (const [name, text] of Object.entries(tracked))
    writeFileSync(join(primary, name), text, { mode: 0o600 });
  git(primary, "add", "-A");
  git(primary, "commit", "--allow-empty", "-qm", "initial");
  const worktree = join(scratch("ob-3239-w-"), "side checkout");
  git(primary, "worktree", "add", "-q", "--detach", worktree);
  const sub = join(worktree, "packages", "deep");
  mkdirSync(sub, { recursive: true });
  return { primary, worktree, sub };
}

const CONFIG = JSON.stringify({ namespace: "team" });

const deps = (home: string, approvedDir: string) => {
  writeApprovals([{ dir: approvedDir, namespace: "team" }], home);
  return { namespacesFile: join(home, "namespaces.json") };
};

describe("a worktree's namespace (#3239)", () => {
  it.each(["untracked", "tracked"])(
    "is the main checkout's approved one, from an %s .oa-bus.json",
    (mode) => {
      const home = scratch("ob-3239-h-");
      const r = repo(mode === "tracked" ? { ".oa-bus.json": CONFIG } : {});
      if (mode === "untracked")
        writeFileSync(join(r.primary, ".oa-bus.json"), CONFIG, { mode: 0o600 });
      else execFileSync("chmod", ["600", join(r.worktree, ".oa-bus.json")]);
      const d = deps(home, r.primary);
      for (const cwd of [r.primary, r.worktree, r.sub])
        expect(resolveNamespace(cwd, d), cwd).toMatchObject({
          namespace: "team",
          source: "config",
        });
    },
  );

  it("is not taken from the main checkout by a copy git does not register", () => {
    const home = scratch("ob-3239-h-");
    const r = repo();
    writeFileSync(join(r.primary, ".oa-bus.json"), CONFIG, { mode: 0o600 });
    const copy = scratch("ob-3239-c-");
    writeFileSync(join(copy, ".git"), readFileSync(join(r.worktree, ".git")), {
      mode: 0o600,
    });
    expect(resolveNamespace(copy, deps(home, r.primary)).namespace).not.toBe(
      "team",
    );
  });

  it("does not use a namespace the worktree's own file asks for unapproved", () => {
    const home = scratch("ob-3239-h-");
    const r = repo();
    writeFileSync(join(r.primary, ".oa-bus.json"), CONFIG, { mode: 0o600 });
    writeFileSync(
      join(r.worktree, ".oa-bus.json"),
      JSON.stringify({ namespace: "elsewhere" }),
      { mode: 0o600 },
    );
    expect(resolveNamespace(r.worktree, deps(home, r.primary)).namespace).toBe(
      "project",
    );
  });

  it("leaves a regular repo as it was", () => {
    const home = scratch("ob-3239-h-");
    const r = repo();
    const d = { namespacesFile: join(home, "namespaces.json") };
    expect(resolveNamespace(r.primary, d)).toMatchObject({
      namespace: "project",
      source: "dir",
    });
    writeFileSync(join(r.primary, ".oa-bus.json"), CONFIG, { mode: 0o600 });
    expect(resolveNamespace(r.primary, d).namespace).toBe("project");
    expect(resolveNamespace(r.primary, deps(home, r.primary)).namespace).toBe(
      "team",
    );
  });
});

/** The second instance's hub: records the frames the daemon writes to it. */
async function secondHub() {
  const { wss, url } = await wsServer();
  const frames: { type: string; [k: string]: unknown }[] = [];
  let sock: WebSocket | undefined;
  wss.on("connection", (ws, req) => {
    if (req.url === PROBE) return;
    sock = ws;
    ws.on("message", (d) => {
      const text = String(d);
      if (text === PING) ws.send(PONG);
      else frames.push(JSON.parse(text));
    });
  });
  return {
    origin: url.replace(/\/hub$/, ""),
    of: (type: string) => frames.filter((f) => f.type === type),
    send: (f: object) =>
      (sock as WebSocket).send(JSON.stringify({ v: 1, ...f })),
  };
}

async function daemon(cwd: string, map: Record<string, string>) {
  const hubB = await secondHub();
  const home = scratch("ob-3239-home-");
  vi.stubEnv("OA_BUS_HOME", home);
  mkdirSync(join(home, "instances"), { mode: 0o700 });
  writeFileSync(
    join(home, "instances", "b.json"),
    JSON.stringify({
      name: "b",
      hub: hubB.origin,
      machine_id: "",
      label: "laptop",
      machine_token: `oa_machine_${"b".repeat(32)}`,
    }),
    { mode: 0o600 },
  );
  writeFolders({ map, no: {}, seen: {} }, home);
  const mail: string[] = [];
  const h = await daemonHarness({
    instancesHome: home,
    // The real namespace rules, not the harness's stub.
    resolveNamespace: undefined,
    attest: () => ({ ok: true, cwd }),
    transports: {
      "claude-code": async (_a, m) => {
        mail.push(m.body);
        return { ok: true };
      },
    },
  });
  await vi.waitFor(() => expect(h.daemon.hubs.get("b")?.open).toBe(true));
  return { h, hubB, home, mail };
}

describe("a session in a worktree (#3239)", () => {
  it.each(["worktree", "sub"] as const)(
    "started at the %s joins the checkout's instance and namespace, and sends and receives",
    async (where) => {
      const r = repo();
      writeFileSync(join(r.primary, ".oa-bus.json"), CONFIG, { mode: 0o600 });
      const { h, hubB, home, mail } = await daemon(r[where], {
        [r.primary]: "b",
      });
      writeApprovals([{ dir: r.primary, namespace: "team" }], home, "b");
      const c = await h.adapter("wt", { cwd: r[where] });
      expect(await c.request({ type: "self", row: true })).toMatchObject({
        type: "agent",
        agent: { live: true, namespace: "team" },
      });
      expect(h.daemon.agents.byRef("wt")?.instance).toBe("b");

      const sent = c.request({ type: "send", to: "peer", body: "hello" });
      await vi.waitFor(() => expect(hubB.of("send")).toHaveLength(1));
      hubB.send({
        id: hubB.of("send")[0]?.id,
        type: "receipt",
        msg_id: "mmmmmmmmmmmmmmm1",
        state: "pending",
      });
      expect(await sent).toMatchObject({ type: "receipt" });

      hubB.send(deliverFrame("mmmmmmmmmmmmmmm2", "wt"));
      await vi.waitFor(() => expect(mail).toHaveLength(1));
      expect(h.of("send")).toEqual([]);
    },
  );

  it.each(["worktree of an opted-out repo", "folder outside git"])(
    "in an unconnected %s reads the same in self and send",
    async (where) => {
      const r = repo();
      const cwd =
        where === "folder outside git" ? scratch("ob-3239-n-") : r.sub;
      const { h, hubB } = await daemon(cwd, {
        [where === "folder outside git" ? cwd : r.primary]: NO_INSTANCE,
      });
      const c = await h.adapter("un", { cwd });
      const self = await callTool("self", {}, c);
      expect(self).toMatchObject({ isError: true });
      expect(JSON.stringify(self)).toContain("oa-bus use <instance>");
      expect(
        await callTool("send_message", { to: "peer", text: "hello" }, c),
      ).toEqual(self);
      await h.barrier();
      expect(h.of("send")).toEqual([]);
      expect(hubB.of("send")).toEqual([]);
    },
  );
});
