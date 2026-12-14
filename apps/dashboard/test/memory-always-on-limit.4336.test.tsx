// #4336: Settings > Experimental's Memory Always-on character limit (DoR
// SWC3gmnPxYQoaqVe v1), nested under Shared Memory and shown only while
// labs.early_access and memory.enabled are on. Presets, custom input with
// bounds, ~N tokens, Reset to default, the tradeoff notes, lowering below
// usage, Save/Discard, optimistic save with rollback + Retry; and the Memory
// folder meter and open proposal cards honoring a configured limit.
import {
  DEFAULT_RUNTIME_FLAGS,
  type EarlyAccessView,
  type FolderDetail,
  type FolderMemoryMeta,
  MEMORY_LIMITS,
  type MemoryAlwaysOnLimitView,
  R,
} from "@oa/shared";
import { createHandlers, fixtures } from "@oa/shared/mocks";
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { describe, expect, it } from "vitest";
import { applyEarlyAccessLocal } from "../src/api/earlyAccess";
import { MemoryAlwaysOnAskCard } from "../src/folders/MemoryAlwaysOnAskCard";
import { liveAlwaysOnBudgetOf } from "../src/folders/useLiveAlwaysOnBudget";
import { calls, installHarness, mount, server } from "./harness";

installHarness();

const ON = { "labs.early_access": true, "memory.enabled": true } as const;

function serve(
  memoryAlwaysOn: Parameters<typeof createHandlers>[0] extends infer O
    ? O extends { memoryAlwaysOn?: infer M }
      ? M
      : never
    : never = {},
  flags: Record<string, boolean> = ON,
) {
  server.use(...createHandlers({ flags, memoryAlwaysOn }));
}

const panel = async () => {
  await screen.findByRole("heading", { name: "Available features" });
  return screen.findByTestId("memory-limit-panel");
};
const input = () =>
  screen.getByRole("textbox", { name: "Always-on character limit" });
/** Every limit PATCH from now on (read live). */
const recordLimitPatches = () => {
  const all = calls("PATCH");
  return () =>
    all.filter(
      (c) =>
        c.path === R.settingsEarlyAccess &&
        typeof c.body === "object" &&
        c.body !== null &&
        "memoryAlwaysOnLimit" in c.body,
    );
};

