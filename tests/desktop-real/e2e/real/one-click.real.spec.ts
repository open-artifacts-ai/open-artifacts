// Real renderer -> IPC -> signed-in Desktop -> Worker -> staged stdio
// launcher, with every file including Electron's profile in disposable homes.
import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmdirSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import {
  daemonSocketPath,
  memoryCredentialPath,
  PIPE_SECRET_FILE,
  readSafeMemoryCredential,
  writeSafeMemoryCredential,
} from "@oa/bus-adapter-claude-code";
import {
  CONNECTOR_REGISTRY,
  type ConnectorId,
  resolveConnectorConfigPath,
} from "@oa/desktop-core";
import { type CommentList, R } from "@oa/shared";
import { expect, type Page, test } from "@playwright/test";
import {
  PORT,
  portBusy,
} from "../../../../apps/dashboard/e2e/real/fixtures.ts";
import { parseServers } from "../../../../apps/desktop/src/main/connector-config.ts";
import { probeWorkspaceDaemon } from "../../../../apps/desktop/src/main/workspace-bus.ts";
import type { ChromeDesktopApi } from "../../../../apps/desktop/src/preload/chrome-bridge.ts";
import { type Desktop, launchDesktop, signIn, workspaceView } from "./app.ts";
import { installCodex, startCodex } from "./codex-host.ts";
import { startRealServer } from "./server.ts";
import { approveMemory, openBrowserLeg, SAME_SITE, uniq } from "./session.ts";
import { openComments } from "./surfaces.ts";
import { resolveTarget } from "./target.ts";

interface Row {
  id: ConnectorId;
  status: string;
  error?: string;
  workspaceHost?: string;
  localVerified: boolean;
  memoryFailed?: boolean;
  proof?: { artifactId?: string; delivered: boolean };
}
type Bridge = Window & { oaDesktop: ChromeDesktopApi };
type Launch = { command: string; args: string[]; env: Record<string, string> };
function savedLaunch(value: unknown): Launch {
  const entry = value as
    | Launch
    | { command: string[]; environment: Launch["env"] };
  return "environment" in entry
    ? {
        command: entry.command[0],
        args: entry.command.slice(1),
        env: entry.environment,
      }
    : entry;
}
const config = (home: string, id: ConnectorId) =>
  resolveConnectorConfigPath(id, process.platform, {
    homeDir: home,
    appData: join(home, "AppData", "Roaming"),
  }) as string;
const json = (path: string) => JSON.parse(readFileSync(path, "utf8"));
function signedInMemory(home: string, origin: string) {
  const root = join(home, ".oa-bus");
  const profiles = readdirSync(root).filter((name) =>
    /^desktop-memory-[a-f0-9]{64}$/.test(name),
  );
  expect(profiles).toHaveLength(1);
  const store = join(root, profiles[0]);
  const grant = readSafeMemoryCredential(store, origin);
  if (!grant?.refresh_token)
    throw new Error("Missing Memory grant after Desktop sign-in");
  return { store, grant, profile: profiles[0].slice("desktop-memory-".length) };
}
function controls(desktop: Desktop) {
  const page = desktop.chrome;
  const rows = async () =>
    (await page.evaluate(() =>
      (window as unknown as Bridge).oaDesktop.connectors.detect(),
    )) as Row[];
  return {
    rows,
    row: async (id: ConnectorId) => (await rows()).find((r) => r.id === id),
    connect: (id: ConnectorId) =>
      page.evaluate(
        (id) => (window as unknown as Bridge).oaDesktop.connectors.connect(id),
        id,
      ),
    disconnect: (id: ConnectorId) =>
      page.evaluate(
        (id) =>
          (window as unknown as Bridge).oaDesktop.connectors.disconnect?.(id),
        id,
      ),
  };
}

// A second, independent MCP client exercises the exact saved launch. No
// injected transport, server, machine token, or simulated proof response.
async function stdio(
  home: string,
  entry: Launch,
  origin: string | null,
  name: string,
) {
  const child = spawn(entry.command, entry.args, {
    stdio: "pipe",
    windowsHide: true,
    timeout: 60000,
    env: {
      HOME: home,
      USERPROFILE: home,
      APPDATA: join(home, "AppData", "Roaming"),
      PATH: process.env.PATH,
      SystemRoot: process.env.SystemRoot,
      ...entry.env,
    },
  });
  const reader = createInterface({ input: child.stdout })[
    Symbol.asyncIterator
  ]();
  let diagnostics = "";
  child.stderr.on("data", (chunk) => {
    diagnostics = (diagnostics + String(chunk)).slice(-1024);
  });
  const close = () => {
    child.stdin.end();
    child.kill();
  };
  let id = 0;
  const rpc = async (method: string, params: unknown) => {
    id++;
    child.stdin.write(
      `${JSON.stringify({ jsonrpc: "2.0", method, id, params })}\n`,
    );
    for (;;) {
      const line = await reader.next();
      if (line.done)
        throw new Error(
          "stdio closed: " +
            diagnostics.replace(/oa_machine_\S+/g, "[redacted]"),
        );
      const msg = JSON.parse(line.value);
      if (msg.method && msg.id === undefined) continue;
      expect(msg.id).toBe(id);
      expect(msg.error).toBeUndefined();
      return msg.result;
    }
  };
  try {
    const init = await rpc("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name, version: "1" },
    });
    const memory = entry.args.at(-3) === "mcp-memory";
    expect(init.serverInfo).toMatchObject(
      memory
        ? { name: "open-artifacts-memory", websiteUrl: origin }
        : origin
          ? { name: "open-artifacts", websiteUrl: origin }
          : { name: "oa_bus" },
    );
    child.stdin.write(
      JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) +
        "\n",
    );
    const { tools } = await rpc("tools/list", {});
    for (const tool of memory
      ? [
          "load_memory",
          "save_memory",
          "forget_memory",
          "memory_search",
          "memory_read",
        ]
      : origin
        ? ["publish_artifact", "list_comments"]
        : ["self", "list_agents", "send_message"])
      expect(tools).toContainEqual(expect.objectContaining({ name: tool }));
    return {
      close,
      tool: async (name: string, args: Record<string, unknown>) => {
        const result = await rpc("tools/call", { name, arguments: args });
        expect(result.isError, JSON.stringify(result.content)).not.toBe(true);
        return result.structuredContent;
      },
    };
  } catch (error) {
    close();
    throw error;
  }
}

async function openSetup(desktop: Desktop) {
  await expect(desktop.chrome.locator(".oa-tab-home").first()).toBeVisible();
  await desktop.app.evaluate(({ Menu }) =>
    Menu.getApplicationMenu()?.getMenuItemById("oa-quick-open")?.click(),
  );
  await desktop.chrome
    .getByRole("option", { name: "1-Click Connect Setup" })
    .first()
    .click();
  await expect(
    desktop.chrome.getByRole("heading", { name: "Connect your AI apps" }),
  ).toBeVisible();
}

