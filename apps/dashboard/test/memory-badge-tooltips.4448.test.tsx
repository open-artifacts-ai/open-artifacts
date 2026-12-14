import {
  type ArtifactSummary,
  DEFAULT_RUNTIME_FLAGS,
  type FolderDetail,
  MEMORY_LIMITS,
} from "@oa/shared";
import { createHandlers, fixtures } from "@oa/shared/mocks";
import { fireEvent, screen } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { describe, expect, it, vi } from "vitest";
import { ALWAYS_ON_TIP, ON_DEMAND_TIP } from "../src/folders/MemoryFolderView";
import { installHarness, mount, server } from "./harness";

vi.mock("../src/viewer/bridge", () => ({
  createBridge: () => ({
    dispose: vi.fn(),
    requestThumbnail: vi.fn(),
    setTheme: vi.fn(),
    setArtifact: vi.fn(),
  }),
}));

installHarness();

const ROOT = "FldMemRoot000001";
const base = fixtures.artifacts[0] as ArtifactSummary;
const can = {
  edit: false,
  delete: true,
  share: false,
  setVisibility: false,
  transfer: false,
  move: false,
  comment: false,
  dataWrite: false,
};
const alwaysPage: ArtifactSummary = {
  ...base,
  id: "MemArt0000000001",
  title: "Always rule",
  visibility: "private",
  folderSealed: true,
  alwaysOn: true,
  chars: 100,
  can,
};
const demandPage: ArtifactSummary = {
  ...alwaysPage,
  id: "MemArt0000000002",
  title: "Demand note",
  alwaysOn: false,
};

const root: FolderDetail = {
  id: ROOT,
  spaceId: fixtures.me.user.id,
  parentId: null,
  name: "Memory",
  kind: "sealed",
  depth: 1,
  createdAt: "2026-12-01T10:00:00.000Z",
  updatedAt: "2026-12-09T10:00:00.000Z",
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
  memory: {
    scope: "global",
    alwaysOnCount: 1,
    alwaysOnChars: 100,
    alwaysOnLimit: MEMORY_LIMITS.alwaysOnChars,
    itemCount: 2,
    itemLimit: 100,
    bytes: 1000,
    bytesLimit: MEMORY_LIMITS.globalBytes,
    subfolders: {},
  },
};

async function open() {
  server.use(
    ...createHandlers({
      flags: {
        ...DEFAULT_RUNTIME_FLAGS,
        "folders.enabled": true,
        "memory.enabled": true,
      },
    }),
  );
  server.use(
    http.get("*/api/v1/folders", () =>
      HttpResponse.json({ items: [root], nextCursor: null }),
    ),
    http.get(`*/api/v1/folders/${ROOT}`, () => HttpResponse.json(root)),
    http.get(`*/api/v1/folders/${ROOT}/children`, () => {
      return HttpResponse.json({
        folders: [],
        items: [alwaysPage, demandPage],
        nextCursor: null,
      });
    }),
  );
  mount(`/f/${ROOT}`);
  await screen.findByRole("heading", { level: 1, name: "Memory" });
  await screen.findByText("Always rule");
}

describe("Memory badge tooltips (#4448)", () => {
  it.each([
    ["Always-on", ALWAYS_ON_TIP],
    ["On-demand", ON_DEMAND_TIP],
  ])(
    "%s badge is focusable and explains itself on focus",
    async (label, tip) => {
      await open();
      const badge = screen.getByText(label);
      expect(badge).toHaveAttribute("tabindex", "0");
      expect(screen.queryByRole("tooltip")).toBeNull();
      badge.focus();
      fireEvent.focus(badge);
      const t = await screen.findByRole("tooltip");
      expect(t).toHaveTextContent(tip);
      expect(badge.getAttribute("aria-describedby")).toBe(
        t.closest("[id]")?.id ?? t.id,
      );
    },
  );

  it.each([
    ["Always-on", ALWAYS_ON_TIP],
    ["On-demand", ON_DEMAND_TIP],
  ])("%s badge explains itself on hover", async (label, tip) => {
    await open();
    const badge = screen.getByText(label);
    fireEvent.pointerMove(badge, { pointerType: "mouse" });
    const t = await screen.findByRole("tooltip");
    expect(t).toHaveTextContent(tip);
  });

  it("uses the exact issue copy", () => {
    expect(ALWAYS_ON_TIP).toBe(
      "Loaded automatically into every agent session's instructions (counts toward your Always-on character budget).",
    );
    expect(ON_DEMAND_TIP).toBe(
      "Stored privately and fetched only when an agent searches or reads your Memory (does not use your Always-on budget).",
    );
  });
});
