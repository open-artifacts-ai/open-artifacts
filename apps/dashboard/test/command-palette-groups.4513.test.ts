// #4513: the palette's ordering and its access and flag gates, without a DOM.
import { describe, expect, it } from "vitest";
import {
  buildGroups,
  formatVisible,
  navItems,
  type PaletteAccess,
  type PaletteItem,
  type QuickActionHandlers,
  quickActionItems,
} from "../src/palette/groups";

const ACCESS: PaletteAccess = {
  guest: false,
  canUseBus: true,
  canCreateArtifacts: true,
  canCreateFolder: true,
  docs: "on",
  foldersEnabled: true,
  slidesEnabled: true,
  designEnabled: true,
  memoryEnabled: true,
  decisionsEnabled: true,
};
const item = (id: string, kind: PaletteItem["kind"] = "nav"): PaletteItem => ({
  id,
  kind,
  icon: "nav",
  title: id,
});
const input = (over: Partial<Parameters<typeof buildGroups>[0]> = {}) => ({
  query: "",
  viewer: [item("v1", "action")],
  inViewer: false,
  recent: ["a", "b", "c", "d", "e", "f"].map((i) => item(i, "artifact")),
  hits: undefined,
  loading: false,
  folders: [],
  desktop: [],
  nav: ["n1", "n2", "n3", "n4", "n5"].map((i) => item(i)),
  quick: ["q1", "q2"].map((i) => item(i, "action")),
  ...over,
});

describe("buildGroups", () => {
  it("at rest: 5 recent, Quick actions, Navigation", () => {
    const g = buildGroups(input({ viewer: [] }));
    expect(g.map((x) => x.id)).toEqual(["recent", "quick", "nav"]);
    expect(g[0]?.items).toHaveLength(5);
    expect(g[2]?.items).toHaveLength(4);
  });

  it("in the viewer: its actions come first, above 3 Recent, and Quick actions drop", () => {
    const g = buildGroups(input({ inViewer: true }));
    expect(g.map((x) => x.id)).toEqual(["viewer", "recent", "nav"]);
    expect(g[1]?.items).toHaveLength(3);
  });

  it("loading a query: client groups stay, with 3 shimmer rows where artifacts go", () => {
    const g = buildGroups(
      input({
        query: "n",
        viewer: [],
        loading: true,
        nav: [item("n1")],
        quick: [],
      }),
    );
    expect(g.map((x) => x.id)).toEqual(["artifacts", "nav"]);
    expect(g[0]?.skeleton).toBe(true);
  });

  it("no matches anywhere returns no groups", () => {
    expect(buildGroups(input({ query: "zzz", viewer: [], hits: [] }))).toEqual(
      [],
    );
  });

  it("a Desktop provider's tabs append after Recent at rest", () => {
    const g = buildGroups(
      input({
        viewer: [],
        desktop: [{ id: "tabs", label: "Desktop tabs", items: [item("t")] }],
      }),
    );
    expect(g.map((x) => x.id)).toEqual([
      "recent",
      "desktop-tabs",
      "quick",
      "nav",
    ]);
  });
});

describe("access and flag gates", () => {
  const titles = (a: PaletteAccess) => navItems(a).map((n) => n.title);

  it("guests see only their shared home: no Agents, Settings or folders", () => {
    expect(titles({ ...ACCESS, guest: true, foldersEnabled: false })).toEqual([
      "Go to Shared with you",
    ]);
  });

  it("members see Agents only with the bus, Memory and Decisions only with their flags", () => {
    expect(titles(ACCESS)).toEqual(
      expect.arrayContaining([
        "Go to Agents",
        "Go to Memory",
        "Go to Decisions",
        "Go to Settings",
      ]),
    );
    const off = titles({
      ...ACCESS,
      canUseBus: false,
      memoryEnabled: false,
      decisionsEnabled: false,
    });
    expect(off).not.toContain("Go to Agents");
    expect(off).not.toContain("Go to Memory");
    expect(off).not.toContain("Go to Decisions");
  });

  it("Slides and Design hits obey their flags", () => {
    expect(formatVisible("slides", { ...ACCESS, slidesEnabled: false })).toBe(
      false,
    );
    expect(formatVisible("design", { ...ACCESS, designEnabled: false })).toBe(
      false,
    );
    expect(formatVisible("doc", { ...ACCESS, slidesEnabled: false })).toBe(
      true,
    );
  });

  const H: QuickActionHandlers = {
    newDoc: () => {},
    newSlides: () => {},
    newDesign: () => {},
    newFolder: () => {},
    upload: () => {},
    toggleTheme: () => {},
  };
  const quick = (a: PaletteAccess, h = H) =>
    quickActionItems(a, h).map((q) => q.title);

  it("Quick actions come in the DoR's order, each under its + New menu gate", () => {
    expect(quick(ACCESS)).toEqual([
      "New Doc",
      "New Slides",
      "New Design",
      "New Folder",
      "Upload files",
      "Toggle Light / Dark theme",
    ]);
    expect(quick({ ...ACCESS, docs: "needs_paid" })).not.toContain("New Doc");
    expect(quick({ ...ACCESS, docs: undefined })).not.toContain("New Doc");
    expect(quick({ ...ACCESS, slidesEnabled: false })).not.toContain(
      "New Slides",
    );
    expect(quick({ ...ACCESS, designEnabled: false })).not.toContain(
      "New Design",
    );
    expect(quick({ ...ACCESS, foldersEnabled: false })).not.toContain(
      "New Folder",
    );
    expect(quick({ ...ACCESS, canCreateFolder: false })).not.toContain(
      "New Folder",
    );
    expect(quick(ACCESS, { ...H, newFolder: undefined })).not.toContain(
      "New Folder",
    );
    expect(quick(ACCESS, { ...H, upload: undefined })).not.toContain(
      "Upload files",
    );
  });

  it("a member who may not create artifacts gets only the theme toggle", () => {
    expect(
      quick({ ...ACCESS, canCreateArtifacts: false, canCreateFolder: false }),
    ).toEqual(["Toggle Light / Dark theme"]);
  });
});