test("fresh Codex setup links its publisher, project Memory, thread reply and automatic Ask receipt", async () => {
  const target = resolveTarget();
  test.skip(target.kind !== "local");
  const leg = await openBrowserLeg(target);
  const desktop = await launchDesktop(target, { connectors: true });
  try {
    // macOS can return /tmp for the same profile that PATH and the daemon
    // see under /private/tmp. Give the fixture the launcher's canonical home.
    const home = realpathSync(
      await desktop.app.evaluate(({ app }) => app.getPath("home")),
    );
    mkdirSync(join(home, ".codex"));
    const exe = installCodex(home);
    await signIn(desktop, target, leg);
    await openSetup(desktop);
    const opened = (await desktop.externalUrls()).length;
    const row = desktop.chrome.locator('[data-setup-row="codex"]');
    await row.getByRole("switch").click();
    await expect(row.getByText("Connected", { exact: true })).toBeVisible({
      timeout: 30_000,
    });
    expect(await controls(desktop).row("codex")).toMatchObject({
      status: "connected",
      localVerified: true,
      services: { main: { ok: true }, memory: { ok: true } },
    });
    expect(await desktop.externalUrls()).toHaveLength(opened);
    if (process.env.OA_DESKTOP_PROOF) await snapshots(desktop, "codex");
    const def = CONNECTOR_REGISTRY.find((app) => app.id === "codex");
    if (!def) throw Error("Missing Codex definition.");
    const root = join(home, ".oa-bus");
    expect(realpathSync.native(json(join(root, "codex.json")).bin)).toBe(
      realpathSync.native(exe),
    );
    const servers = parseServers(
      def,
      readFileSync(config(home, "codex"), "utf8"),
    );
    const host = startCodex(home, exe, servers);
    try {
      const session = await host.call("oa_bus", "self");
      expect(session).toMatchObject({
        name: "Birch",
        kind: "codex",
        live: true,
        namespace: host.project,
      });
      const main = "open-artifacts";
      const memory = "open-artifacts-memory";
      const { id } = await host.call(main, "publish_artifact", {
        title: `Codex proof ${uniq()}`,
        format: "html",
        content: "<!doctype html><h1>Review</h1>",
        comments: true,
      });
      const page = await (await leg.request.get(R.artifact(id))).json();
      expect(page).toMatchObject({
        visibility: "private",
        shareCount: 0,
        lastAgent: { name: session.name },
        pageAgent: {
          name: session.name,
          me: true,
          linked: true,
          product: "Codex",
        },
      });
      const note = {
        title: `Review ${uniq()}`,
        summary: "Review rule",
        body: `Look for ${uniq()} before signing off.`,
      };
      const saved = await host.call(memory, "save_memory", note);
      expect(saved.scope).toBe(host.project);
      const loaded = await host.call(memory, "load_memory");
      expect(loaded.project).toMatchObject({
        key: host.project,
        items: [{ ...note, id: saved.id }],
      });
      expect(loaded.global.index).toEqual([]);
      // Session metadata at the hub can otherwise hide a rejected local
      // link. Both stdio proxies must pass the daemon's own checks.
      expect(
        readFileSync(join(root, "logs", "events.log"), "utf8"),
      ).not.toContain("codex_refused");

      const body = `@${session.name} Review ${uniq()}`;
      const posted = await leg.request.post(R.comments(id), {
        headers: SAME_SITE,
        data: {
          anchor: { kind: "note" },
          body,
          mentions: [{ key: page.pageAgent.key }],
        },
      });
      expect(posted.ok(), await posted.text()).toBe(true);
      const thread = await posted.json();
      expect(await host.receive(body)).toContain(thread.id);
      const reply = `Reviewed ${uniq()}`;
      const answer = await host.call(main, "add_comment", {
        id,
        threadId: thread.id,
        body: reply,
      });
      expect(answer.threadId).toBe(thread.id);
      const read = await host.call(main, "list_comments", {
        id,
        threadId: thread.id,
      });
      expect(read.threads).toMatchObject([
        {
          id: thread.id,
          comments: [
            { body, typed: true },
            { body: reply, author: { kind: "agent", name: session.name } },
          ],
        },
      ]);

      const choice = `Blue ${uniq()}`;
      const card = await host.call(main, "add_comment", {
        id,
        body: "Which colour?",
        ask: {
          question: "Which colour?",
          to: [{ key: leg.userId }],
          options: [
            { id: "blue", label: choice },
            { id: "green", label: "Green" },
          ],
        },
      });
      const picked = await leg.request.post(
        R.commentAnswer(id, card.threadId, card.commentId),
        {
          headers: SAME_SITE,
          data: { optionId: "blue" },
        },
      );
      expect(picked.ok(), await picked.text()).toBe(true);
      // No MCP read after the pick. Delivery must happen without polling OA.
      const notice = await host.receive(card.commentId);
      expect(notice).toContain("USER_PICK answered");
      expect(notice).toContain(card.threadId);
      await expect
        .poll(
          async () => {
            const list = (await (
              await leg.request.get(R.comments(id))
            ).json()) as CommentList;
            return list.threads
              .find((t) => t.id === card.threadId)
              ?.comments.find((c) => c.id === card.commentId)?.ask;
          },
          { timeout: 30_000 },
        )
        .toMatchObject({
          answer: { optionId: "blue", typed: true },
          answerDelivery: { state: "delivered" },
        });
    } finally {
      await host.close();
    }
  } finally {
    await desktop.close();
    await leg.dispose();
  }
});

