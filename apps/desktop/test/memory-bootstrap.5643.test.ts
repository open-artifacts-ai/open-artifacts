import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { IpcValidationError, validateIpcRequest } from "@oa/desktop-core";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { FeedAlert } from "../src/main/desktop-feed.ts";
import { createDesktopRuntime } from "../src/main/desktop-runtime.ts";
import type { IpcInvokeEvent } from "../src/main/ipc-router.ts";
import {
  buildPreviewItemsFromPacket,
  createFilePendingReceiptStore,
  createMemoryBootstrapController,
  detectLocalMemorySources,
  type MemoryScanDetectResponse,
  type MemoryScanReceiptResponse,
  type MemoryScanRunResponse,
  type MemoryScanSubmitResponse,
  type PendingDistillReceipt,
} from "../src/main/memory-bootstrap.ts";

const VALID_SENDER = {
  url: "app://desktop/index.html",
  isMainFrame: true,
};

const VALID_EVENT: IpcInvokeEvent = {
  senderFrame: VALID_SENDER,
};

function createFakeRuntimeHarness(opts: {
  meResponse: (url: string) => Response;
  distillHandler?: (req: {
    url: string;
    method: string;
    headers: Headers;
    body: string | null;
  }) => Promise<Response> | Response;
  home?: string;
  syncDbDir?: string;
  allowedInstanceOrigins?: string[];
  flagPollIntervalMs?: number;
  notify?: (alert: FeedAlert) => (() => void) | undefined;
}) {
  const handlers = new Map<
    string,
    (event: IpcInvokeEvent, payload: unknown) => Promise<unknown>
  >();
  const encrypted = new Map<string, Buffer>();
  const origin = "https://atlas.open-artifacts.app";
  encrypted.set(
    "session_token",
    Buffer.from(
      JSON.stringify({
        origin,
        token: "oa_pat_desktop_secret_token_1234",
      }),
      "utf8",
    ),
  );

  const openedUrls: string[] = [];
  const fetchCalls: Array<{
    url: string;
    method: string;
    headers: Headers;
    body: string | null;
  }> = [];

  const fetchFn: typeof fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input.toString();
    const method = init?.method ?? "GET";
    const headers = new Headers(init?.headers);
    const body = typeof init?.body === "string" ? init.body : null;
    fetchCalls.push({ url, method, headers, body });
    if (url.endsWith("/api/v1/me")) {
      return opts.meResponse(url);
    }
    if (opts.distillHandler) {
      return opts.distillHandler({ url, method, headers, body });
    }
    return new Response(JSON.stringify({ error: "not_found" }), {
      status: 404,
      headers: { "Content-Type": "application/json" },
    });
  };

  const ownsTempDir = !opts.syncDbDir;
  const tempDbDir =
    opts.syncDbDir ?? mkdtempSync(join(tmpdir(), "oa-desktop-5643-db-"));
  const runtime = createDesktopRuntime({
    homeUrl: `${origin}/`,
    allowedInstanceOrigins: opts.allowedInstanceOrigins ?? [origin],
    syncDbPath: join(tempDbDir, "sync.db"),
    ipcMain: {
      handle(channel, listener) {
        handlers.set(channel, listener);
      },
    },
    dialog: {
      showOpenDialog: async () => ({ canceled: true, filePaths: [] }),
    },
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
      loadURL: (next: string) => {
        openedUrls.push(next);
      },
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
    flagPollIntervalMs: opts.flagPollIntervalMs ?? 0,
    memoryBootstrapHome: opts.home,
    memoryBootstrapEnv: {},
    notify: opts.notify,
  });

  const cleanup = () => {
    runtime.stop();
    if (ownsTempDir) rmSync(tempDbDir, { recursive: true, force: true });
  };

  return {
    handlers,
    fetchCalls,
    openedUrls,
    runtime,
    encrypted,
    tempDbDir,
    cleanup,
  };
}