describe("Settings > Experimental: Always-on memory limit panel", () => {
  it("nests under Shared Memory and draws the default state", async () => {
    serve();
    mount("/settings/experimental");
    const p = await panel();
    const memoryRow = document.querySelector('[data-feature="memory.enabled"]');
    expect(memoryRow?.contains(p)).toBe(true);
    const w = within(p);
    expect(w.getByText("Always-on memory limit")).toBeInTheDocument();
    expect(
      w.getByRole("button", { name: "Reset to default (100,000)" }),
    ).toBeDisabled();
    expect(w.getByText("771 / 100,000 chars")).toBeInTheDocument();
    expect(w.getByText("~193 tokens used")).toBeInTheDocument();
    const presets = within(
      w.getByRole("group", { name: "Character limit presets" }),
    ).getAllByRole("button");
    expect(presets.map((b) => b.textContent)).toEqual([
      "1,500~375 tok",
      "10,000~2.5k tok",
      "50,000~12.5k tok",
      "100,000Default",
    ]);
    expect(presets[3]).toHaveAttribute("aria-pressed", "true");
    expect(input()).toHaveValue("100000");
    expect(w.getByText("≈ 25,000 tokens / session")).toBeInTheDocument();
    expect(w.getByRole("button", { name: "Save" })).toBeDisabled();
    expect(w.queryByRole("button", { name: "Discard" })).toBeNull();
    // Above 10,000 chars: the amber tradeoff warning.
    expect(
      w.getByText(
        "Higher limits use more of every agent session's context window",
      ),
    ).toBeInTheDocument();
    expect(w.getByText(/~25,000 tokens max/)).toBeInTheDocument();
  });

  it("a preset edits the draft (live tokens, Discard, Reset enabled) and Save PATCHes it", async () => {
    serve();
    const limitPatches = recordLimitPatches();
    mount("/settings/experimental");
    const p = await panel();
    const w = within(p);
    fireEvent.click(w.getByRole("button", { name: /^50,000/ }));
    expect(input()).toHaveValue("50000");
    expect(w.getByText("≈ 12,500 tokens / session")).toBeInTheDocument();
    expect(w.getByText("771 / 50,000 chars")).toBeInTheDocument();
    expect(
      w.getByRole("button", { name: "Reset to default (100,000)" }),
    ).toBeEnabled();
    fireEvent.click(w.getByRole("button", { name: "Discard" }));
    expect(input()).toHaveValue("100000");

    fireEvent.click(w.getByRole("button", { name: /^50,000/ }));
    fireEvent.click(w.getByRole("button", { name: "Save" }));
    await waitFor(() =>
      expect(limitPatches().map((c) => c.body)).toEqual([
        { memoryAlwaysOnLimit: 50_000 },
      ]),
    );
    await waitFor(() =>
      expect(w.getByRole("button", { name: "Save" })).toBeDisabled(),
    );
    expect(w.queryByRole("button", { name: "Discard" })).toBeNull();
  });

  it("a custom value validates bounds and whole numbers, blocking Save", async () => {
    serve();
    mount("/settings/experimental");
    const p = await panel();
    const w = within(p);
    fireEvent.change(input(), { target: { value: "250000" } });
    expect(w.getByRole("alert")).toHaveTextContent(
      "Maximum allowed on this instance is 100,000 characters.",
    );
    expect(input()).toHaveAttribute("aria-invalid", "true");
    expect(w.getByRole("button", { name: "Save" })).toBeDisabled();
    fireEvent.change(input(), { target: { value: "900" } });
    expect(w.getByRole("alert")).toHaveTextContent(
      "Minimum limit is 1,500 characters.",
    );
    fireEvent.change(input(), { target: { value: "12.5k" } });
    expect(w.getByRole("alert")).toHaveTextContent(
      "Enter a whole number between 1,500 and 100,000 characters.",
    );
    expect(w.queryByText(/tokens \/ session/)).toBeNull();
    fireEvent.change(input(), { target: { value: "8000" } });
    expect(w.queryByRole("alert")).toBeNull();
    expect(w.getByText("≈ 2,000 tokens / session")).toBeInTheDocument();
    // At or below 10,000 chars: the calm info note.
    expect(
      w.getByText(/Keep this compact for lower token cost/),
    ).toBeInTheDocument();
    expect(w.getByRole("button", { name: "Save" })).toBeEnabled();
  });

  it("lowered below current usage: amber meter and the calm non-destructive notice", async () => {
    serve({ override: 10_000, usageChars: 14_200, usageCount: 6 });
    const limitPatches = recordLimitPatches();
    mount("/settings/experimental");
    const p = await panel();
    const w = within(p);
    expect(w.getByText("14,200 / 10,000 chars")).toBeInTheDocument();
    expect(p.querySelector(".xp-cap-meta.over")).not.toBeNull();
    expect(p.querySelector(".xp-meter-fill.over")).not.toBeNull();
    expect(
      w.getByText(
        "Current usage (14,200 chars) is above your 10,000-char limit",
      ),
    ).toBeInTheDocument();
    expect(
      w.getByText(/Existing always-on rules stay intact and keep working/),
    ).toBeInTheDocument();
    // Reset goes back to the default draft; saving it sends null (reset).
    fireEvent.click(
      w.getByRole("button", { name: "Reset to default (100,000)" }),
    );
    expect(input()).toHaveValue("100000");
    fireEvent.click(w.getByRole("button", { name: "Save" }));
    await waitFor(() =>
      expect(limitPatches().map((c) => c.body)).toEqual([
        { memoryAlwaysOnLimit: null },
      ]),
    );
    await waitFor(() =>
      expect(w.queryByText(/is above your 10,000-char limit/)).toBeNull(),
    );
  });

  it("saving locks the controls with a spinner", async () => {
    serve();
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    server.use(
      http.patch(`*${R.settingsEarlyAccess}`, async () => {
        await gate;
        return undefined;
      }),
    );
    mount("/settings/experimental");
    const p = await panel();
    const w = within(p);
    fireEvent.click(w.getByRole("button", { name: /^10,000/ }));
    fireEvent.click(w.getByRole("button", { name: "Save" }));
    expect(await w.findByText("Saving...")).toBeInTheDocument();
    expect(input()).toBeDisabled();
    for (const b of within(
      w.getByRole("group", { name: "Character limit presets" }),
    ).getAllByRole("button"))
      expect(b).toBeDisabled();
    release();
    await waitFor(() => expect(w.queryByText("Saving...")).toBeNull());
  });

  it("a refused save rolls back with a danger notice, and Retry sends it again", async () => {
    serve({ failPatch: true });
    const limitPatches = recordLimitPatches();
    mount("/settings/experimental");
    const p = await panel();
    const w = within(p);
    fireEvent.click(w.getByRole("button", { name: /^50,000/ }));
    fireEvent.click(w.getByRole("button", { name: "Save" }));
    expect(await w.findByText("Couldn't save limit")).toBeInTheDocument();
    expect(
      w.getByText(/Your previous setting \(100,000 chars\) was kept\./),
    ).toBeInTheDocument();
    // The attempted value stays in the draft, ready to Retry or Discard.
    expect(input()).toHaveValue("50000");
    expect(w.getByRole("button", { name: "Discard" })).toBeEnabled();
    fireEvent.click(w.getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(limitPatches()).toHaveLength(2));
    expect(limitPatches()[1]?.body).toEqual({ memoryAlwaysOnLimit: 50_000 });
  });

  it("a Quonfig ceiling above the presets keeps them and marks its own Default", async () => {
    serve({ ceiling: 150_000 });
    mount("/settings/experimental");
    const p = await panel();
    const labels = within(
      within(p).getByRole("group", { name: "Character limit presets" }),
    )
      .getAllByRole("button")
      .map((b) => b.textContent);
    expect(labels).toEqual([
      "1,500~375 tok",
      "10,000~2.5k tok",
      "50,000~12.5k tok",
      "100,000~25k tok",
      "150,000Default",
    ]);
  });

  it("fails closed: no panel while Shared Memory is off", async () => {
    serve({}, { "labs.early_access": true, "memory.enabled": false });
    mount("/settings/experimental");
    await screen.findByRole("heading", { name: "Available features" });
    expect(screen.queryByTestId("memory-limit-panel")).toBeNull();
  });

  it("fails closed: the whole page is Not found while Early Access is off", async () => {
    serve({}, { "memory.enabled": true });
    mount("/settings/experimental");
    expect(await screen.findByText(/page not found/i)).toBeInTheDocument();
    expect(screen.queryByTestId("memory-limit-panel")).toBeNull();
  });

  it("applyEarlyAccessLocal moves the limit optimistically and keeps the panel", () => {
    const mem: MemoryAlwaysOnLimitView = {
      limit: 100_000,
      defaultLimit: 100_000,
      min: 1_500,
      max: 100_000,
      override: null,
      usageChars: 771,
      usageCount: 3,
    };
    const v: EarlyAccessView = {
      autoEnroll: false,
      features: [],
      memoryAlwaysOn: mem,
    };
    expect(
      applyEarlyAccessLocal(v, { memoryAlwaysOnLimit: 10_000 }).memoryAlwaysOn,
    ).toMatchObject({ limit: 10_000, override: 10_000 });
    expect(
      applyEarlyAccessLocal(
        { ...v, memoryAlwaysOn: { ...mem, limit: 10_000, override: 10_000 } },
        { memoryAlwaysOnLimit: null },
      ).memoryAlwaysOn,
    ).toMatchObject({ limit: 100_000, override: null });
    // A flags-only patch keeps the panel untouched.
    expect(
      applyEarlyAccessLocal(v, { autoEnroll: true }).memoryAlwaysOn,
    ).toEqual(mem);
  });
});