test("fresh HOME enrolls and publishes, then the publisher receives a typed comment", async () => {
  const target = resolveTarget();
  test.skip(target.kind !== "local");
  const leg = await openBrowserLeg(target);
  const desktop = await launchDesktop(target, { connectors: true });
  const { row } = controls(desktop);
  try {
    const home = await desktop.app.evaluate(({ app }) => app.getPath("home"));
    const root = join(home, ".oa-bus");
    expect(existsSync(join(root, "machine.json"))).toBe(false);
    mkdirSync(join(home, ".claude"));
    await signIn(desktop, target, leg);
    const { profile } = signedInMemory(home, target.origin);
    await openSetup(desktop);
    const toggle = desktop.chrome.getByRole("switch", {
      name: "Toggle Claude Code",
    });
    await expect(toggle).toHaveAttribute("aria-checked", "false");
    await toggle.click();
    await expect(toggle).toHaveAttribute("aria-checked", "true");
    await expect(desktop.chrome.getByText("1 of 1 connected")).toBeVisible();
    expect(await row("claude-code")).toMatchObject({
      status: "connected",
      localVerified: true,
    });
    expect(json(join(root, "machine.json")).hub).toBe(target.origin);
    const servers = json(join(home, ".claude.json")).mcpServers;
    expect(servers["open-artifacts-memory"].env.OA_DESKTOP_MEMORY).toBe(
      profile,
    );
    expect((await row("claude-code"))?.memoryFailed).not.toBe(true);
    expect(servers.oa_bus.args.slice(-2)).toEqual(["mcp", "claude"]);
    expect(JSON.stringify(servers)).not.toMatch(/oa_(machine|pat)_/);
    expect(
      readFileSync(join(home, ".claude", "settings.json"), "utf8"),
    ).toContain("waiting-hook");
    expect(
      readdirSync(join(home, ".claude", "skills")).some((f) =>
        existsSync(join(home, ".claude", "skills", f, "SKILL.md")),
      ),
    ).toBe(true);
    expect((await row("claude-code"))?.proof).toBeUndefined();
    if (process.env.OA_DESKTOP_PROOF) await snapshots(desktop, "verified");
    const before = await desktop.app.evaluate(({ clipboard }) =>
      clipboard.readText(),
    );
    try {
      await desktop.chrome
        .getByRole("button", { name: "Copy test prompt" })
        .click();
      await expect
        .poll(() =>
          desktop.app.evaluate(({ clipboard }) => clipboard.readText()),
        )
        .toContain(`${target.origin} in Claude Code`);
      await expect(
        desktop.chrome.getByText(/Waiting for the first artifact/),
      ).toBeVisible();
      if (process.env.OA_DESKTOP_PROOF) await snapshots(desktop, "waiting");
    } finally {
      await desktop.app.evaluate(
        ({ clipboard }, text) => clipboard.writeText(text),
        before,
      );
    }
    const client = await stdio(
      home,
      servers["open-artifacts"],
      target.origin,
      "Claude Code",
    );
    try {
      const published = await client.tool("publish_artifact", {
        title: `Hello ${uniq()}`,
        format: "html",
        content: "<!doctype html><h1>Hello</h1>",
        comments: true,
      });
      expect(published.version).toBe(1);
      expect(published.url).toContain(`${target.origin}/a/`);
      await expect
        .poll(async () => (await row("claude-code"))?.proof)
        .toEqual({ artifactId: published.id, delivered: false });
      await expect(
        desktop.chrome.getByRole("button", { name: "Open artifact" }),
      ).toBeVisible();
      if (process.env.OA_DESKTOP_PROOF) await snapshots(desktop, "published");
      await desktop.chrome
        .getByRole("button", { name: "Open artifact" })
        .click();
      const artifact = () =>
        desktop.app
          .context()
          .pages()
          .find((page) =>
            page.url().startsWith(`${target.origin}/a/${published.id}`),
          );
      await expect.poll(() => !!artifact()).toBe(true);
      const view = artifact();
      if (!view) throw Error("The new page was closed.");
      await expect(
        view
          .frameLocator("iframe.oa-vframe")
          .getByRole("heading", { name: "Hello" }),
      ).toBeVisible();
      await openComments(view);
      const body = `Seen ${uniq()}`;
      await view
        .getByRole("textbox", { name: "Comment on the whole page" })
        .fill(body);
      const posted = view.waitForResponse(
        (response) =>
          response.request().method() === "POST" &&
          new URL(response.url()).pathname ===
            `/api/v1/artifacts/${published.id}/comments`,
      );
      await view.getByRole("button", { name: "Comment", exact: true }).click();
      expect((await posted).ok()).toBe(true);
      await expect(view.getByText(body, { exact: true }).first()).toBeVisible();
      await openSetup(desktop);
      await expect(
        desktop.chrome.getByText(/Published from Claude Code/),
      ).toBeVisible();
      const other = await stdio(
        home,
        servers["open-artifacts"],
        target.origin,
        "Claude Code",
      );
      try {
        expect(
          JSON.stringify(
            await other.tool("list_comments", { id: published.id }),
          ),
        ).toContain(body);
        expect((await row("claude-code"))?.proof?.delivered).toBe(false);
      } finally {
        other.close();
      }
      const read = await client.tool("list_comments", { id: published.id });
      expect(read.threads[0].comments[0]).toMatchObject({
        typed: true,
        author: { me: true },
        body,
      });
      await expect
        .poll(async () => (await row("claude-code"))?.proof?.delivered)
        .toBe(true);
      await expect(
        desktop.chrome.getByText(/your comment reached Claude Code/),
      ).toBeVisible();
      if (process.env.OA_DESKTOP_PROOF) await snapshots(desktop, "delivered");
    } finally {
      client.close();
    }
  } finally {
    await desktop.close();
    await leg.dispose();
  }
});

const busStatus = (desktop: Desktop) =>
  desktop.chrome.evaluate(async () => {
    const state = (await (
      window as unknown as Bridge
    ).oaDesktop.app.status()) as {
      busStatus?: {
        pid?: number;
        state: string;
        hubConnected?: boolean;
        restarts: number;
      };
    };
    return state.busStatus;
  });

const put = (path: string, data: string) => {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(path, data, { mode: 0o600 });
};

// Only the version command is a fixture. Electron installs the staged assets
// and verifies the real launchers against the disposable workspace.
function openCodeVersion(home: string, version: string) {
  const dir = join(home, ".opencode", "bin");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (process.platform === "win32") {
    put(
      join(dir, "opencode.cmd"),
      `@echo off\r\nif not "%~1"=="--version" exit /b 1\r\necho ${version}\r\n`,
    );
  } else {
    writeFileSync(
      join(dir, "opencode"),
      `#!/bin/sh\n[ "$1" = "--version" ] || exit 1\necho ${version}\n`,
      { mode: 0o700 },
    );
  }
}

function startCli(home: string) {
  const root = join(home, ".oa-bus");
  const runtime = fileURLToPath(
    new URL("../../../../apps/desktop/resources/runtime/", import.meta.url),
  );
  return spawn(
    join(runtime, process.platform === "win32" ? "node.exe" : "node"),
    [join(runtime, "oa-bus.mjs"), "daemon"],
    {
      windowsHide: true,
      stdio: ["ignore", "ignore", "inherit"],
      env: {
        HOME: home,
        USERPROFILE: home,
        OA_BUS_HOME: root,
        PATH: "",
        SystemRoot: process.env.SystemRoot,
      },
    },
  );
}

async function connectedCli(root: string, pid: number | undefined) {
  if (!pid) throw new Error("The shared CLI daemon did not start.");
  await expect
    .poll(
      () =>
        probeWorkspaceDaemon(root).catch((error: unknown) => {
          if (error instanceof Error && error.name === "DaemonSilentError")
            return null;
          throw error;
        }),
      {
        timeout: 30000,
      },
    )
    .toMatchObject({ hub: "connected", pid });
}

async function closeCli(shared?: ChildProcess) {
  if (shared && shared.exitCode === null && shared.signalCode === null) {
    const exited = once(shared, "exit");
    shared.kill();
    await exited;
  }
}