function seedLocalHarnessFixture(): string {
  const home = mkdtempSync(join(tmpdir(), "oa-local-scan-5643-"));
  const claudeProjectDir = join(home, ".claude", "projects", "atlas");
  mkdirSync(claudeProjectDir, { recursive: true });
  const nowIso = new Date().toISOString();
  const lines = [
    JSON.stringify({
      type: "user",
      timestamp: nowIso,
      message: {
        role: "user",
        content:
          "Please lead with what changed for the user and keep each release note to one sentence.",
      },
    }),
    JSON.stringify({
      type: "user",
      timestamp: nowIso,
      message: {
        role: "user",
        content:
          "Always use Atlas semantic tokens and never include sk-ant-secretkey1234567890abcdef or alice@example.com in shared examples.",
      },
    }),
  ];
  writeFileSync(
    join(claudeProjectDir, "session-1.jsonl"),
    `${lines.join("\n")}\n`,
  );

  // Also add a static rule file to test grouped multi-paragraph rules when transcriptsOnly=false.
  const claudeRule = join(home, ".claude", "CLAUDE.md");
  writeFileSync(
    claudeRule,
    [
      "# Release notes",
      "Always lead with user-visible changes and remove internal ticket links before publishing.",
      "# Styling",
      "Always use semantic color tokens and verify light and dark themes at 390px.",
    ].join("\n\n"),
  );
  return home;
}