describe("the configured limit in the Memory meter and proposal cards", () => {
  const meta = (over: Partial<FolderMemoryMeta>): FolderMemoryMeta => ({
    scope: "global",
    alwaysOnCount: 3,
    alwaysOnChars: 900,
    alwaysOnLimit: MEMORY_LIMITS.alwaysOnChars,
    itemCount: 5,
    itemLimit: MEMORY_LIMITS.scopeItems,
    bytes: 1024,
    bytesLimit: MEMORY_LIMITS.globalBytes,
    subfolders: {},
    items: {},
    ...over,
  });

  it("the Memory folder meter shows a lowered limit over usage, never hiding rules", async () => {
    server.use(
      ...createHandlers({
        flags: {
          ...DEFAULT_RUNTIME_FLAGS,
          "folders.enabled": true,
          "memory.enabled": true,
        },
      }),
    );
    const ROOT = "FldMemRoot004336";
    const root: FolderDetail = {
      id: ROOT,
      spaceId: fixtures.me.user.id,
      parentId: null,
      name: "Memory",
      kind: "sealed",
      depth: 1,
      createdAt: "2026-12-01T10:00:00.000Z",
      updatedAt: "2026-12-11T10:00:00.000Z",
      deletedAt: null,
      access: "owner",
      breadcrumb: [{ id: ROOT, name: "Memory", parentId: null }],
      can: {
        rename: false,
        move: false,
        share: false,
        trash: false,
        createFolder: false,
        createPage: false,
      },
      memory: meta({
        alwaysOnCount: 6,
        alwaysOnChars: 14_200,
        alwaysOnLimit: 10_000,
      }),
    };
    server.use(
      http.get("*/api/v1/folders", () =>
        HttpResponse.json({ items: [root], nextCursor: null }),
      ),
      http.get(`*/api/v1/folders/${ROOT}`, () => HttpResponse.json(root)),
      http.get(`*/api/v1/folders/${ROOT}/children`, () =>
        HttpResponse.json({ folders: [], items: [], nextCursor: null }),
      ),
    );
    mount(`/f/${ROOT}`);
    expect(
      await screen.findByText("14,200 / 10,000 chars"),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("progressbar", { name: "Always-on memory characters" }),
    ).toHaveAttribute("aria-valuemax", "10000");
    expect(
      screen.getByText(/Always-on limit reached \(10,000 chars\)/),
    ).toBeInTheDocument();
  });

  it("the live budget carries the workspace limit from the folder detail", () => {
    expect(liveAlwaysOnBudgetOf(meta({ alwaysOnLimit: 10_000 }), "X")).toEqual({
      currentAlwaysOnChars: 900,
      maxAlwaysOnChars: 10_000,
    });
  });

  it("an open card measures against a lowered live limit and blocks Add when over", () => {
    const r = render(
      <MemoryAlwaysOnAskCard
        agentName="Claude Code"
        ruleText="Use pnpm"
        ruleChars={600}
        currentAlwaysOnChars={900}
        maxAlwaysOnChars={100_000}
        liveAlwaysOnChars={1_000}
        liveMaxAlwaysOnChars={1_500}
      />,
    );
    const add = within(r.container).getByRole("button", {
      name: /Add to Always-on/i,
    });
    expect(add).toBeDisabled();
    expect(
      within(r.container).getByText(
        /Exceeds the 1,500-char limit by 101 chars/,
      ),
    ).toBeInTheDocument();
    r.unmount();
    const raised = render(
      <MemoryAlwaysOnAskCard
        agentName="Claude Code"
        ruleText="Use pnpm"
        ruleChars={600}
        currentAlwaysOnChars={900}
        maxAlwaysOnChars={100_000}
        liveAlwaysOnChars={1_000}
        liveMaxAlwaysOnChars={150_000}
      />,
    );
    expect(
      within(raised.container).getByText(/1,000 → 1,601 \/ 150,000 chars/),
    ).toBeInTheDocument();
  });
});