for (const existing of [false, true]) {
  test(`a second live workspace coexists, verifies and disconnects with a ${existing ? "running CLI" : "new Desktop"} daemon`, async () => {
    const target = resolveTarget();
    if (target.kind !== "local") return test.skip();
    const port = PORT + 2;
    const other = {
      ...target,
      origin: `http://localhost:${port}`,
      contentOrigin: `http://content.localhost:${port}`,
    };
    const stop =
      process.env.OA_DESKTOP_REAL_REUSE_SERVER &&
      !process.env.CI &&
      (await portBusy(port))
        ? undefined
        : await startRealServer(port, { memory: existing });
    try {
      const legA = await openBrowserLeg(other);
      const a = await launchDesktop(other, { connectors: true });
      let primary: string;
      try {
        const path = join(
          await a.app.evaluate(({ app }) => app.getPath("home")),
          ".oa-bus",
          "machine.json",
        );
        await signIn(a, other, legA);
        await expect.poll(() => existsSync(path)).toBe(true);
        primary = readFileSync(path, "utf8");
        expect(JSON.parse(primary).hub).toBe(other.origin);
        if (stop && !existing) {
          // A workspace with Memory disabled needs no OAuth or extra helper.
          const home = await a.app.evaluate(({ app }) => app.getPath("home"));
          const file = config(home, "cursor");
          put(file, "{}");
          const opened = (await a.externalUrls()).length;
          const { connect, disconnect } = controls(a);
          expect(await connect("cursor")).toMatchObject({
            ok: true,
            status: "connected",
            memoryFailed: false,
          });
          expect(Object.keys(json(file).mcpServers)).toEqual([
            "open-artifacts",
          ]);
          expect(
            readdirSync(dirname(path)).some((f) =>
              f.startsWith("desktop-memory-"),
            ),
          ).toBe(false);
          expect(await a.externalUrls()).toHaveLength(opened);
          expect(await disconnect("cursor")).toMatchObject({ ok: true });
        }
      } finally {
        await a.close();
        await legA.dispose();
      }
      const leg = await openBrowserLeg(target);
      const b = await launchDesktop(target, { connectors: true });
      const { row, connect, disconnect } = controls(b);
      let shared: ChildProcess | undefined;
      try {
        const home = await b.app.evaluate(({ app }) => app.getPath("home"));
        const root = join(home, ".oa-bus");
        const main = join(root, "machine.json");
        put(main, primary);
        if (existing) {
          shared = startCli(home);
          await connectedCli(root, shared.pid);
        }
        const clients = ["claude-code", "cursor", "vscode"] as const;
        const section = (id: string) =>
          id === "vscode" ? "servers" : "mcpServers";
        const original = (id: string) =>
          `${JSON.stringify(
            {
              [section(id)]: {
                "open-artifacts": { type: "http", url: `${other.origin}/mcp` },
                "open-artifacts-memory": {
                  command: "oa-bus",
                  args: ["mcp-memory", "--instance", other.origin],
                },
                docs: { command: "local", args: ["--keep"] },
              },
            },
            null,
            2,
          )}\n`;
        for (const id of clients) put(config(home, id), original(id));
        await signIn(b, target, leg);
        await openSetup(b);
        const slug = new URL(target.origin).hostname.split(".")[0];
        const saved = join(root, "instances", `${slug}.json`);
        const name = `open-artifacts-${slug}`;
        const memoryName = `open-artifacts-memory-${slug}`;
        const attempts = await Promise.all(clients.map(connect));
        for (const [index, result] of attempts.entries()) {
          // Retain the failed app and its diagnostic in CI without printing
          // the config, launch environment or any machine credentials.
          const error = (result as { error?: string })?.error;
          expect(error, clients[index]).toBeUndefined();
          expect(result, clients[index]).toMatchObject({
            ok: true,
            status: "connected",
            memoryFailed: false,
          });
        }
        expect(readFileSync(main, "utf8") === primary).toBe(true);
        expect(json(saved).hub).toBe(target.origin);
        if (process.platform !== "win32") {
          expect(statSync(saved).mode & 0o777).toBe(0o600);
          expect(statSync(dirname(saved)).mode & 0o777).toBe(0o700);
        }
        await expect
          .poll(() => busStatus(b))
          .toMatchObject({ state: "running", restarts: 0, hubConnected: true });
        await expect(b.chrome.getByText("3 of 3 connected")).toBeVisible();
        await expect(
          b.chrome.getByText(/Also connected to localhost/),
        ).toHaveCount(3);
        if (shared) expect((await busStatus(b))?.pid).toBe(shared.pid);
        if (process.env.OA_DESKTOP_PROOF) await snapshots(b, "multi");
        for (const id of clients) {
          const path = config(home, id);
          const servers = json(path)[section(id)];
          expect(await row(id)).toMatchObject({
            status: "connected",
            workspaceHost: new URL(other.origin).host,
          });
          expect(servers["open-artifacts"]).toEqual({
            type: "http",
            url: `${other.origin}/mcp`,
          });
          expect(servers[name].args.slice(-2)).toEqual([
            "--instance",
            target.origin,
          ]);
          (await stdio(home, servers[name], target.origin, id)).close();
          expect(servers[memoryName].env.OA_DESKTOP_MEMORY_INSTANCE).toBe(slug);
          (await stdio(home, servers[memoryName], target.origin, id)).close();
          expect(await disconnect(id)).toMatchObject({
            ok: true,
            status: "disconnected",
          });
          const remaining = json(path)[section(id)];
          expect(remaining).not.toHaveProperty(name);
          expect(remaining).not.toHaveProperty(memoryName);
          expect(remaining).toMatchObject(
            JSON.parse(original(id))[section(id)],
          );
          expect(await connect(id)).toMatchObject({
            ok: true,
            status: "connected",
          });
          expect(await disconnect(id)).toMatchObject({
            ok: true,
            status: "disconnected",
          });
          expect(readFileSync(`${path}.oa-backup.orig`, "utf8")).toBe(
            original(id),
          );
          expect(
            readdirSync(dirname(path)).filter((n) => n.includes(".oa-backup")),
          ).toHaveLength(1);
        }
        expect(readFileSync(main, "utf8") === primary).toBe(true);
      } finally {
        await closeCli(shared);
        await b.close();
        await leg.dispose();
      }
    } finally {
      await stop?.();
    }
  });
}

test("Claude Desktop and Cursor both verify while the helper socket is unavailable", async () => {
  const target = resolveTarget();
  test.skip(target.kind !== "local");
  const leg = await openBrowserLeg(target);
  const desktop = await launchDesktop(target, { connectors: true });
  const { chrome } = desktop;
  const { row } = controls(desktop);
  try {
    const home = await desktop.app.evaluate(({ app }) => app.getPath("home"));
    const root = join(home, ".oa-bus");
    // Startup diagnostics create the private bus home before sign-in.
    expect(readFileSync(join(root, "logs", "desktop.log"), "utf8")).toContain(
      "startup version=",
    );
    const windows = process.platform === "win32";
    const obstruction = windows
      ? join(root, PIPE_SECRET_FILE)
      : daemonSocketPath(root);
    // macOS may spell the same home as /tmp or /private/tmp. Require the
    // socket's real parent to be the disposable bus directory before writing.
    expect(realpathSync.native(dirname(obstruction))).toBe(
      realpathSync.native(root),
    );
    // Both are real IPC refusals. Windows requires a regular pipe secret
    // file and Unix requires a socket. Neither may replace an unsafe path.
    if (windows) mkdirSync(obstruction);
    else writeFileSync(obstruction, "reserved", { mode: 0o600, flag: "wx" });
    for (const id of ["claude-desktop", "cursor"] as const)
      put(config(home, id), "{}");
    await signIn(desktop, target, leg);
    await openSetup(desktop);
    await expect
      .poll(() => busStatus(desktop))
      .toMatchObject({ state: "error", hubConnected: false });
    await chrome.getByRole("switch", { name: "Toggle Claude Desktop" }).click();
    await chrome.getByRole("switch", { name: "Toggle Cursor" }).click();
    for (const id of ["claude-desktop", "cursor"] as const) {
      await expect
        .poll(async () => {
          const state = await row(id);
          return {
            id,
            error: state?.error,
            localVerified: state?.localVerified,
            memoryFailed: state?.memoryFailed,
          };
        })
        .toEqual({
          id,
          error: undefined,
          localVerified: true,
          memoryFailed: false,
        });
      const saved = json(config(home, id)).mcpServers;
      for (const name of ["open-artifacts", "open-artifacts-memory"]) {
        (
          await stdio(
            home,
            saved[name],
            target.origin,
            id === "cursor" ? "Cursor" : "Claude Desktop",
          )
        ).close();
      }
    }
    await expect(chrome.getByText("2 of 2 connected")).toBeVisible();
    await expect(
      chrome.getByRole("button", { name: "Helper offline" }),
    ).toBeVisible();
    expect(await busStatus(desktop)).toMatchObject({
      state: "error",
      hubConnected: false,
    });
    if (process.env.OA_DESKTOP_PROOF) await snapshots(desktop, "offline");
    if (windows) {
      expect(statSync(obstruction).isDirectory()).toBe(true);
      rmdirSync(obstruction);
    } else {
      expect(readFileSync(obstruction, "utf8")).toBe("reserved");
      unlinkSync(obstruction);
    }
    await chrome.getByRole("button", { name: "Helper offline" }).click();
    await chrome
      .getByRole("dialog", { name: "Desktop helper" })
      .getByRole("button", { name: "Retry" })
      .click();
    await expect
      .poll(() => busStatus(desktop))
      .toMatchObject({ state: "running", hubConnected: true });
    await expect(chrome.getByText("2 of 2 connected")).toBeVisible();
  } finally {
    await desktop.close();
    await leg.dispose();
  }
});

