import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { MemoryScanReport } from "@oa/local-scan";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDesktopRuntime } from "../src/main/desktop-runtime.ts";
import type { IpcInvokeEvent } from "../src/main/ipc-router.ts";
import {
  createMemoryBootstrapController,
  type DetectedMemorySource,
  type MemoryScanRunResponse,
} from "../src/main/memory-bootstrap.ts";
import {
  type BackgroundMemoryScanApi,
  runBackgroundMemoryImport,
} from "../src/renderer/background-memory-import.ts";

const VALID_SENDER = { id: 1 };
const VALID_EVENT: IpcInvokeEvent = {
  sender: VALID_SENDER,
  senderFrame: { url: "app://desktop/index.html", isMainFrame: true },
};

function makeEmptyScanReport(): MemoryScanReport {
  const now = new Date().toISOString();
  return {
    packet: {
      version: 1,
      generatedAt: now,
      since: now,
      until: now,
      redaction: { applied: true, count: 0 },
      provenance: {
        sessions: 1,
        files: 1,
        harnesses: [{ harness: "claude-code", sessions: 1, files: 1 }],
      },
      signals: [],
    },
    sources: [],
    stats: {
      signalsFound: 0,
      signalsClustered: 0,
      signalsSelected: 0,
      signalsExcluded: 0,
      rulesSelected: 0,
      ruleFilesRead: 0,
      transcriptsOnly: true,
    },
  };
}

function makeNonEmptyScanReport(): MemoryScanReport {
  const now = new Date().toISOString();
  return {
    packet: {
      version: 1,
      generatedAt: now,
      since: now,
      until: now,
      redaction: { applied: true, count: 0 },
      provenance: {
        sessions: 2,
        files: 2,
        harnesses: [{ harness: "claude-code", sessions: 2, files: 2 }],
      },
      signals: [
        {
          kind: "preference",
          text: "Keep PR reviews concise and grounded in exact SHAs.",
          harnesses: ["claude-code"],
          occurrences: 2,
        },
      ],
    },
    sources: [],
    stats: {
      signalsFound: 1,
      signalsClustered: 1,
      signalsSelected: 1,
      signalsExcluded: 0,
      rulesSelected: 0,
      ruleFilesRead: 0,
      transcriptsOnly: true,
    },
  };
}

