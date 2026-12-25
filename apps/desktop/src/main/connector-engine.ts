import { randomUUID } from "node:crypto";
import { join } from "node:path";
import type {
  ConnectorAction,
  ConnectorId,
  ConnectorPathEnv,
} from "@oa/desktop-core";
import type { ConnectorFailureStage } from "@oa/shared";
import {
  desktopBusServer,
  installDesktopAdapter,
  removeDesktopAdapter,
} from "@open-artifacts/bus/src/steps/desktop.ts";
import {
  desktopOpenCodeReady,
  prepareDesktopOpenCode,
} from "@open-artifacts/bus/src/steps/desktop-opencode.ts";
import type { OpenCodePlugin } from "@open-artifacts/bus/src/steps/opencode.ts";
import {
  desktopMemoryEntry,
  desktopProxyEntry,
  installBusLauncher,
} from "./bus-launcher.ts";
import {
  adapterFiles,
  bundledProxy,
  type ConnectConnectorResult,
  connectConnector,
  type DetectedConnector,
  detectConnectors,
  disconnectConnector,
  reviewDamage,
  setupEntry,
} from "./connector-executor.ts";
import { desktopOpenCode } from "./connector-opencode.ts";
import {
  ConnectorReceipts,
  receiptProof,
  registeredAttempt,
} from "./connector-receipts.ts";
import {
  canRestartConnectorApp,
  claudeDesktopRunning,
} from "./connector-restart.ts";
import {
  createConnectorVerifier,
  type Launch,
  type ProbeFailure,
  type ServiceChecks,
} from "./connector-self-test.ts";
import { logDesktop, safeDiagnostic } from "./desktop-logs.ts";
import { type createDesktopMemory, memoryAccess } from "./desktop-memory.ts";
import type { DesktopRuntime } from "./desktop-runtime.ts";
import { connectorFailure } from "./onboarding-events.ts";
import type { WorkspaceBus } from "./workspace-bus.ts";

interface EngineOptions {
  env: ConnectorPathEnv;
  platform: NodeJS.Platform;
  resources: string;
  applicationsDir?: string;
  bus?: WorkspaceBus;
  ensureMemory: ReturnType<typeof createDesktopMemory>["ensure"];
  origin: () => string | null | undefined;
  runtime: () => Pick<
    DesktopRuntime,
    "connectorSession" | "connectionQuery"
  > | null;
  change: () => void;
  showBackup: (path: string) => void;
  copyPrompt: (text: string) => void;
}

const failure = (
  id: ConnectorId,
  error: string,
): Extract<ConnectConnectorResult, { ok: false }> => ({
  ok: false,
  id,
  status: "failed",
  configPath: null,
  error,
  manualSnippet: "",
});

const openCodeChanged =
  "OpenCode changed during setup. Retry to check its version.";

function setupDiagnostic(error: unknown): string {
  if (error instanceof Error && !("code" in error))
    return safeDiagnostic(error.message).slice(0, 320);
  if (error && typeof error === "object" && "code" in error) {
    switch (error.code) {
      case "EBUSY":
      case "ETXTBSY":
        return "The launcher is in use. Close the AI app and retry.";
      case "ENOSPC":
        return "Free some disk space for the Desktop launcher and retry.";
      case "ENOENT":
        return "A setup file is missing. Reopen Desktop and retry.";
      case "EACCES":
      case "EPERM":
        return `Desktop cannot update ~/.oa-bus (${error.code}). Check its permissions and retry.`;
    }
  }
  return "Could not finish setup. Check the launcher in ~/.oa-bus and retry.";
}

interface Verification {
  stamp?: string;
  openCode?: { stamp: string; plugin: OpenCodePlugin };
  services?: ServiceChecks;
  status: "checking" | "restart_needed" | "connected" | "settings_added";
  error?: string;
}