test("a revoked Memory grant recovers on Retry with a single new consent for all apps", async () => {
  const target = resolveTarget();
  test.skip(target.kind !== "local");
  const leg = await openBrowserLeg(target);
  const desktop = await launchDesktop(target, { connectors: true });
  try {
    const home = await desktop.app.evaluate(({ app }) => app.getPath("home"));
    for (const id of ["cursor", "vscode"] as const) put(config(home, id), "{}");
    await signIn(desktop, target, leg);
    const { grant, store } = signedInMemory(home, target.origin);
    const revoked = await leg.request.post("/oauth/token", {
      form: {
        client_id: grant.client_id ?? "",
        token: grant.refresh_token ?? "",
        token_type_hint: "refresh_token",
      },
    });
    expect(revoked.ok()).toBe(true);
    await openSetup(desktop);
    const page = desktop.chrome;
    const cursorSwitch = page.getByRole("switch", { name: "Toggle Cursor" });
    await cursorSwitch.click();
    const row = page.locator('[data-setup-row="cursor"]');
    await expect(row.getByRole("alert")).toHaveText(
      "App connected. Memory didn’t connect.",
    );
    await expect(cursorSwitch).toHaveAttribute("aria-checked", "true");
    await expect(row.getByText("Connected", { exact: true })).toBeVisible();
    expect(existsSync(memoryCredentialPath(store, target.origin))).toBe(false);
    const prompts = async () =>
      (await desktop.externalUrls()).filter((u) =>
        u.startsWith(`${target.origin}/oauth/authorize?`),
      );
    expect(await prompts()).toHaveLength(0);
    const retry = row.getByRole("button", { name: "Retry", exact: true });
    await retry.click();
    await expect.poll(async () => (await prompts()).length).toBe(1);
    await approveMemory(leg, target, (await prompts())[0]);
    await expect(
      page
        .locator('[data-setup-row="cursor"]')
        .getByText("Connected", { exact: true }),
    ).toBeVisible();
    await expect(retry).toHaveCount(0);
    await expect(row.getByRole("alert")).toHaveCount(0);
    expect(
      signedInMemory(home, target.origin).grant.access_token !==
        grant.access_token,
    ).toBe(true);
    await page.getByRole("switch", { name: "Toggle VS Code" }).click();
    await expect(page.getByText("2 of 2 connected")).toBeVisible();
    await expect(page.getByRole("button", { name: "Retry" })).toHaveCount(0);
    expect(await prompts()).toHaveLength(1);
  } finally {
    await desktop.close();
    await leg.dispose();
  }
});

test("OpenCode 1.19.6 installs the in-process plugin and an unsupported version clears Connected", async () => {
  const target = resolveTarget();
  test.skip(target.kind !== "local");
  const leg = await openBrowserLeg(target);
  const desktop = await launchDesktop(target, { connectors: true });
  try {
    const home = await desktop.app.evaluate(({ app }) => app.getPath("home"));
    openCodeVersion(home, "1.19.6");
    await signIn(desktop, target, leg);
    await openSetup(desktop);
    const row = desktop.chrome.locator('[data-setup-row="opencode"]');
    const connected = row.getByText("Connected", { exact: true });
    await row.getByRole("switch", { name: "Toggle OpenCode" }).click();
    await expect(connected).toBeVisible();
    const file = config(home, "opencode");
    const plugin = join(dirname(file), "plugins", "oa-bus.js");
    const staged = new URL(
      "../../../../apps/desktop/resources/assets/opencode-v1/oa-bus.js",
      import.meta.url,
    );
    expect(readFileSync(plugin).equals(readFileSync(staged))).toBe(true);
    expect(existsSync(join(dirname(file), "cli.json"))).toBe(false);
    const original = readFileSync(file, "utf8");
    expect(Object.keys(JSON.parse(original).mcp).sort()).toEqual([
      "open-artifacts",
      "open-artifacts-memory",
    ]);
    if (process.env.OA_DESKTOP_PROOF) await snapshots(desktop, "opencode-v1");
    openCodeVersion(home, "0.9.9");
    await desktop.chrome.getByRole("button", { name: "Re-check" }).click();
    await expect(
      row.getByText(/OpenCode 0\.9\.9 cannot receive live comments/),
    ).toBeVisible();
    await expect(connected).toHaveCount(0);
    expect(readFileSync(file, "utf8")).toBe(original);
    if (process.env.OA_DESKTOP_PROOF)
      await snapshots(desktop, "opencode-unsupported");
  } finally {
    await desktop.close();
    await leg.dispose();
  }
});

test("broken JSON and inline TOML stay isolated while the other six apps verify", async () => {
  const target = resolveTarget();
  test.skip(target.kind !== "local");
  const leg = await openBrowserLeg(target);
  const desktop = await launchDesktop(target, { connectors: true });
  const { row, connect } = controls(desktop);
  try {
    const home = await desktop.app.evaluate(({ app }) => app.getPath("home"));
    openCodeVersion(home, "2.2.5");
    put(config(home, "claude-code"), "{}");
    put(config(home, "vscode"), "{}");
    put(config(home, "cursor"), '{"bad": ');
    put(config(home, "codex"), "mcp_servers = { bad = }");
    await signIn(desktop, target, leg);
    await openSetup(desktop);
    for (const id of ["cursor", "codex"] as const) {
      expect((await row(id))?.status).toBe("config_error");
      expect(await connect(id)).toMatchObject({ ok: false });
    }
    await expect(
      desktop.chrome.getByRole("button", {
        name: "Back up & fix",
        exact: true,
      }),
    ).toHaveCount(2);
    await expect(
      desktop.chrome.getByRole("switch", { name: "Toggle VS Code" }),
    ).toBeEnabled();
    if (process.env.OA_DESKTOP_PROOF) await snapshots(desktop, "error");
    for (const id of [
      "claude-desktop",
      "vscode",
      "claude-code",
      "antigravity",
      "opencode",
      "windsurf",
    ] as const) {
      const result = await connect(id);
      expect(result, id).toMatchObject({ ok: true });
      expect(await row(id)).toMatchObject({ localVerified: true });
    }
    expect(readFileSync(config(home, "cursor"), "utf8")).toBe('{"bad": ');
    expect(readFileSync(config(home, "codex"), "utf8")).toBe(
      "mcp_servers = { bad = }",
    );
  } finally {
    await desktop.close();
    await leg.dispose();
  }
});

