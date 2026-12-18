import {
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { openSyncStateStore } from "@oa/local-sync";
import { R } from "@oa/shared";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  allowedRoot,
  collectFiles,
  type ImportState,
  workspaceFiles,
} from "../src/main/workspace-files.ts";
import {
  deliverDrop,
  type IpcRendererLike,
} from "../src/preload/chrome-bridge.ts";

const origin = "https://workspace.example";
let home: string, folder: string, file: string;
beforeEach(() => {
  home = realpathSync.native(mkdtempSync(join(tmpdir(), "oa-import-")));
  folder = join(home, "Downloads");
  mkdirSync(folder);
  file = join(folder, "Plan.md");
  writeFileSync(file, "Hello");
});
afterEach(() => rmSync(home, { force: true, recursive: true }));

function setup(homePath = home + sep) {
  const store = openSyncStateStore(":memory:");
  const navigate = vi.fn();
  const sync = vi.fn(async () => {});
  let state: ImportState | null = null;
  const request = vi.fn<typeof fetch>();
  const files = workspaceFiles({
    store,
    home: homePath,
    origin: () => origin,
    token: async () => "session",
    generation: () => 0,
    request,
    dialog: {
      showOpenDialog: async () => ({ canceled: false, filePaths: [file] }),
    },
    show: (s) => {
      state = s;
    },
    navigate,
    sync,
    canSync: () => true,
    synced: () => false,
  });
  return {
    files,
    store,
    navigate,
    sync,
    request,
    state: (): ImportState | null => state,
  };
}
const slot = (url = origin + R.upload("slot")) =>
  Response.json({ artifactId: "private", uploadId: "slot", url });