describe("#5643 Desktop local-scan IPC contract & main-process flow", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) rmSync(dir, { recursive: true, force: true });
    }
  });

  it("enforces strict IPC validation on memory-scan channels", () => {
    expect(() =>
      validateIpcRequest(
        "memory-scan:detect",
        { sinceDays: 14 },
        { sender: VALID_SENDER },
      ),
    ).toThrow(IpcValidationError);

    expect(() =>
      validateIpcRequest(
        "memory-scan:run",
        { harnesses: [], sinceDays: 90, transcriptsOnly: true },
        { sender: VALID_SENDER },
      ),
    ).toThrow(IpcValidationError);

    expect(() =>
      validateIpcRequest(
        "memory-scan:run",
        {
          harnesses: ["unknown-harness"],
          sinceDays: 90,
          transcriptsOnly: true,
        },
        { sender: VALID_SENDER },
      ),
    ).toThrow(IpcValidationError);

    // Rejects arbitrary raw text or paths on submit (only scanId + keptSignalIndices allowed).
    expect(() =>
      validateIpcRequest(
        "memory-scan:submit",
        {
          scanId: "scan_abc123",
          keptSignalIndices: [0],
          rawText: "secret",
        },
        { sender: VALID_SENDER },
      ),
    ).toThrow(IpcValidationError);

    expect(() =>
      validateIpcRequest(
        "memory-scan:submit",
        {
          scanId: "scan_abc123",
          keptSignalIndices: [],
        },
        { sender: VALID_SENDER },
      ),
    ).toThrow(IpcValidationError);

    expect(() =>
      validateIpcRequest(
        "memory-scan:check-receipt",
        { receiptId: "bad" },
        { sender: VALID_SENDER },
      ),
    ).toThrow(IpcValidationError);

    // Untrusted origin fails closed.
    expect(() =>
      validateIpcRequest(
        "memory-scan:detect",
        { sinceDays: 90 },
        {
          sender: {
            url: "https://atlas.open-artifacts.app/",
            isMainFrame: true,
          },
        },
      ),
    ).toThrow(IpcValidationError);

    expect(
      validateIpcRequest(
        "memory-scan:run",
        {
          harnesses: ["claude-code", "codex"],
          sinceDays: 30,
          transcriptsOnly: false,
        },
        { sender: VALID_SENDER },
      ),
    ).toEqual({
      harnesses: ["claude-code", "codex"],
      sinceDays: 30,
      transcriptsOnly: false,
    });
  });

  it("fails closed when onboarding.context_bootstrap or memory.enabled is off: zero scan/distill calls fire", async () => {
    const home = seedLocalHarnessFixture();
    tempDirs.push(home);
    const harness = createFakeRuntimeHarness({
      home,
      meResponse: () =>
        new Response(
          JSON.stringify({
            flags: {
              "desktop.local_sync": false,
              "memory.enabled": true,
              "onboarding.context_bootstrap": false,
              "agents.hosted_ai": true,
            },
            instance: { hosted: true },
            user: { role: "member" },
            auth: { readOnly: false },
            canConnect: true,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
    });

    try {
      harness.runtime.start();
      await harness.handlers.get("auth:status")?.(VALID_EVENT, {});
      // Let /api/v1/me settle via microtasks.
      await vi.waitFor(() => {
        expect(
          harness.fetchCalls.some((c) => c.url.endsWith("/api/v1/me")),
        ).toBe(true);
      });

      const status = (await harness.handlers.get("app:status")?.(
        VALID_EVENT,
        {},
      )) as Record<string, unknown>;
      expect(status.contextBootstrapEnabled).toBe(false);
      expect(status.memoryDistillEnabled).toBe(false);

      const detect = (await harness.handlers.get("memory-scan:detect")?.(
        VALID_EVENT,
        { sinceDays: 90 },
      )) as MemoryScanDetectResponse;
      expect(detect).toEqual({
        ok: false,
        code: "disabled",
        error: "Memory import is disabled for this workspace.",
      });

      const run = (await harness.handlers.get("memory-scan:run")?.(
        VALID_EVENT,
        { harnesses: ["claude-code"], sinceDays: 90, transcriptsOnly: true },
      )) as MemoryScanRunResponse;
      expect(run.ok).toBe(false);
      if (!run.ok) expect(run.code).toBe("disabled");

      const submit = (await harness.handlers.get("memory-scan:submit")?.(
        VALID_EVENT,
        { scanId: "scan_1", keptSignalIndices: [0] },
      )) as MemoryScanSubmitResponse;
      expect(submit.ok).toBe(false);
      if (!submit.ok) expect(submit.code).toBe("disabled");

      // Zero distill HTTP calls fired.
      expect(
        harness.fetchCalls.some((c) =>
          c.url.includes("/api/v1/memory/proposals/distill"),
        ),
      ).toBe(false);
    } finally {
      harness.cleanup();
    }
  });

  it("scans local transcripts with mandatory on-device redaction, submits with Idempotency-Key, notifies natively, and opens /memory/review on click", async () => {
    const home = seedLocalHarnessFixture();
    tempDirs.push(home);
    const notifySpy = vi.fn<(alert: FeedAlert) => (() => void) | undefined>();
    let submittedBody = "";
    let submittedIdemKey = "";
    let submittedAuth = "";

    const harness = createFakeRuntimeHarness({
      home,
      notify: notifySpy,
      meResponse: () =>
        new Response(
          JSON.stringify({
            flags: {
              "desktop.local_sync": false,
              "memory.enabled": true,
              "onboarding.context_bootstrap": true,
              "agents.hosted_ai": true,
            },
            instance: { hosted: true },
            user: { role: "member" },
            auth: { readOnly: false },
            canConnect: true,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
      distillHandler: ({ url, method, headers, body }) => {
        if (
          url.endsWith("/api/v1/memory/proposals/distill") &&
          method === "POST"
        ) {
          submittedBody = body ?? "";
          submittedIdemKey = headers.get("idempotency-key") ?? "";
          submittedAuth = headers.get("authorization") ?? "";
          return new Response(
            JSON.stringify({
              batchId: "batch_1",
              staged: [
                {
                  id: "prop_1",
                  title: "Write shorter release notes",
                  redactionCount: 0,
                },
                {
                  id: "prop_2",
                  title: "Use Atlas semantic tokens",
                  redactionCount: 2,
                },
              ],
              skipped: [],
              pending: 2,
              receiptId: submittedIdemKey,
              replayed: false,
            }),
            { status: 201, headers: { "Content-Type": "application/json" } },
          );
        }
        return new Response("not found", { status: 404 });
      },
    });

    try {
      harness.runtime.start();
      await harness.handlers.get("auth:status")?.(VALID_EVENT, {});
      await vi.waitFor(async () => {
        const st = (await harness.handlers.get("app:status")?.(
          VALID_EVENT,
          {},
        )) as Record<string, unknown>;
        expect(st.contextBootstrapEnabled).toBe(true);
        expect(st.memoryDistillEnabled).toBe(true);
        expect(st.workspaceHosted).toBe(true);
      });

      // Step 1: metadata-only detect finds Claude Code session.
      const detect = (await harness.handlers.get("memory-scan:detect")?.(
        VALID_EVENT,
        { sinceDays: 90 },
      )) as MemoryScanDetectResponse;
      expect(detect.ok).toBe(true);
      if (!detect.ok) throw new Error("detect failed");
      expect(detect.matchedApps).toBe(1);
      expect(detect.totalSessions).toBe(1);
      const claude = detect.sources.find((s) => s.harness === "claude-code");
      expect(claude?.sessions).toBe(1);

      // Step 2: run local scan with transcriptsOnly=false so rules + transcripts are scanned & redacted.
      const run = (await harness.handlers.get("memory-scan:run")?.(
        VALID_EVENT,
        {
          harnesses: ["claude-code"],
          sinceDays: 90,
          transcriptsOnly: false,
        },
      )) as MemoryScanRunResponse;
      expect(run.ok).toBe(true);
      if (!run.ok) throw new Error("run failed");
      expect(run.items.length).toBeGreaterThanOrEqual(2);
      expect(run.redactionCount).toBeGreaterThanOrEqual(2);

      // Raw secrets and PII NEVER appear in preview items or serialized payload.
      const previewJson = JSON.stringify(run);
      expect(previewJson).not.toContain("sk-ant-secretkey1234567890abcdef");
      expect(previewJson).not.toContain("alice@example.com");
      expect(previewJson).not.toContain(home);
      expect(previewJson).toContain("[REDACTED:");
      expect(run.items.some((item) => item.masked)).toBe(true);
      // Grouped multi-paragraph static rules produce an excerptCount > 1 item.
      expect(run.items.some((item) => item.excerptCount > 1)).toBe(true);

      // Step 3: submit only kept signal indices.
      const keptIndices = run.items.flatMap((i) => i.signalIndices);
      const submit = (await harness.handlers.get("memory-scan:submit")?.(
        VALID_EVENT,
        {
          scanId: run.scanId,
          keptSignalIndices: keptIndices,
          receiptId: "rec_desktop_test_001",
        },
      )) as MemoryScanSubmitResponse;
      expect(submit).toEqual({
        ok: true,
        receiptId: "rec_desktop_test_001",
        pending: 2,
        stagedCount: 2,
        skippedCount: 0,
        replayed: false,
      });

      expect(submittedIdemKey).toBe("rec_desktop_test_001");
      expect(submittedAuth).toBe("Bearer oa_pat_desktop_secret_token_1234");
      expect(submittedBody).not.toContain("sk-ant-secretkey1234567890abcdef");
      expect(submittedBody).not.toContain("alice@example.com");

      // Native Desktop notification fired and clicking opens /memory/review in Desktop.
      expect(notifySpy).toHaveBeenCalledTimes(1);
      const alert = notifySpy.mock.calls[0]?.[0] as {
        title: string;
        body: string;
        open: () => void;
      };
      expect(alert.title).toBe("2 suggested memories");
      alert.open();
      expect(harness.openedUrls).toContain(
        "https://atlas.open-artifacts.app/memory/review",
      );
    } finally {
      harness.cleanup();
    }
  });

  it("fails closed when redaction.applied is not true and handles receipt recovery without resending excerpts", async () => {
    // 1. Redaction unverified fails closed.
    const unverifiedCtrl = createMemoryBootstrapController({
      isEnabled: () => true,
      isDistillEnabled: () => true,
      getOrigin: () => "https://atlas.open-artifacts.app",
      getToken: async () => "oa_pat_test",
      getGeneration: () => 1,
      scanMemoriesFn: async () => ({
        packet: {
          version: 1,
          generatedAt: new Date().toISOString(),
          since: new Date().toISOString(),
          until: new Date().toISOString(),
          redaction: { applied: false as unknown as true, count: 0 },
          provenance: { sessions: 1, files: 1, harnesses: [] },
          signals: [{ kind: "preference", text: "Always use tokens" }],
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
      }),
    });
    const blocked = await unverifiedCtrl.run({
      harnesses: ["claude-code"],
      sinceDays: 90,
      transcriptsOnly: true,
    });
    expect(blocked.ok).toBe(false);
    if (!blocked.ok) expect(blocked.code).toBe("redaction_unverified");

    // 2. Dropped connection keeps receipt ID (never excerpts) and checkReceipt resolves it.
    let postCount = 0;
    const readySpy = vi.fn();
    const receiptCtrl = createMemoryBootstrapController({
      isEnabled: () => true,
      isDistillEnabled: () => true,
      getOrigin: () => "https://atlas.open-artifacts.app",
      getToken: async () => "oa_pat_test",
      getGeneration: () => 1,
      onSuggestionsReady: readySpy,
      scanMemoriesFn: async () => ({
        packet: {
          version: 1,
          generatedAt: new Date().toISOString(),
          since: new Date().toISOString(),
          until: new Date().toISOString(),
          redaction: { applied: true, count: 0 },
          provenance: {
            sessions: 1,
            files: 1,
            harnesses: [{ harness: "claude-code", sessions: 1, files: 1 }],
          },
          signals: [
            {
              kind: "preference",
              text: "Always check narrow screens at 390px before opening a PR.",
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
      }),
      fetchFn: async (input, init) => {
        const url = typeof input === "string" ? input : input.toString();
        if (init?.method === "POST") {
          postCount++;
          return new Response("gateway timeout", { status: 504 });
        }
        if (url.endsWith("/api/v1/memory/proposals/distill/rec_drop_001")) {
          return new Response(
            JSON.stringify({
              receiptId: "rec_drop_001",
              status: "completed",
              result: {
                batchId: "b1",
                staged: [{ id: "p1", title: "Check 390px", redactionCount: 0 }],
                skipped: [],
                pending: 1,
              },
              createdAt: new Date().toISOString(),
              updatedAt: new Date().toISOString(),
              expiresAt: new Date().toISOString(),
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        return new Response("not found", { status: 404 });
      },
    });

    const scanRes = await receiptCtrl.run({
      harnesses: ["claude-code"],
      sinceDays: 90,
      transcriptsOnly: true,
    });
    expect(scanRes.ok).toBe(true);
    if (!scanRes.ok) throw new Error("scan failed");

    const submitRes = await receiptCtrl.submit({
      scanId: scanRes.scanId,
      keptSignalIndices: [0],
      receiptId: "rec_drop_001",
    });
    expect(submitRes.ok).toBe(false);
    if (!submitRes.ok) {
      expect(submitRes.code).toBe("receipt_pending");
      expect(submitRes.receiptId).toBe("rec_drop_001");
    }

    // Stored pending receipt holds ONLY receiptId/origin/createdAt, never excerpts.
    const stored = receiptCtrl.getPendingReceipt();
    expect(stored?.receiptId).toBe("rec_drop_001");
    expect(JSON.stringify(stored)).not.toContain("390px");

    const checkRes: MemoryScanReceiptResponse =
      await receiptCtrl.checkReceipt("rec_drop_001");
    expect(checkRes).toEqual({
      ok: true,
      receiptId: "rec_drop_001",
      status: "completed",
      pending: 1,
    });
    expect(postCount).toBe(1);
    expect(receiptCtrl.getPendingReceipt()).toBeNull();
    expect(readySpy).toHaveBeenCalledWith({
      origin: "https://atlas.open-artifacts.app",
      receiptId: "rec_drop_001",
      pending: 1,
    });
  });

  it("detectLocalMemorySources returns zero matches cleanly on an empty home directory and groups rule signals by repo", async () => {
    const emptyHome = mkdtempSync(join(tmpdir(), "oa-empty-home-5643-"));
    tempDirs.push(emptyHome);
    const detected = await detectLocalMemorySources({
      home: emptyHome,
      env: {},
      sinceDays: 90,
    });
    expect(detected.matchedApps).toBe(0);
    expect(detected.totalSessions).toBe(0);
    expect(detected.sources.map((s) => s.displayName)).toEqual([
      "Claude Code",
      "Codex",
      "Antigravity",
      "OpenCode",
      "Cursor",
      "Gemini CLI",
    ]);

    // Never merges rule chunks from two distinct repos that happen to share a repo basename.
    const preview = buildPreviewItemsFromPacket({
      version: 1,
      generatedAt: new Date().toISOString(),
      since: new Date().toISOString(),
      until: new Date().toISOString(),
      redaction: { applied: true, count: 0 },
      provenance: { sessions: 0, files: 0, harnesses: [] },
      signals: [
        { kind: "rule", text: "Rule A1", project: "github.com/org-a/atlas" },
        { kind: "rule", text: "Rule A2", project: "github.com/org-a/atlas" },
        { kind: "rule", text: "Rule B1", project: "github.com/org-b/atlas" },
      ],
    });
    expect(preview.items).toHaveLength(2);
    expect(preview.items[0]?.excerptCount).toBe(2);
    expect(preview.items[0]?.signalIndices).toEqual([0, 1]);
    expect(preview.items[1]?.excerptCount).toBe(1);
    expect(preview.items[1]?.signalIndices).toEqual([2]);
  });

  it("persists pendingReceipt across Desktop restart (without excerpts/tokens) and clears it on sign-out and workspace switch", async () => {
    const home = seedLocalHarnessFixture();
    const sharedDbDir = mkdtempSync(join(tmpdir(), "oa-desktop-5643-restart-"));
    tempDirs.push(home, sharedDbDir);

    const enabledMe = () =>
      new Response(
        JSON.stringify({
          flags: {
            "desktop.local_sync": false,
            "memory.enabled": true,
            "onboarding.context_bootstrap": true,
            "agents.hosted_ai": true,
          },
          instance: { hosted: true },
          user: { role: "member" },
          auth: { readOnly: false },
          canConnect: true,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );

    // 1. First runtime session: upload drops with 504 -> receipt persisted on disk.
    const h1 = createFakeRuntimeHarness({
      home,
      syncDbDir: sharedDbDir,
      meResponse: enabledMe,
      distillHandler: () => new Response("gateway timeout", { status: 504 }),
    });
    h1.runtime.start();
    await h1.handlers.get("auth:status")?.(VALID_EVENT, {});
    await vi.waitFor(async () => {
      const st = (await h1.handlers.get("app:status")?.(
        VALID_EVENT,
        {},
      )) as Record<string, unknown>;
      expect(st.contextBootstrapEnabled).toBe(true);
    });

    const scan1 = (await h1.handlers.get("memory-scan:run")?.(VALID_EVENT, {
      harnesses: ["claude-code"],
      sinceDays: 90,
      transcriptsOnly: true,
    })) as MemoryScanRunResponse;
    expect(scan1.ok).toBe(true);
    if (!scan1.ok) throw new Error("scan1 failed");

    const sub1 = (await h1.handlers.get("memory-scan:submit")?.(VALID_EVENT, {
      scanId: scan1.scanId,
      keptSignalIndices: scan1.items.flatMap((i) => i.signalIndices),
      receiptId: "rec_restart_persist_001",
    })) as MemoryScanSubmitResponse;
    expect(sub1.ok).toBe(false);
    if (!sub1.ok) expect(sub1.code).toBe("receipt_pending");

    // Simulate app quit (stop() must preserve durable receipt file on disk).
    h1.runtime.stop();

    const receiptFile = join(sharedDbDir, "memory-distill-receipt.json");
    expect(existsSync(receiptFile)).toBe(true);
    const rawDisk = readFileSync(receiptFile, "utf8");
    expect(rawDisk).toContain("rec_restart_persist_001");
    expect(rawDisk).not.toContain("oa_pat_");
    expect(rawDisk).not.toContain("release note");
    expect(Object.keys(JSON.parse(rawDisk) as object).sort()).toEqual([
      "createdAt",
      "origin",
      "receiptId",
    ]);

    // 2. Second runtime session on same userData dir recovers pendingReceipt!
    const h2 = createFakeRuntimeHarness({
      home,
      syncDbDir: sharedDbDir,
      meResponse: enabledMe,
    });
    try {
      h2.runtime.start();
      await h2.handlers.get("auth:status")?.(VALID_EVENT, {});
      await vi.waitFor(async () => {
        const st = (await h2.handlers.get("app:status")?.(
          VALID_EVENT,
          {},
        )) as Record<string, unknown>;
        expect(st.contextBootstrapEnabled).toBe(true);
      });

      const recovered = (await h2.handlers.get("memory-scan:get-receipt")?.(
        VALID_EVENT,
        {},
      )) as PendingDistillReceipt | null;
      expect(recovered?.receiptId).toBe("rec_restart_persist_001");
      expect(recovered?.origin).toBe("https://atlas.open-artifacts.app");

      // Sign-out clears both in-memory flags and durable receipt on disk.
      await h2.handlers.get("auth:sign-out")?.(VALID_EVENT, {});
      expect(existsSync(receiptFile)).toBe(false);
      const afterSignOut = (await h2.handlers.get("memory-scan:get-receipt")?.(
        VALID_EVENT,
        {},
      )) as PendingDistillReceipt | null;
      expect(afterSignOut).toBeNull();
    } finally {
      h2.cleanup();
    }
  });

  it("resets bootstrap flags and pendingReceipt immediately on workspace switch (auth:start-sign-in) and token loss", async () => {
    vi.useFakeTimers();
    const home = seedLocalHarnessFixture();
    const sharedDbDir = mkdtempSync(join(tmpdir(), "oa-desktop-5643-switch-"));
    tempDirs.push(home, sharedDbDir);

    const originA = "https://atlas.open-artifacts.app";
    const originB = "https://beta.example.org";
    const h = createFakeRuntimeHarness({
      home,
      syncDbDir: sharedDbDir,
      allowedInstanceOrigins: [originA, originB],
      flagPollIntervalMs: 5_000,
      meResponse: (url) => {
        if (url.startsWith(originB)) {
          return new Response(
            JSON.stringify({
              flags: {
                "desktop.local_sync": false,
                "memory.enabled": false,
                "onboarding.context_bootstrap": false,
                "agents.hosted_ai": false,
              },
              instance: { hosted: false },
              user: { role: "member" },
              auth: { readOnly: false },
              canConnect: true,
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        return new Response(
          JSON.stringify({
            flags: {
              "desktop.local_sync": false,
              "memory.enabled": true,
              "onboarding.context_bootstrap": true,
              "agents.hosted_ai": true,
            },
            instance: { hosted: true },
            user: { role: "member" },
            auth: { readOnly: false },
            canConnect: true,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      },
      distillHandler: () => new Response("gateway timeout", { status: 504 }),
    });

    try {
      h.runtime.start();
      await h.handlers.get("auth:status")?.(VALID_EVENT, {});
      await vi.waitFor(async () => {
        const st = (await h.handlers.get("app:status")?.(
          VALID_EVENT,
          {},
        )) as Record<string, unknown>;
        expect(st.contextBootstrapEnabled).toBe(true);
        expect(st.memoryDistillEnabled).toBe(true);
        expect(st.workspaceHosted).toBe(true);
      });

      // Seed a pending receipt on Workspace A.
      const scan = (await h.handlers.get("memory-scan:run")?.(VALID_EVENT, {
        harnesses: ["claude-code"],
        sinceDays: 90,
        transcriptsOnly: true,
      })) as MemoryScanRunResponse;
      expect(scan.ok).toBe(true);
      if (!scan.ok) throw new Error("scan failed");
      await h.handlers.get("memory-scan:submit")?.(VALID_EVENT, {
        scanId: scan.scanId,
        keptSignalIndices: scan.items.flatMap((i) => i.signalIndices),
        receiptId: "rec_workspace_a_001",
      });
      expect(
        (await h.handlers.get("memory-scan:get-receipt")?.(
          VALID_EVENT,
          {},
        )) as PendingDistillReceipt | null,
      ).not.toBeNull();

      // Switch to Workspace B via auth:start-sign-in: flags & receipt must reset immediately.
      const signInRes = (await h.handlers.get("auth:start-sign-in")?.(
        VALID_EVENT,
        { instanceOrigin: originB },
      )) as { ok?: boolean };
      expect(signInRes.ok).toBe(true);

      const stAfterSwitch = (await h.handlers.get("app:status")?.(
        VALID_EVENT,
        {},
      )) as Record<string, unknown>;
      expect(stAfterSwitch.contextBootstrapEnabled).toBe(false);
      expect(stAfterSwitch.memoryDistillEnabled).toBe(false);
      expect(stAfterSwitch.workspaceHosted).toBe(false);
      expect(
        await h.handlers.get("memory-scan:get-receipt")?.(VALID_EVENT, {}),
      ).toBeNull();
      expect(existsSync(join(sharedDbDir, "memory-distill-receipt.json"))).toBe(
        false,
      );

      // Token loss path: switch back to Workspace A, seed a receipt, delete token,
      // and advance the flag-poll timer so startOrRefreshLiveSync sees !token.
      await h.handlers.get("auth:start-sign-in")?.(VALID_EVENT, {
        instanceOrigin: originA,
      });
      await vi.advanceTimersByTimeAsync(0);
      const stBackOnA = (await h.handlers.get("app:status")?.(
        VALID_EVENT,
        {},
      )) as Record<string, unknown>;
      expect(stBackOnA.contextBootstrapEnabled).toBe(true);

      const scanA2 = (await h.handlers.get("memory-scan:run")?.(VALID_EVENT, {
        harnesses: ["claude-code"],
        sinceDays: 90,
        transcriptsOnly: true,
      })) as MemoryScanRunResponse;
      if (!scanA2.ok) throw new Error("scanA2 failed");
      await h.handlers.get("memory-scan:submit")?.(VALID_EVENT, {
        scanId: scanA2.scanId,
        keptSignalIndices: scanA2.items.flatMap((i) => i.signalIndices),
        receiptId: "rec_token_loss_001",
      });
      expect(
        await h.handlers.get("memory-scan:get-receipt")?.(VALID_EVENT, {}),
      ).not.toBeNull();

      h.encrypted.clear();
      await vi.advanceTimersByTimeAsync(5_000);

      const stAfterTokenLoss = (await h.handlers.get("app:status")?.(
        VALID_EVENT,
        {},
      )) as Record<string, unknown>;
      expect(stAfterTokenLoss.contextBootstrapEnabled).toBe(false);
      expect(stAfterTokenLoss.memoryDistillEnabled).toBe(false);
      expect(stAfterTokenLoss.workspaceHosted).toBe(false);
      expect(
        await h.handlers.get("memory-scan:get-receipt")?.(VALID_EVENT, {}),
      ).toBeNull();
      expect(existsSync(join(sharedDbDir, "memory-distill-receipt.json"))).toBe(
        false,
      );
    } finally {
      h.cleanup();
      vi.useRealTimers();
    }
  });

  it("preserves pendingReceipt on HTTP 500 unless reason=receipt_failed and maps 503 ai_unavailable to processing_unavailable", async () => {
    const storeDir = mkdtempSync(join(tmpdir(), "oa-receipt-500-"));
    tempDirs.push(storeDir);
    const receiptStore = createFilePendingReceiptStore(
      join(storeDir, "receipt.json"),
    );

    const makePacketReport = () => ({
      packet: {
        version: 1 as const,
        generatedAt: new Date().toISOString(),
        since: new Date().toISOString(),
        until: new Date().toISOString(),
        redaction: { applied: true as const, count: 0 },
        provenance: {
          sessions: 1,
          files: 1,
          harnesses: [{ harness: "claude-code", sessions: 1, files: 1 }],
        },
        signals: [
          {
            kind: "preference" as const,
            text: "Keep release notes short.",
            harnesses: ["claude-code"],
            occurrences: 1,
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
    });

    let nextResponse: () => Response = () =>
      new Response(
        JSON.stringify({
          error: { code: "internal", message: "Unexpected worker crash" },
        }),
        { status: 500, headers: { "Content-Type": "application/json" } },
      );

    const ctrl = createMemoryBootstrapController({
      isEnabled: () => true,
      isDistillEnabled: () => true,
      getOrigin: () => "https://atlas.open-artifacts.app",
      getToken: async () => "oa_pat_test",
      getGeneration: () => 1,
      receiptStore,
      scanMemoriesFn: async () => makePacketReport(),
      fetchFn: async () => nextResponse(),
    });

    // 1. Generic HTTP 500 keeps pendingReceipt intact and returns receipt_pending.
    const scan1 = await ctrl.run({
      harnesses: ["claude-code"],
      sinceDays: 90,
      transcriptsOnly: true,
    });
    if (!scan1.ok) throw new Error("scan1 failed");
    const res500 = await ctrl.submit({
      scanId: scan1.scanId,
      keptSignalIndices: [0],
      receiptId: "rec_http500_keep",
    });
    expect(res500.ok).toBe(false);
    if (!res500.ok) expect(res500.code).toBe("receipt_pending");
    expect(ctrl.getPendingReceipt()?.receiptId).toBe("rec_http500_keep");
    expect(receiptStore.read()?.receiptId).toBe("rec_http500_keep");

    // 2. HTTP 500 with details.reason === "receipt_failed" clears pendingReceipt cleanly.
    nextResponse = () =>
      new Response(
        JSON.stringify({
          error: {
            code: "internal",
            message: "Distillation failed before saving.",
            details: { reason: "receipt_failed" },
          },
        }),
        { status: 500, headers: { "Content-Type": "application/json" } },
      );
    const res500Failed = await ctrl.submit({
      scanId: scan1.scanId,
      keptSignalIndices: [0],
      receiptId: "rec_http500_failed",
    });
    expect(res500Failed.ok).toBe(false);
    if (!res500Failed.ok) expect(res500Failed.code).toBe("server_error");
    expect(ctrl.getPendingReceipt()).toBeNull();
    expect(receiptStore.read()).toBeNull();

    // 3. HTTP 503 with code === "ai_unavailable" clears pendingReceipt and returns processing_unavailable.
    nextResponse = () =>
      new Response(
        JSON.stringify({
          error: {
            code: "ai_unavailable",
            message: "AI model not configured",
          },
        }),
        { status: 503, headers: { "Content-Type": "application/json" } },
      );
    const res503 = await ctrl.submit({
      scanId: scan1.scanId,
      keptSignalIndices: [0],
      receiptId: "rec_http503_ai",
    });
    expect(res503.ok).toBe(false);
    if (!res503.ok) expect(res503.code).toBe("processing_unavailable");
    expect(ctrl.getPendingReceipt()).toBeNull();
  });
});