// Headless Electron exposes each WebContentsView independently. Capture the
// three real surfaces at their measured device-independent coordinates.
async function captureSettings(
  desktop: Desktop,
  path: string,
  theme: "light" | "dark",
) {
  const capture = () =>
    desktop.app.evaluate(async ({ BrowserWindow, WebContentsView }, dark) => {
      const win = BrowserWindow.getAllWindows()[0];
      if (!win) throw Error("No window");
      const surfaces = [{ webContents: win.webContents, x: 0, y: 0 }];
      for (const child of win.contentView.children) {
        if (!(child instanceof WebContentsView) || !child.getVisible())
          continue;
        const { x, y } = child.getBounds();
        surfaces.push({ webContents: child.webContents, x, y });
      }
      const frames = await Promise.all(
        surfaces.map(async ({ webContents, x, y }) => {
          const image = await webContents.capturePage(undefined, {
            stayHidden: true,
            stayAwake: true,
          });
          if (image.isEmpty())
            throw Error(`No frame in ${webContents.getURL()}`);
          // A hidden native view can still own the previous composited
          // frame after its DOM theme changed. Check the actual paint.
          const sample = image
            .resize({ width: 1, height: 1, quality: "best" })
            .toBitmap();
          const paintedDark = sample[0] + sample[1] + sample[2] < 3 * 128;
          return {
            x,
            y,
            paintedDark,
            panel: webContents.getURL() === "about:blank",
            png: image.toPNG({ scaleFactor: 1 }).toString("base64"),
          };
        }),
      );
      return frames.every((f) => f.paintedDark === dark) ? frames : [];
    }, theme === "dark");
  let frames: Awaited<ReturnType<typeof capture>> = [];
  // A transition's finished promise runs before the compositor necessarily
  // presents its last frame. Require the actual Settings view to settle.
  let previous: string | undefined;
  await expect
    .poll(async () => {
      frames = await capture();
      const panel = frames.find((frame) => frame.panel)?.png;
      const stable = !!panel && panel === previous;
      previous = panel;
      return frames.length === 3 && stable;
    })
    .toBe(true);
  const bytes = await desktop.chrome.evaluate(async (images) => {
    const canvas = new OffscreenCanvas(innerWidth, innerHeight);
    const ctx = canvas.getContext("2d");
    if (!ctx) throw Error("No 2D context");
    for (const { x, y, png } of images) {
      const buf = Uint8Array.from(atob(png), (c) => c.charCodeAt(0));
      const image = await createImageBitmap(
        new Blob([buf], { type: "image/png" }),
      );
      ctx.drawImage(image, x, y);
      image.close();
    }
    return Array.from(
      new Uint8Array(await (await canvas.convertToBlob()).arrayBuffer()),
    );
  }, frames);
  writeFileSync(path, Buffer.from(bytes));
}

const variants = [
  { width: 1280, height: 900, theme: "light" },
  { width: 1280, height: 900, theme: "dark" },
  { width: 390, height: 844, theme: "dark" },
  { width: 390, height: 844, theme: "light" },
] as const;

async function snapshots(
  desktop: Desktop,
  label: string,
  settings?: { view: Page; panel: Page },
) {
  const page = settings?.panel ?? desktop.chrome;
  const dir = process.env.OA_DESKTOP_PROOF ?? test.info().outputDir;
  mkdirSync(dir, { recursive: true });
  for (const variant of variants) {
    await desktop.app.evaluate(({ BrowserWindow, nativeTheme }, v) => {
      nativeTheme.themeSource = v.theme;
      BrowserWindow.getAllWindows()[0]?.setContentSize(v.width, v.height);
    }, variant);
    const { width, height, theme } = variant;
    await expect
      .poll(() => desktop.chrome.evaluate(() => [innerWidth, innerHeight]))
      .toEqual([width, height]);
    if (settings) {
      await expect
        .poll(() => settings.view.evaluate(() => innerWidth))
        .toBe(width);
      await expect
        .poll(() => page.evaluate(() => innerWidth))
        .toBeLessThanOrEqual(width);
    }
    const card = page.locator(".oa-setup");
    await expect(card).toBeVisible();
    await expect(
      page.locator(`[data-theme="${theme}"] .oa-setup`),
    ).toBeVisible();
    await page.evaluate(async () => {
      await document.fonts.ready;
    });
    await expect
      .poll(() =>
        card.evaluate((el) => {
          const rect = el.getBoundingClientRect();
          return (
            rect.width > 0 &&
            rect.left >= 0 &&
            rect.right <= innerWidth + 1 &&
            [
              el,
              ...el.querySelectorAll(
                ".oa-row-wrap,.oa-try-card,.oa-folder-bar,.oa-foot",
              ),
            ].every((e) => e.scrollWidth <= e.clientWidth + 1)
          );
        }),
      )
      .toBe(true);
    if (settings) {
      if (label.endsWith("-memory"))
        await page.locator(".oa-row-bar.bad").scrollIntoViewIfNeeded();
      else if (label === "settings-connected" && width === 390)
        await page.locator(".oa-try-card").scrollIntoViewIfNeeded();
      else await page.locator(".sections").scrollIntoViewIfNeeded();
      // Wait for finite animations in each view, including transitions
      // created by the opener in the Settings portal's other JS realm.
      await Promise.all(
        [desktop.chrome, settings.view, page].map((surface) =>
          surface.evaluate(async () => {
            await document.fonts.ready;
            await Promise.allSettled(
              document
                .getAnimations()
                .filter((a) =>
                  Number.isFinite(a.effect?.getComputedTiming().endTime),
                )
                .map((a) => a.finished),
            );
          }),
        ),
      );
    }
    if (!settings && label.endsWith("-memory"))
      await page.locator(".oa-row-bar.bad").scrollIntoViewIfNeeded();
    const path = join(dir, `${label}-${width}-${theme}.png`);
    if (settings) await captureSettings(desktop, path, theme);
    else await page.screenshot({ path, animations: "disabled", scale: "css" });
  }
}

// The disposable profile keeps its real machine and a working /mcp. Only
// the Memory grant is invalidated, so the real upstream must reject it.
async function exerciseMemoryRetry(
  desktop: Desktop,
  home: string,
  origin: string,
  settings?: { view: Page; panel: Page },
) {
  const page = settings?.panel ?? desktop.chrome;
  const { store, grant } = signedInMemory(home, origin);
  const owner = grant.access_token.split(":")[0];
  writeSafeMemoryCredential(store, {
    ...grant,
    access_token: `${owner}:unknown:invalid`,
    refresh_token: `${owner}:unknown:invalid-refresh`,
  });
  const opened = (await desktop.externalUrls()).length;
  const row = page.locator('[data-setup-row="cursor"]');
  const toggle = row.getByRole("switch");
  await expect(toggle).toHaveCount(1);
  await toggle.click();
  const error = row.getByText("App connected. Memory didn’t connect.", {
    exact: true,
  });
  const retry = row.getByRole("button", { name: "Retry", exact: true });
  await expect(error).toBeVisible();
  await expect(retry).toBeVisible();
  await expect(toggle).toHaveAttribute("aria-checked", "true");
  await expect(page.getByText("1 of 6 connected")).toBeVisible();
  await expect(row.getByText("Connected", { exact: true })).toBeVisible();
  await expect(page.getByRole("switch")).toHaveCount(6);
  expect(await controls(desktop).row("cursor")).toMatchObject({
    status: "connected",
    localVerified: true,
    memoryFailed: true,
    services: {
      main: { ok: true },
      memory: { ok: false, stage: "initialize", error: expect.any(String) },
    },
  });
  const file = config(home, "cursor");
  const before = json(file).mcpServers;
  expect(before["open-artifacts-memory"]).toBeDefined();
  await snapshots(
    desktop,
    settings ? "settings-memory" : "onboarding-memory",
    settings,
  );
  writeSafeMemoryCredential(store, grant);
  await retry.click();
  await expect(retry).toHaveCount(0);
  await expect(row.getByText("Connected", { exact: true })).toBeVisible();
  await expect(error).toHaveCount(0);
  expect((await controls(desktop).row("cursor"))?.memoryFailed).not.toBe(true);
  expect(json(file).mcpServers).toEqual(before);
  expect(await desktop.externalUrls()).toHaveLength(opened);
  await toggle.click();
  await expect(page.getByText("6 AI apps detected")).toBeVisible();
  expect(json(file).mcpServers ?? {}).toEqual({});
}