// Only stdio probes are serialized. A disk entry or external receipt alone
// is never sufficient evidence that the launcher works.
export function createConnectorEngine(deps: EngineOptions) {
  const { env, platform, resources, bus } = deps;
  const home = env.homeDir;
  const busHome = join(home, ".oa-bus");
  const receipts = new ConnectorReceipts(deps.change);
  const verify = createConnectorVerifier();
  const checks = new Map<ConnectorId, Verification>();
  const reviews = new Map<ConnectorId, string>();
  const backups = new Map<ConnectorId, string>();
  let busy = new Set<ConnectorId>();
  let session: AbortSignal | null = null;
  let installing: Promise<string[]> | undefined;
  function refreshLauncher() {
    installing ??= installBusLauncher(busHome, resources, platform).finally(
      () => {
        installing = undefined;
      },
    );
    return installing;
  }

  function scope() {
    const runtime = deps.runtime();
    const origin = deps.origin();
    const current = runtime?.connectorSession() ?? null;
    if (current !== session) {
      session = current;
      // Old finally blocks can only release their own session's rows.
      busy = new Set();
      receipts.reset();
      checks.clear();
      reviews.clear();
      backups.clear();
    }
    if (!origin || !runtime || !current || current.aborted) return;
    const active = () =>
      !current.aborted &&
      current === runtime.connectorSession() &&
      origin === deps.origin();
    const desktopEntry = desktopProxyEntry(busHome, origin, platform);
    const profile = {
      home,
      busHome,
      busBin: [desktopEntry.command, desktopEntry.args[0] as string],
    };
    const openCode = desktopOpenCode(env, platform);
    const options = {
      env,
      platform,
      openCodeBin: openCode.bin,
      openCodePlugin: checks.get("opencode")?.openCode?.plugin,
      desktopEntry,
      mcpUrl: `${origin}/mcp`,
      primaryOrigin: bus?.primaryOrigin?.(),
      applicationsDir: deps.applicationsDir,
      harnessEntry: (id: ConnectorId) => desktopBusServer(id, profile),
    };
    const adapter = {
      ...profile,
      platform,
      origin,
      assets: join(resources, "assets"),
      ...adapterFiles(env, active),
    };
    return {
      options,
      adapter,
      runtime,
      origin,
      active,
      openCode,
      signal: current,
      busy,
    };
  }

  async function connect(id: ConnectorId, action?: ConnectorAction) {
    const result = await setup(id, action).catch((error) => {
      logDesktop(busHome, "connector error other");
      throw error;
    });
    // Review, cancellation and superseded attempts are not setup errors.
    if (
      (!result.ok &&
        !["confirm", "cancel", "shown", "changed"].includes(result.error)) ||
      (result.ok && result.memoryFailed)
    )
      logDesktop(
        busHome,
        `connector error ${connectorFailure(result) ?? "other"}`,
      );
    return result;
  }

  async function setup(
    id: ConnectorId,
    action?: ConnectorAction,
  ): Promise<ConnectConnectorResult> {
    const ctx = scope();
    if (!ctx || ctx.busy.has(id)) return failure(id, "changed");
    const { options, adapter, runtime, origin, active, signal, busy } = ctx;
    const review = reviews.get(id);
    reviews.delete(id);
    if (action === "review") {
      const digest = reviewDamage(id, options);
      if (!digest) return failure(id, "changed");
      reviews.set(id, digest);
      return failure(id, "confirm");
    }
    if (action === "cancel") return failure(id, "cancel");
    if (action === "show-backup") {
      const path = backups.get(id);
      if (path) deps.showBackup(path);
      return failure(id, "shown");
    }
    const read = () => detectConnectors(options).find((row) => row.id === id);
    const item = read();
    if (!item?.configPath || item.status === "unreadable")
      return failure(id, "Check access to this app’s configuration file.");
    if (action === "prove") {
      if (
        !item.attempt ||
        !item.exact ||
        list().find((r) => r.id === id)?.status !== "connected"
      )
        return failure(id, "changed");
      const reply = await runtime
        .connectionQuery(origin, { client: id, attempt: item.attempt }, true)
        .catch(() => undefined);
      if (
        !active() ||
        read()?.stamp !== item.stamp ||
        !receiptProof(reply, origin, id, item.attempt)
      )
        return failure(
          id,
          "Could not start the test. Check the workspace connection and retry.",
        );
      receipts.reset();
      deps.copyPrompt(
        "Publish a hello page to Open Artifacts and wait for my comment on it. Use " +
          origin +
          " in " +
          item.displayName +
          ". After I comment, read it with list_comments on the new page and confirm receipt.",
      );
      deps.change();
      return {
        id,
        status: "connected",
        ok: true,
        configPath: item.configPath,
        changed: false,
      };
    }
    if (action === "repair") {
      if (!review || review !== reviewDamage(id, options))
        return failure(id, "changed");
    } else if (item.status === "config_error")
      return failure(id, "Check this app’s configuration file.");
    const retryMemory = checks.get(id)?.services?.memory?.ok === false;
    let verifyingStamp: string | undefined;
    busy.add(id);
    checks.set(id, { stamp: item.stamp, status: "checking" });
    deps.change();
    let stage: ConnectorFailureStage = "bus_register";
    function fail(message: string, services?: ServiceChecks) {
      if (!active()) return failure(id, "changed");
      checks.set(id, {
        stamp: verifyingStamp ?? read()?.stamp,
        status: "settings_added",
        error: message,
        services,
      });
      return { ...failure(id, message), failureStage: stage };
    }
    try {
      if (id === "opencode") {
        // The version check runs before any registration or config write.
        stage = "other";
        const oc = await ctx.openCode.probe();
        if (!active()) return failure(id, "changed");
        if (ctx.openCode.changed()) return fail(openCodeChanged);
        if (oc.kind === "absent" || oc.kind === "unknown")
          return fail(
            "Could not verify the OpenCode version for live comments. Check that opencode --version works and retry.",
          );
        if (oc.kind === "unsupported")
          return fail(
            `OpenCode ${oc.version} cannot receive live comments. Update to OpenCode ${oc.minimum} or newer and retry.`,
          );
        stage = "bus_register";
        if (!item.sharedAdapter) prepareDesktopOpenCode(adapter, oc.kind);
        options.openCodePlugin = oc.kind;
      }
      if (!bus?.ensureEnrollment)
        return fail("Machine enrollment is unavailable in this build.");
      const [enrollment] = await Promise.all([
        bus.ensureEnrollment(origin),
        refreshLauncher(),
      ]);
      if (!active()) return failure(id, "changed");

      // Keep live receipt IDs intact. In particular a local probe must never
      // impersonate an external client or clear an existing verification.
      let attempt = item.exact ? item.attempt : undefined;
      let registration: unknown;
      if (attempt) {
        registration = await runtime.connectionQuery(origin);
        if (!active()) return failure(id, "changed");
        if (!registration)
          return fail(
            "Could not check the app with this workspace. Retry when online.",
          );
        if (receipts.missing(origin, id, attempt, registration))
          attempt = undefined;
      }
      if (!attempt) {
        attempt = randomUUID();
        registration = await runtime.connectionQuery(origin, {
          client: id,
          attempt,
        });
        if (!registeredAttempt(registration, origin, id, attempt))
          return fail(
            "Could not register this app with the workspace. Check the connection and retry.",
          );
      }
      if (!active()) return failure(id, "changed");
      const access = memoryAccess(registration, origin);
      let memory: Launch | ProbeFailure | undefined;
      let memoryEntry: Record<string, unknown> | null = null;
      if (access) {
        try {
          await deps.ensureMemory(
            origin,
            access,
            action !== "check",
            active,
            retryMemory,
          );
          const base = desktopMemoryEntry(
            busHome,
            origin,
            access.profile,
            platform,
            enrollment.name,
          );
          memoryEntry = bundledProxy(id, base);
          memory = {
            command: base.command,
            args: base.args,
            env: (memoryEntry.environment ?? memoryEntry.env) as Launch["env"],
          };
        } catch {
          // Don't leak OAuth diagnostics or install a credential-less helper.
          memory = {
            ok: false,
            stage: "authorization",
            error: "Memory needs authorization.",
          };
        }
      }
      stage = "other";
      const reopen =
        id === "claude-desktop" && (await claudeDesktopRunning({ platform }));
      if (!active()) return failure(id, "changed");
      if (id === "opencode" && ctx.openCode.changed())
        return fail(openCodeChanged);
      stage = "config_write";
      const entry = setupEntry(id, options, attempt);
      const launch: Launch = {
        command: options.desktopEntry.command,
        args: options.desktopEntry.args,
        env: (entry.environment ?? entry.env) as Launch["env"],
      };
      const result = await connectConnector(id, {
        ...options,
        workspace: options,
        expectedStamp: item.stamp,
        entry,
        memoryEntry,
        repair:
          action === "repair" && review
            ? { digest: review, onBackup: (path) => backups.set(id, path) }
            : undefined,
        verifyHandshake: async () => {
          if (!active()) return { ok: false, error: "changed" };
          const saved = read();
          if (!saved?.exact || saved.attempt !== attempt)
            return {
              ok: false,
              error: "The app settings changed. Retry setup.",
            };
          verifyingStamp = saved.stamp;
          stage = "bus_register";
          try {
            await installDesktopAdapter(
              id,
              { ...adapter, openCodePlugin: options.openCodePlugin },
              saved.sharedAdapter,
            );
          } catch (error) {
            return {
              ok: false,
              error:
                error instanceof Error &&
                /^(?:Check |Could not (?:load|install))/.test(error.message)
                  ? error.message
                  : "Could not install this app’s hooks. Check its settings and retry.",
            };
          }
          stage = "mcp_error";
          return verify(
            launch,
            memory,
            origin,
            () => active() && read()?.stamp === saved.stamp,
            signal,
          );
        },
      });
      if (!active()) return failure(id, "changed");
      const saved = read();
      if (verifyingStamp && saved?.stamp !== verifyingStamp) {
        checks.delete(id);
        return failure(id, "changed");
      }
      const memoryFailed =
        !result.ok &&
        result.services?.main.ok === true &&
        result.services.memory?.ok === false;
      if (!result.ok && !memoryFailed) {
        fail(result.error, result.services);
        return {
          ...result,
          manualSnippet: "",
          ...(result.services ? {} : { failureStage: stage }),
        };
      }
      stage = "config_write";
      if (!saved?.exact || saved.attempt !== attempt)
        return fail("The app settings changed. Retry setup.");
      stage = "bus_register";
      if (
        id === "opencode" &&
        (!options.openCodePlugin ||
          ctx.openCode.changed() ||
          !desktopOpenCodeReady(
            adapter,
            options.openCodePlugin,
            !!saved.sharedAdapter,
          ))
      )
        return fail(
          "Could not verify OpenCode’s live comment plugin. Check its settings and retry.",
        );
      const status = reopen ? "restart_needed" : "connected";
      checks.set(id, {
        stamp: saved.stamp,
        status,
        services: result.services,
        ...(memoryFailed ? { error: result.error } : {}),
        ...(id === "opencode" && options.openCodePlugin
          ? {
              openCode: {
                plugin: options.openCodePlugin,
                stamp: ctx.openCode.stamp(),
              },
            }
          : {}),
      });
      receipts.reset();
      return {
        ok: true,
        id,
        status,
        configPath: result.configPath,
        changed: result.ok ? result.changed : saved.stamp !== item.stamp,
        memoryFailed,
        services: result.services,
      };
    } catch (error) {
      return fail(setupDiagnostic(error));
    } finally {
      busy.delete(id);
      if (active()) deps.change();
    }
  }

  function list(refresh = false) {
    const ctx = scope();
    if (!ctx) return [];
    const { origin, options, runtime } = ctx;
    if (refresh) receipts.reset();
    const rows = detectConnectors(options).map((row): DetectedConnector => {
      const { id, stamp } = row;
      if (row.status !== "config_error") reviews.delete(id);
      let check = checks.get(id);
      if (
        !busy.has(id) &&
        check &&
        (check.stamp !== stamp ||
          (check.openCode && check.openCode.stamp !== ctx.openCode.stamp()) ||
          refresh ||
          row.status === "config_error" ||
          row.status === "unreadable")
      ) {
        checks.delete(id);
        check = undefined;
      }
      // Restore only Desktop-owned proxies. Do not execute or reconfigure
      // arbitrary command lines, URLs or foreign workspaces on app startup.
      if (row.desktopManaged && !check && !busy.has(id)) {
        void connect(id, "check");
        check = checks.get(id);
      }
      const { openCode: _local, ...verification } = check ?? {};
      return {
        ...row,
        backup: backups.has(id),
        configured: !!row.stamp,
        ...verification,
        canRestart: canRestartConnectorApp(id, platform),
        memoryFailed: check?.services?.memory?.ok === false,
        localVerified:
          !!row.exact &&
          (check?.status === "connected" || check?.status === "restart_needed"),
      };
    });
    return receipts.apply(runtime, origin, rows);
  }

  async function disconnect(id: ConnectorId): Promise<ConnectConnectorResult> {
    const ctx = scope();
    if (!ctx || ctx.busy.has(id)) return failure(id, "changed");
    const { options, active, adapter, busy } = ctx;
    busy.add(id);
    try {
      const item = detectConnectors(options).find((row) => row.id === id);
      const result = await disconnectConnector(id, options, options);
      if (!active()) return failure(id, "changed");
      if (result.ok) {
        checks.delete(id);
        reviews.delete(id);
        backups.delete(id);
        receipts.reset();
        if (item?.desktopManaged)
          removeDesktopAdapter(
            id,
            adapter,
            !!item.exact && !item.sharedAdapter && !item.workspaceHost,
          );
      } else logDesktop(busHome, "connector error disconnect");
      return result;
    } catch {
      logDesktop(busHome, "connector error disconnect");
      return failure(
        id,
        "Check this app’s hook and skill files to finish disconnecting.",
      );
    } finally {
      busy.delete(id);
      if (active()) deps.change();
    }
  }

  async function syncGrants(
    id: ConnectorId,
    grantedOrigins: readonly string[],
    revokedOrigins: readonly string[],
  ): Promise<{ ok: boolean; error?: string }> {
    const ctx = scope();
    if (!ctx) {
      return { ok: false, error: "Sign in to update AI app access." };
    }
    if (ctx.busy.has(id)) {
      return {
        ok: false,
        error: "This app is currently updating. Try again in a moment.",
      };
    }
    const { active, busy: activeBusy } = ctx;
    const optionsForOrigin = (origin: string) => {
      const desktopEntry = desktopProxyEntry(busHome, origin, platform);
      const profile = {
        home,
        busHome,
        busBin: [desktopEntry.command, desktopEntry.args[0] as string],
      };
      return {
        env,
        platform,
        openCodeBin: ctx.openCode.bin,
        openCodePlugin: checks.get("opencode")?.openCode?.plugin,
        desktopEntry,
        mcpUrl: `${origin}/mcp`,
        primaryOrigin: bus?.primaryOrigin?.(),
        applicationsDir: deps.applicationsDir,
        harnessEntry: (cid: ConnectorId) => desktopBusServer(cid, profile),
      };
    };

    const grantedSet = new Set(grantedOrigins);
    activeBusy.add(id);
    try {
      for (const origin of revokedOrigins) {
        if (grantedSet.has(origin)) continue;
        const originOptions = optionsForOrigin(origin);
        const item = detectConnectors(originOptions).find((r) => r.id === id);
        if (!item) continue;
        if (item.status === "unreadable" || item.status === "config_error") {
          return {
            ok: false,
            error: "Check access to this app’s configuration file.",
          };
        }
        if (item.status === "settings_added" || item.desktopManaged) {
          const removed = await disconnectConnector(
            id,
            originOptions,
            originOptions,
          );
          if (!removed.ok) {
            return {
              ok: false,
              error: removed.error || "Could not update AI app access.",
            };
          }
        }
      }

      for (const origin of grantedOrigins) {
        const originOptions = optionsForOrigin(origin);
        const item = detectConnectors(originOptions).find((r) => r.id === id);
        if (
          !item?.configPath ||
          item.status === "unreadable" ||
          item.status === "config_error"
        ) {
          return {
            ok: false,
            error: "Check access to this app’s configuration file.",
          };
        }
        if (item.status === "settings_added" && item.exact) {
          continue;
        }
        if (bus?.ensureEnrollment) {
          try {
            await Promise.all([
              bus.ensureEnrollment(origin),
              refreshLauncher(),
            ]);
          } catch (error) {
            return { ok: false, error: setupDiagnostic(error) };
          }
        }
        if (!active()) {
          return { ok: false, error: "Session changed while updating access." };
        }
        const written = await connectConnector(id, {
          ...originOptions,
          workspace: originOptions,
          expectedStamp: item.stamp,
          entry: setupEntry(id, originOptions, randomUUID()),
        });
        if (!written.ok) {
          return {
            ok: false,
            error: written.error || "Could not update AI app access.",
          };
        }
      }

      checks.delete(id);
      reviews.delete(id);
      receipts.reset();
      return { ok: true };
    } catch (error) {
      return { ok: false, error: setupDiagnostic(error) };
    } finally {
      activeBusy.delete(id);
      if (active()) deps.change();
    }
  }

  return {
    list,
    connect,
    disconnect,
    syncGrants,
    reset: () => receipts.reset(),
  };
}