it("never implicitly uploads on Open With and checks identity again after consent", async () => {
  const { files, store, request, state, navigate } = setup();
  try {
    expect(files.openFile("Plan.md")).toBe(false);
    expect(files.openFile(folder)).toBe(false);
    expect(files.openFile(file)).toBe(true);
    expect(state()).toMatchObject({
      stage: "openwith",
      outside: {
        path: "~/Downloads/Plan.md",
        parent: "~/Downloads",
        allowed: true,
        host: "workspace.example",
      },
    });
    expect(request).not.toHaveBeenCalled();
    writeFileSync(file, "A different document");
    await files.action({ action: "copy" });
    expect(state()).toMatchObject({
      stage: "errors",
      rows: [{ status: "Failed" }],
    });
    expect(request).not.toHaveBeenCalled();
    expect(navigate).not.toHaveBeenCalled();
    await files.action({ action: "cancel" });
    expect(files.openFile(file)).toBe(true);
    request
      .mockResolvedValueOnce(slot())
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(Response.json({ id: "private" }));
    await files.action({ action: "copy" });
    expect(navigate).toHaveBeenCalledWith("/a/private");
    expect(state()).toBeNull();
    expect(readFileSync(file, "utf8")).toBe("A different document");
  } finally {
    store.close();
  }
});
it("disables Home through OS aliases and trailing separators", () => {
  const alias =
    process.platform === "darwin"
      ? home.replace(/^\/private\/var\//, "/var/")
      : home;
  const { files, store, state } = setup(alias + sep);
  try {
    const path = join(home, "Home.md");
    writeFileSync(path, "home");
    expect(files.openFile(path)).toBe(true);
    expect(state()?.outside).toMatchObject({
      parent: "~ (Home folder)",
      path: "~/Home.md",
      allowed: false,
    });
    expect(allowedRoot(home, alias + sep)).toBe(false);
    expect(allowedRoot(home, folder)).toBe(false);
    const nested = join(home, "AppData", "Local", "Temp", "user");
    mkdirSync(join(nested, "Docs"), { recursive: true });
    expect(allowedRoot(join(nested, "Docs"), nested)).toBe(true);
    expect(allowedRoot(join(nested, "Docs"), home)).toBe(false);
  } finally {
    store.close();
  }
});
it("only starts one parent sync for concurrent requests", async () => {
  const { files, store, state, sync } = setup();
  try {
    expect(files.openFile(file)).toBe(true);
    await Promise.all([
      files.action({ action: "sync" }),
      files.action({ action: "sync" }),
    ]);
    expect(sync).toHaveBeenCalledExactlyOnceWith(folder);
    expect(state()).toBeNull();
  } finally {
    store.close();
  }
});
it("rejects links, unsafe paths, oversized files and unsupported formats", async () => {
  expect(allowedRoot(home, home)).toBe(false);
  const paths = [
    `${file}.pptx`,
    `${file}.md`,
    `${file}.pdf`,
    `${file}.hard.md`,
  ];
  for (const path of paths.slice(0, 3)) writeFileSync(path, "x");
  truncateSync(paths[1] as string, 2 * 1024 * 1024 + 1);
  truncateSync(paths[2] as string, 25 * 1024 * 1024 + 1);
  linkSync(file, paths[3] as string);
  if (process.platform !== "win32") {
    const link = join(folder, "link.md");
    symlinkSync(file, link);
    paths.push(link);
    const dir = join(home, "alias");
    symlinkSync(folder, dir);
    paths.push(join(dir, "Plan.md"));
  }
  const rows = await collectFiles([...paths, "relative.md", home], home);
  expect(rows.every((e) => e.row.status === "Skipped")).toBe(true);
  expect(rows[1]?.row.error).toContain("2 MB");
  expect(rows[2]?.row.error).toContain("25 MB");
});
it("checks destinations, restricts upload URLs and retries one private copy without forwarding bearer credentials", async () => {
  const { files, store, request, state } = setup();
  try {
    request
      .mockResolvedValueOnce(
        Response.json({ items: [{ id: "f1", name: "Team" }] }),
      )
      .mockResolvedValueOnce(slot("https://elsewhere.example/upload/slot"));
    await files.action({ action: "import" });
    await files.action({ action: "pick-files", folder: "bogus" });
    expect(request).toHaveBeenCalledTimes(1);
    await files.action({ action: "choose", folder: "f1" });
    await files.drop([file]);
    expect(state()).toMatchObject({
      stage: "errors",
      destination: "Team",
      rows: [{ status: "Failed" }],
    });
    expect(request).toHaveBeenCalledTimes(2);
    request
      .mockResolvedValueOnce(slot())
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(Response.json({ id: "private" }));
    await files.action({ action: "retry", index: 0 });
    expect(state()?.stage).toBe("done");
    const put = request.mock.calls[3];
    expect(put?.[0]).toBe(origin + R.upload("slot"));
    expect(put?.[1]).toMatchObject({ method: "PUT", redirect: "error" });
    expect(new Headers(put?.[1]?.headers).has("authorization")).toBe(false);
    const post = request.mock.calls[4]?.[1];
    expect(JSON.parse(String(post?.body))).toMatchObject({
      folderId: "f1",
      visibility: "private",
      entry: "Plan.md",
    });
    expect(String(post?.body)).not.toContain(home);
  } finally {
    store.close();
  }
});
it("cancels work on sign out even when a pending HTTP reply succeeds", async () => {
  const { files, store, request, state } = setup();
  try {
    files.openFile(file);
    request.mockImplementationOnce(async () => {
      files.reset();
      return slot();
    });
    await files.action({ action: "copy" });
    expect(request).toHaveBeenCalledTimes(1);
    expect(state()).toBeNull();
  } finally {
    store.close();
  }
});
it("only accepts native drops and delegates path resolution to the isolated preload", () => {
  const invoke = vi.fn().mockResolvedValue(undefined);
  const ipc = { invoke } as unknown as IpcRendererLike;
  const event = {
    preventDefault: vi.fn(),
    isTrusted: false,
    dataTransfer: { files: [{}, {}] },
  };
  const resolve = vi.fn().mockReturnValueOnce(file).mockReturnValue("");
  deliverDrop(ipc, event as unknown as DragEvent, resolve);
  expect(resolve).not.toHaveBeenCalled();
  event.isTrusted = true;
  deliverDrop(ipc, event as unknown as DragEvent, resolve);
  expect(invoke).toHaveBeenCalledExactlyOnceWith("app:drop", { paths: [file] });
});