test("Variation A in onboarding and unified Settings at 1280 and 390, light and dark", async () => {
  const target = resolveTarget();
  test.skip(target.kind !== "local");
  const leg = await openBrowserLeg(target);
  const desktop = await launchDesktop(target, { connectors: true });
  const { chrome } = desktop;
  try {
    const home = await desktop.app.evaluate(({ app }) => app.getPath("home"));
    for (const id of [
      "claude-desktop",
      "claude-code",
      "vscode",
      "cursor",
      "codex",
      "antigravity",
    ] as const)
      put(
        config(home, id),
        id === "codex" ? "# Existing Codex preferences\n" : "{}\n",
      );
    await signIn(desktop, target, leg);
    await openSetup(desktop);
    await expect(chrome.getByRole("switch")).toHaveCount(6);
    const appOrder = [
      "codex",
      "antigravity",
      "claude-code",
      "claude-desktop",
      "cursor",
      "vscode",
    ];
    const order = (page: Page) =>
      page
        .locator("[data-setup-row]")
        .evaluateAll((rows) =>
          rows.map((row) => row.getAttribute("data-setup-row")),
        );
    expect(await order(chrome)).toEqual(appOrder);
    await expect(
      chrome
        .getByRole("group", { name: "Publish and receive comments" })
        .getByRole("switch"),
    ).toHaveCount(3);
    await expect(
      chrome.getByRole("group", { name: "Publish only" }).getByRole("switch"),
    ).toHaveCount(3);
    await expect(
      chrome.getByText(/These apps use your Desktop sign-in/),
    ).toBeVisible();
    await expect(chrome.getByText("6 AI apps detected")).toBeVisible();
    await expect(
      chrome.getByRole("button", { name: "Helper ready" }),
    ).toBeVisible();
    await expect(
      chrome.getByRole("button", { name: "Choose folder…" }),
    ).toBeVisible();
    await snapshots(desktop, "onboarding");
    await exerciseMemoryRetry(desktop, home, target.origin);
    await chrome.getByRole("button", { name: "Open Workspace →" }).click();
    const view = await workspaceView(desktop, target);
    await desktop.app.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()[0]?.setContentSize(1280, 900),
    );
    await expect(
      view.getByRole("navigation", { name: "Primary" }),
    ).toBeVisible();
    await desktop.app.evaluate(({ Menu }) =>
      Menu.getApplicationMenu()?.getMenuItemById("oa-settings")?.click(),
    );
    await expect(view).toHaveURL(/\/settings\/profile/);
    await expect(
      view.getByRole("link", { name: "Account", exact: true }),
    ).toHaveAttribute("aria-current", "page");
    await view.getByRole("button", { name: "Desktop", exact: true }).click();
    await expect(
      view.getByRole("button", { name: "Desktop", exact: true }),
    ).toHaveAttribute("aria-current", "page");
    let panel: Page | undefined;
    await expect
      .poll(() => {
        panel = desktop.app
          .context()
          .pages()
          .find((p) => p.url() === "about:blank");
        return !!panel;
      })
      .toBe(true);
    if (!panel) throw Error("Missing Desktop Settings view");
    await expect(panel.getByRole("switch")).toHaveCount(6);
    await expect(
      panel.getByRole("heading", { name: "Connect your AI apps" }),
    ).toBeVisible();
    await snapshots(desktop, "settings", { view, panel });
    await exerciseMemoryRetry(desktop, home, target.origin, { view, panel });
    await panel.getByRole("switch", { name: "Toggle Claude Code" }).click();
    await expect(panel.getByText("1 of 6 connected")).toBeVisible();
    expect(await order(panel)).toEqual(appOrder);
    await expect(
      panel.getByText("Prove publish & comment delivery in Claude Code"),
    ).toBeVisible();
    if (process.env.OA_DESKTOP_PROOF)
      await snapshots(desktop, "settings-connected", { view, panel });
    await panel.getByRole("switch", { name: "Toggle Claude Code" }).click();
    await expect(panel.getByText("6 AI apps detected")).toBeVisible();
    await expect(panel.locator(".oa-try-card")).toHaveCount(0);
  } finally {
    await desktop.close();
    await leg.dispose();
  }
});