describe("Background memory import real-controller integration (#6109)", () => {
  const tempDirs: string[] = [];
  const cleanups: Array<() => void> = [];

  afterEach(() => {
    while (cleanups.length > 0) cleanups.pop()?.();
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) rmSync(dir, { recursive: true, force: true });
    }
  });

  it("real createMemoryBootstrapController: stale workspace A detect resolving during workspace B run never cancels B", async () => {
    type DetectResult = {
      sinceDays: 90;
      matchedApps: number;
      totalSessions: number;
      sources: DetectedMemorySource[];
    };
    let resolveDetectA!: (res: DetectResult) => void;
    let resolveScanB!: (report: MemoryScanReport) => void;
    let scanBStartedResolve!: () => void;
    const scanBStarted = new Promise<void>((resolve) => {
      scanBStartedResolve = resolve;
    });

    const detectedResult: DetectResult = {
      sinceDays: 90,
      matchedApps: 1,
      totalSessions: 2,
      sources: [
        {
          harness: "claude-code",
          displayName: "Claude Code",
          sessions: 2,
          status: "read",
          core: true,
        },
      ],
    };

    const detectSourcesFn = vi
      .fn<() => Promise<DetectResult>>()
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveDetectA = resolve;
          }),
      )
      .mockResolvedValueOnce(detectedResult);

    const scanMemoriesFn = vi
      .fn<() => Promise<MemoryScanReport>>()
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            scanBStartedResolve();
            resolveScanB = resolve;
          }),
      );

    let generation = 1;
    let origin = "https://ws-a.open-artifacts.app";

    const controller = createMemoryBootstrapController({
      isEnabled: () => true,
      isDistillEnabled: () => true,
      getOrigin: () => origin,
      getToken: async () => "oa_pat_test_token",
      getGeneration: () => generation,
      detectSourcesFn: () => detectSourcesFn(),
      scanMemoriesFn: () => scanMemoriesFn(),
    });
    cleanups.push(() => controller.dispose());

    const api: BackgroundMemoryScanApi = {
      detect: (sinceDays) => controller.detect(sinceDays),
      run: (input) => controller.run(input),
      cancel: () => Promise.resolve(controller.cancel()),
      submit: (input) => controller.submit(input),
      checkReceipt: (receiptId) => controller.checkReceipt(receiptId),
      getReceipt: () => Promise.resolve(controller.getPendingReceipt()),
      clearReceipt: () => Promise.resolve(controller.clearPendingReceipt()),
    };

    // 1. Start workspace A (detect held)
    const acA = new AbortController();
    const runAPromise = runBackgroundMemoryImport(api, ["claude-code"], {
      signal: acA.signal,
    });
    expect(detectSourcesFn).toHaveBeenCalledTimes(1);

    // 2. Switch to workspace B: abort A and cancel ONCE at abort time
    acA.abort();
    await api.cancel();
    origin = "https://ws-b.open-artifacts.app";
    generation += 1;

    // 3. Start workspace B and wait until B is actively in scanMemoriesFn
    const acB = new AbortController();
    const runBPromise = runBackgroundMemoryImport(api, ["claude-code"], {
      signal: acB.signal,
    });
    await scanBStarted;

    // 4. Resolve workspace A's deferred detect WHILE workspace B's run is in flight
    resolveDetectA(detectedResult);
    await expect(runAPromise).resolves.toEqual({ status: "cancelled" });

    // 5. Resolve workspace B's scan -> B must finish as no_sources (NOT cancelled!)
    resolveScanB(makeEmptyScanReport());
    await expect(runBPromise).resolves.toEqual({ status: "no_sources" });
  });

  it("real createDesktopRuntime: persists bgMemoryOptIn=true via PATCH /api/v1/onboarding ONLY after submit succeeds with wizard ON", async () => {
    const dir = mkdtempSync(join(tmpdir(), "oa-bg-mem-6109-"));
    tempDirs.push(dir);
    const origin = "https://atlas.open-artifacts.app";
    const encrypted = new Map<string, Buffer>([
      [
        "session_token",
        Buffer.from(
          JSON.stringify({ origin, token: "oa_pat_desktop_secret_token_1234" }),
          "utf8",
        ),
      ],
    ]);
    const handlers = new Map<
      string,
      (event: IpcInvokeEvent, payload: unknown) => Promise<unknown>
    >();
    const onboardingPatches: Array<{ body: string | null }> = [];
    let submitStatus = 503;

    const fetchFn: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = init?.method ?? "GET";
      const body = typeof init?.body === "string" ? init.body : null;
      if (url.endsWith("/api/v1/me")) {
        return new Response(
          JSON.stringify({
            flags: {
              "onboarding.wizard_v1": true,
              "memory.enabled": true,
              "onboarding.context_bootstrap": true,
              "agents.hosted_ai": true,
            },
            instance: { hosted: true },
            user: { role: "owner" },
            auth: { readOnly: false },
            canConnect: true,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.endsWith("/api/v1/onboarding/wizard")) {
        return new Response(
          JSON.stringify({ shouldShow: true, currentStep: 4 }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.endsWith("/api/v1/onboarding") && method === "PATCH") {
        onboardingPatches.push({ body });
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url.endsWith("/api/v1/memory/proposals/distill")) {
        if (submitStatus !== 200) {
          return new Response(
            JSON.stringify({
              error: {
                code: "ai_unavailable",
                message: "Processing unavailable",
              },
            }),
            {
              status: submitStatus,
              headers: { "Content-Type": "application/json" },
            },
          );
        }
        return new Response(
          JSON.stringify({
            receiptId: "rcpt_6109_1",
            batchId: "batch_6109_1",
            staged: [{ id: "prop_1" }],
            skipped: [],
            pending: 1,
            replayed: false,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response("{}", { status: 404 });
    };

    const runtime = createDesktopRuntime({
      homeUrl: `${origin}/`,
      allowedInstanceOrigins: [origin],
      syncDbPath: join(dir, "sync.sqlite"),
      flagPollIntervalMs: 0,
      platform: "darwin",
      ipcMain: {
        handle: (channel, handler) => {
          handlers.set(
            channel,
            handler as (
              event: IpcInvokeEvent,
              payload: unknown,
            ) => Promise<unknown>,
          );
        },
      },
      expectedSender: VALID_SENDER,
      tokenStore: {
        get: (k) => encrypted.get(k) ?? null,
        set: (k, v) => encrypted.set(k, v),
        delete: (k) => encrypted.delete(k),
      },
      safeStorage: {
        isEncryptionAvailable: () => true,
        encryptString: (plain) => Buffer.from(plain, "utf8"),
        decryptString: (buf) => buf.toString("utf8"),
      },
      createView: () => ({
        setBounds: () => {},
        setVisible: () => {},
        loadURL: () => {},
        destroy: () => {},
        onWillNavigate: () => {},
        onWillRedirect: () => {},
        onWillFrameNavigate: () => {},
        setWindowOpenHandler: () => {},
      }),
      windowHost: {
        getContentBounds: () => ({ width: 1280, height: 800 }),
        sendToChrome: () => {},
        minimize: () => {},
        maximize: () => {},
        close: () => {},
        focus: () => {},
      },
      shell: {
        openExternal: () => {},
        showItemInFolder: () => {},
      },
      dialog: {
        showOpenDialog: async () => ({ canceled: true, filePaths: [] }),
      },
      appHost: {
        quitNow: () => {},
        restartToUpdate: async () => ({ ok: true }),
      },
      signInRunner: async (instanceOrigin) => ({
        sessionToken: "oa_pat_desktop_secret_token_1234",
        instanceOrigin,
      }),
      detectConnectorsFn: async () => [],
      connectConnectorFn: async (id) => ({
        ok: true,
        id,
        status: "connected",
        configPath: null,
        changed: false,
      }),
      fetchFn,
      detectSourcesFn: async () => ({
        sinceDays: 90,
        matchedApps: 1,
        totalSessions: 2,
        sources: [
          {
            harness: "claude-code",
            displayName: "Claude Code",
            sessions: 2,
            status: "read",
            core: true,
          },
        ],
      }),
      scanMemoriesFn: async () => makeNonEmptyScanReport(),
    });
    cleanups.push(() => runtime.stop());

    // Start runtime and hydrate flags & wizardOnboarding from /api/v1/me
    runtime.start();
    await handlers.get("auth:status")?.(VALID_EVENT, {});
    await vi.waitFor(async () => {
      const status = (await handlers.get("app:status")?.(
        VALID_EVENT,
        {},
      )) as Record<string, unknown>;
      expect(status.wizardOnboarding).toBe(true);
      expect(status.contextBootstrapEnabled).toBe(true);
    });

    const runHandler = handlers.get("memory-scan:run");
    const submitHandler = handlers.get("memory-scan:submit");
    expect(runHandler).toBeDefined();
    expect(submitHandler).toBeDefined();

    // 1. Failed submit (503) MUST NOT persist bgMemoryOptIn
    const run1 = (await runHandler?.(VALID_EVENT, {
      harnesses: ["claude-code"],
      sinceDays: 90,
      transcriptsOnly: true,
    })) as MemoryScanRunResponse;
    expect(run1.ok).toBe(true);
    if (!run1.ok) return;

    const failSubmit = await submitHandler?.(VALID_EVENT, {
      scanId: run1.scanId,
      keptSignalIndices: [0],
    });
    expect(failSubmit).toMatchObject({ ok: false });
    expect(onboardingPatches).toHaveLength(0);

    // 2. Successful submit (200) persists bgMemoryOptIn: true via PATCH /api/v1/onboarding
    submitStatus = 200;
    const run2 = (await runHandler?.(VALID_EVENT, {
      harnesses: ["claude-code"],
      sinceDays: 90,
      transcriptsOnly: true,
    })) as MemoryScanRunResponse;
    expect(run2.ok).toBe(true);
    if (!run2.ok) return;

    const okSubmit = await submitHandler?.(VALID_EVENT, {
      scanId: run2.scanId,
      keptSignalIndices: [0],
    });
    expect(okSubmit).toMatchObject({ ok: true, pending: 1 });
    await vi.waitFor(() => {
      expect(onboardingPatches).toHaveLength(1);
    });
    expect(JSON.parse(onboardingPatches[0]?.body ?? "{}")).toEqual({
      bgMemoryOptIn: true,
    });
  });
});