test("a real CLI-enrolled daemon stays running through all eight setups and sign-out", async () => {
  const target = resolveTarget();
  test.skip(target.kind !== "local");
  const leg = await openBrowserLeg(target);
  const desktop = await launchDesktop(target, { connectors: true });
  let shared: ChildProcess | undefined;
  try {
    const home = await desktop.app.evaluate(({ app }) => app.getPath("home"));
    const root = join(home, ".oa-bus");
    const path = join(root, "machine.json");
    // Use the bus's browser-approved device flow, not a Desktop enrollment,
    // so the credential is owned by an existing installation.
    const request = leg.request;
    const device = await request.post("/bus/device", {
      data: { machine_label: "Local CLI" },
    });
    expect(device.status()).toBe(201);
    const { user_code, device_code } = await device.json();
    const csrf = (html: string) =>
      /name="csrf" value="([^"]+)"/.exec(html)?.[1] ?? "";
    const entry = await request.get("/bus/approve");
    const confirm = await request.post("/bus/approve", {
      form: { csrf: csrf(await entry.text()), step: "code", code: user_code },
    });
    const decided = await request.post("/bus/approve", {
      form: {
        csrf: csrf(await confirm.text()),
        step: "decide",
        code: user_code,
        decision: "approve",
      },
    });
    expect(decided.status()).toBe(200);
    const response = await request.post("/bus/device/token", {
      data: { device_code },
    });
    const credential = await response.json();
    expect(credential.status).toBe("approved");
    const original = JSON.stringify({
      hub: target.origin,
      label: "Local CLI",
      machine_token: credential.machine_token,
    });
    put(path, original);
    shared = startCli(home);
    await connectedCli(root, shared.pid);
    openCodeVersion(home, "2.2.5");
    const apps = CONNECTOR_REGISTRY.filter((app) => app.supportsOneClick);
    expect(apps).toHaveLength(8);
    const old = {
      command: join(
        root,
        "bin",
        process.platform === "win32" ? "node.exe" : "node",
      ),
      args: [
        join(root, "bin", "dist", "index.js"),
        "mcp-artifacts",
        "--instance",
        target.origin,
      ],
    };
    const documents = new Map<string, string>();
    const preferences = new Map([
      [join(home, ".claude", "settings.json"), '{"theme":"dark"}\n'],
      [join(home, ".codex", "hooks.json"), '{"hooks":{"SessionStart":[]}}\n'],
      [
        join(home, ".gemini", "antigravity-cli", "settings.json"),
        '// My rules\n{"permissions":{"allow":[]}}\n',
      ],
      [join(home, ".config", "opencode", "cli.json"), '{"plugins":[]}\n'],
    ]);
    for (const [path, original] of preferences) put(path, original);
    for (const { id, configFormat } of apps) {
      const file = config(home, id);
      const servers = { docs: { command: "local" }, "open-artifacts": old };
      const raw =
        configFormat === "toml"
          ? '# Keep this comment\nmcp_servers = { docs = { command = "local" }, "open-artifacts" = { url = "' +
            target.origin +
            '/mcp" } } # Inline\n'
          : JSON.stringify(
              configFormat === "json-opencode"
                ? { mcp: { servers: { docs: servers.docs } } }
                : { [id === "vscode" ? "servers" : "mcpServers"]: servers },
            );
      put(file, raw);
      documents.set(file, raw);
    }
    await signIn(desktop, target, leg);
    const { store, profile, grant } = signedInMemory(home, target.origin);
    const opened = (await desktop.externalUrls()).length;
    await expect
      .poll(() => busStatus(desktop))
      .toMatchObject({ state: "running", pid: shared.pid, hubConnected: true });
    await openSetup(desktop);
    for (const def of apps) {
      const { id, displayName } = def;
      const file = config(home, id);
      expect(readFileSync(file, "utf8")).toBe(documents.get(file));
      const row = desktop.chrome.locator(`[data-setup-row="${id}"]`);
      await row.getByRole("switch", { name: `Toggle ${displayName}` }).click();
      // This machine may already have Claude running. Do not interact
      // with it. Its MCP client receipt can finish the reopen step below.
      if (id === "claude-desktop") {
        await expect(
          row
            .getByText("Connected", { exact: true })
            .or(row.getByRole("button", { name: "Reopen Claude" })),
        ).toBeVisible();
      } else {
        await expect(row.getByText("Connected", { exact: true })).toBeVisible();
      }
      const raw = readFileSync(file, "utf8");
      const servers = parseServers(def, raw);
      expect(servers.docs).toMatchObject({ command: "local" });
      expect(JSON.stringify(servers)).not.toContain(credential.machine_token);
      const launch = savedLaunch(servers["open-artifacts"]);
      expect(launch.command).toBe(
        join(
          root,
          "runtime",
          "desktop",
          process.platform === "win32" ? "node.exe" : "node",
        ),
      );
      expect(launch.env.OA_DESKTOP_SETUP).toMatch(/^[a-f0-9-]{36}$/);
      expect((await controls(desktop).row(id))?.memoryFailed).not.toBe(true);
      const memory = savedLaunch(servers["open-artifacts-memory"]);
      expect(memory.env.OA_DESKTOP_MEMORY).toBe(profile);
      expect(memory.command).toBe(launch.command);
      expect(memory.args.slice(-3)).toEqual([
        "mcp-memory",
        "--instance",
        target.origin,
      ]);
      expect(
        raw.includes(grant.access_token) ||
          raw.includes(grant.refresh_token ?? ""),
      ).toBe(false);
      const client = await stdio(home, memory, target.origin, displayName);
      try {
        if (id === "cursor") await client.tool("load_memory", {});
      } finally {
        client.close();
      }
      (await stdio(home, launch, target.origin, displayName)).close();
      await expect(row.getByText("Connected", { exact: true })).toBeVisible();
      expect(readFileSync(`${file}.oa-backup.orig`, "utf8")).toBe(
        documents.get(file),
      );
      expect(Boolean(servers.oa_bus)).toBe(
        ["claude-code", "codex", "opencode", "antigravity"].includes(id),
      );
      if (servers.oa_bus) {
        const adapter = savedLaunch(servers.oa_bus);
        expect(adapter.command).toBe(launch.command);
        (await stdio(home, adapter, null, displayName)).close();
      }
      if (id === "codex") expect(raw).toContain("# Inline");
    }
    await expect(desktop.chrome.getByText("8 of 8 connected")).toBeVisible();
    // Re-check all saved launches in one pass, as on restart. None of the
    // background probes may open a browser or silently drop Memory.
    await desktop.chrome.getByRole("button", { name: "Re-check" }).click();
    const { rows } = controls(desktop);
    await expect
      .poll(async () =>
        (await rows())
          .filter((row) => apps.some((app) => app.id === row.id))
          .map(({ id, error, localVerified, memoryFailed }) => ({
            id,
            error,
            localVerified,
            memoryFailed,
          })),
      )
      .toEqual(
        apps.map(({ id }) => ({
          id,
          error: undefined,
          localVerified: true,
          memoryFailed: false,
        })),
      );
    expect(await desktop.externalUrls()).toHaveLength(opened);
    if (process.env.OA_DESKTOP_PROOF) await snapshots(desktop, "all");
    for (const [path, original] of preferences) {
      expect(readFileSync(path, "utf8")).not.toBe(original);
      expect(readFileSync(`${path}.oa-backup.orig`, "utf8")).toBe(original);
    }
    expect(json(join(home, ".claude", "settings.json")).theme).toBe("dark");
    expect(
      readFileSync(
        join(home, ".gemini", "antigravity-cli", "settings.json"),
        "utf8",
      ),
    ).toContain("// My rules");
    for (const dir of [
      ".claude",
      ".codex",
      ".gemini/config",
      ".config/opencode",
    ]) {
      const skills = join(home, dir, "skills");
      expect(
        readdirSync(skills).some((entry) =>
          existsSync(join(skills, entry, "SKILL.md")),
        ),
        dir,
      ).toBe(true);
    }
    expect(readFileSync(join(home, ".codex", "hooks.json"), "utf8")).toContain(
      "oa-bus.mjs",
    );
    expect(
      readFileSync(join(home, ".config", "opencode", "cli.json"), "utf8"),
    ).toContain("oa_bus");
    const codex = apps.find((a) => a.id === "codex");
    if (!codex) throw Error("Missing Codex definition.");
    await desktop.chrome.getByRole("switch", { name: "Toggle Codex" }).click();
    await expect(desktop.chrome.getByText("7 of 8 connected")).toBeVisible();
    const remaining = readFileSync(config(home, "codex"), "utf8");
    expect(remaining).toContain("# Keep this comment");
    expect(remaining).toContain("# Inline");
    expect(parseServers(codex, remaining)).toEqual({
      docs: { command: "local" },
    });
    await desktop.chrome.evaluate(() =>
      (window as unknown as Bridge).oaDesktop.auth.signOut(),
    );
    await expect(
      desktop.chrome.getByText("Welcome to Open Artifacts"),
    ).toBeVisible();
    await expect
      .poll(() => existsSync(memoryCredentialPath(store, target.origin)))
      .toBe(false);
    expect(readFileSync(path, "utf8") === original).toBe(true);
    await connectedCli(root, shared.pid);
    expect(existsSync(join(root, "revoked"))).toBe(false);
  } finally {
    await closeCli(shared);
    await desktop.close();
    await leg.dispose();
  }
});

test("a missing or revoked machine refreshes on the next toggle in the same sign-in", async () => {
  const target = resolveTarget();
  test.skip(target.kind !== "local");
  const leg = await openBrowserLeg(target);
  const desktop = await launchDesktop(target, { connectors: true });
  const { connect } = controls(desktop);
  try {
    const home = await desktop.app.evaluate(({ app }) => app.getPath("home"));
    const root = join(home, ".oa-bus");
    const file = join(root, "machine.json");
    // Older daemons recorded no fingerprint. It must block stale credentials
    // without preventing this sign-in from installing a fresh one.
    const marker = join(root, "revoked");
    put(marker, "{}");
    await signIn(desktop, target, leg);
    await expect
      .poll(() => busStatus(desktop))
      .toMatchObject({ state: "running", hubConnected: true });
    expect(existsSync(marker)).toBe(false);
    const first = json(file).machine_id;
    unlinkSync(file);
    const restored = await connect("cursor");
    expect(restored).toEqual(
      expect.objectContaining({ ok: true, status: "connected" }),
    );
    const second = json(file).machine_id;
    expect(second).not.toBe(first);
    await expect
      .poll(() => busStatus(desktop))
      .toMatchObject({ state: "running", hubConnected: true });
    const response = await leg.request.delete(
      `/api/v1/bus/machines/${second}`,
      { headers: SAME_SITE },
    );
    expect(response.status()).toBe(204);
    const rotated = await connect("vscode");
    expect(rotated).toEqual(
      expect.objectContaining({ ok: true, status: "connected" }),
    );
    expect(json(file).machine_id).not.toBe(second);
    // The launcher that was configured before rotation uses the new record.
    (
      await stdio(
        home,
        json(config(home, "cursor")).mcpServers["open-artifacts"],
        target.origin,
        "Cursor",
      )
    ).close();
    await expect
      .poll(() => busStatus(desktop))
      .toMatchObject({ state: "running", hubConnected: true });
  } finally {
    await desktop.close();
    await leg.dispose();
  }
});
