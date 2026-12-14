import { createHash } from "node:crypto";
import { constants, lstatSync, realpathSync } from "node:fs";
import { open, opendir } from "node:fs/promises";
import { homedir } from "node:os";
import {
  basename,
  dirname,
  isAbsolute,
  join,
  normalize,
  parse,
  relative,
  sep,
} from "node:path";
import type { WorkspaceAction } from "@oa/desktop-core";
import {
  assertContainedLocalFile,
  describeSkip,
  LocalSafetyError,
  type SyncStateStore,
} from "@oa/local-sync";
import { contentTypeFor, inferFormat, R } from "@oa/shared";
import { z } from "zod";
import type { OpenDialogAdapter } from "./ipc-router.ts";

const id = z.string().regex(/^[\w-]{1,128}$/);
const filesLimit = 500;
type Row = {
  name: string;
  status: "Queued" | "Uploading..." | "Uploaded" | "Skipped" | "Failed";
  error?: string;
};
type Entry = { path: string; row: Row; identity?: string };
export interface ImportState {
  stage: "picker" | "progress" | "errors" | "done" | "openwith";
  folders: { id: string; name: string }[];
  destination: string;
  rows: (Row & { slot: number })[];
  outside?: {
    syncAvailable: boolean;
    path: string;
    parent: string;
    allowed: boolean;
    host: string;
  };
}
function localPath(input: string) {
  if (
    !isAbsolute(input) ||
    input.split(sep).some((part) => part.startsWith(".")) ||
    input !== normalize(input) ||
    input.startsWith("\\\\") ||
    input.startsWith("//") ||
    input.slice(parse(input).root.length).includes(":")
  )
    throw new Error();
  // Accept the OS's canonical temporary directory on macOS, never user symlinks.
  let path = input;
  if (process.platform === "darwin")
    path = path.replace(/^\/(tmp|var)\//, "/private/$1/");
  // Native realpath expands Windows 8.3 names. Check every component
  // before resolving so accepting that expansion never authorizes a link.
  const root = parse(path).root;
  let part = root;
  for (const name of path.slice(root.length).split(sep)) {
    part = join(part, name);
    if (lstatSync(part).isSymbolicLink()) throw new Error();
  }
  const real = realpathSync.native(path);
  if (real.split(sep).some((p) => p.startsWith("."))) throw new Error();
  return real;
}
function within(rel: string) {
  return rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}
function displayPath(home: string, path: string) {
  const rel = relative(home, path);
  if (!rel) return "~ (Home folder)";
  return within(rel) ? `~/${rel.split(sep).join("/")}` : path;
}
export function allowedRoot(input: string, home = homedir()) {
  try {
    const path = localPath(input);
    if (!lstatSync(path).isDirectory() || dirname(path) === path) return false;
    const canonicalHome = realpathSync.native(home);
    if (within(relative(path, canonicalHome))) return false;
    const rel = relative(canonicalHome, path);
    // A managed home may itself live under AppData or Library.
    return (
      !(within(rel) ? rel : path)
        .split(sep)
        .some(
          (p) =>
            p.startsWith(".") ||
            /^(windows|program files( \(x86\))?|programdata|appdata|library|system|applications|node_modules)$/i.test(
              p,
            ),
        ) &&
      !/^\/(etc|usr|bin|boot|dev|proc|root|sys|sbin|private\/etc)(\/|$)/.test(
        path,
      )
    );
  } catch {
    return false;
  }
}
function inspect(input: string) {
  const path = localPath(input);
  const name = basename(path);
  const info = assertContainedLocalFile(dirname(path), name, {
    maxDocBytes: 2 * 1024 * 1024,
  });
  if (!inferFormat(name) || info.kind === "docx")
    throw new LocalSafetyError("unsupported_ext", "Unsupported format");
  const st = lstatSync(path);
  return {
    path,
    name,
    size: info.sizeBytes,
    identity: [st.dev, st.ino, st.size, st.mtimeMs, st.ctimeMs].join(":"),
  };
}
export async function collectFiles(paths: readonly string[], home = homedir()) {
  const entries: Entry[] = [];
  let visited = 0;
  async function visit(input: string, depth: number) {
    const row: Row = { name: basename(input), status: "Queued" };
    try {
      const path = localPath(input);
      if (lstatSync(path).isDirectory()) {
        if (depth > 16 || !allowedRoot(path, home)) throw new Error();
        const dir = await opendir(path);
        for await (const child of dir) {
          if (entries.length >= filesLimit || ++visited > 2000) break;
          await visit(join(path, child.name), depth + 1);
        }
        return;
      }
      const file = inspect(path);
      entries.push({ path, identity: file.identity, row });
    } catch (error) {
      row.status = "Skipped";
      row.error =
        error instanceof LocalSafetyError
          ? error.reason === "oversized"
            ? /\.m(?:d|arkdown)$/i.test(input)
              ? "Exceeds 2 MB Markdown limit"
              : "Exceeds 25 MB file limit"
            : describeSkip({ relPath: row.name, reason: error.reason }).replace(
                "to sync",
                "to import",
              )
          : "This file or folder can’t be read safely.";
      entries.push({ path: input, row });
    }
  }
  for (const path of paths) {
    if (entries.length >= filesLimit || visited > 2000) break;
    await visit(path, 0);
  }
  if (!entries.length || entries.length >= filesLimit || visited > 2000)
    entries.push({
      path: "",
      row: {
        name: "Folder",
        status: "Skipped",
        error: entries.length
          ? "Selection limit reached. Import smaller batches."
          : "No files found.",
      },
    });
  return entries;
}

async function readEntry(entry: Entry) {
  const file = inspect(entry.path);
  if (file.identity !== entry.identity) throw new Error();
  const fd = await open(
    file.path,
    constants.O_RDONLY |
      (constants.O_NONBLOCK ?? 0) |
      (constants.O_NOFOLLOW ?? 0),
  );
  try {
    const st = await fd.stat();
    if (
      !st.isFile() ||
      st.nlink !== 1 ||
      [st.dev, st.ino, st.size, st.mtimeMs, st.ctimeMs].join(":") !==
        entry.identity ||
      localPath(file.path) !== file.path
    )
      throw new Error();
    const bytes = Buffer.alloc(file.size);
    for (let offset = 0; offset < bytes.length; ) {
      const { bytesRead } = await fd.read(
        bytes,
        offset,
        bytes.length - offset,
        offset,
      );
      if (!bytesRead) throw new Error();
      offset += bytesRead;
    }
    if (inspect(file.path).identity !== entry.identity) throw new Error();
    return bytes;
  } finally {
    await fd.close();
  }
}

interface Host {
  origin(): string | null;
  token(): Promise<string | null>;
  generation(): number;
  request: typeof fetch;
  dialog: OpenDialogAdapter;
  store: SyncStateStore;
  home?: string;
  show(state: ImportState | null): void;
  navigate(path: string): void;
  sync(path: string): Promise<void>;
  canSync(): boolean;
  synced(id: string): boolean;
}
export function workspaceFiles(host: Host) {
  let state: ImportState | undefined;
  let entries: Entry[] = [];
  let outside: ReturnType<typeof inspect> | undefined;
  let folder = "";
  let hidden = false;
  let busy = false;
  let stop = false;
  let batch = new AbortController();
  function reset() {
    batch.abort();
    batch = new AbortController();
    hidden = false;
    entries = [];
    outside = undefined;
    folder = "";
    state = undefined;
    busy = false;
    stop = false;
    host.show(null);
  }
  function display() {
    if (state && !hidden)
      host.show({
        ...state,
        rows: entries.map((e, slot) => ({ ...e.row, slot })),
      });
  }
  async function session() {
    const origin = host.origin();
    const generation = host.generation();
    const current = batch;
    if (!origin) throw new Error();
    const token = await host.token();
    function check() {
      if (
        !token ||
        current !== batch ||
        origin !== host.origin() ||
        generation !== host.generation()
      )
        throw new Error();
    }
    check();
    const signal = () =>
      AbortSignal.any([current.signal, AbortSignal.timeout(30000)]);
    async function api(path: string, body?: object) {
      check();
      const res = await host.request(origin + path, {
        method: body ? "POST" : "GET",
        redirect: "error",
        signal: signal(),
        headers: {
          Authorization: `Bearer ${token}`,
          ...(body ? { "Content-Type": "application/json" } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
      });
      if (!res.ok) throw new Error();
      const data: unknown = await res.json();
      check();
      return data;
    }
    return { origin, api, check, signal };
  }
  async function search(query: string) {
    const { api } = await session();
    const data = await api(
      `${R.search}?${new URLSearchParams({ q: query, limit: "8" })}`,
    );
    return z
      .object({
        items: z.array(
          z.object({
            id,
            title: z.string(),
            currentVersion: z.number().optional(),
            folder: z.object({ name: z.string() }).nullish(),
          }),
        ),
      })
      .parse(data)
      .items.slice(0, 8)
      .map((hit) => ({
        id: `artifact:${hit.id}`,
        title: hit.title.slice(0, 256),
        kind: "artifact",
        subtitle:
          hit.folder?.name || (hit.currentVersion ? undefined : "Library"),
        version: hit.currentVersion ?? undefined,
        badge: host.synced(hit.id) ? "Synced" : undefined,
      }));
  }
  async function upload(entry: Entry) {
    const { origin, api, check, signal } = await session();
    const bytes = await readEntry(entry);
    const path = entry.row.name;
    const contentType = contentTypeFor(path);
    const slot = z
      .object({ artifactId: id, uploadId: id, url: z.string() })
      .parse(
        await api(R.uploads, {
          path,
          contentType,
          size: bytes.length,
          sha256: createHash("sha256").update(bytes).digest("hex"),
        }),
      );
    const put = new URL(slot.url);
    if (
      put.origin !== origin ||
      put.username ||
      put.password ||
      put.pathname !== R.upload(slot.uploadId)
    )
      throw new Error();
    const response = await host.request(put.href, {
      method: "PUT",
      redirect: "error",
      signal: signal(),
      headers: { "Content-Type": contentType },
      body: new Uint8Array(bytes),
    });
    if (!response.ok) throw new Error();
    check();
    const result = z.object({ id }).parse(
      await api(R.artifacts, {
        id: slot.artifactId,
        title: path.replace(/\.(md|markdown)$/i, ""),
        visibility: "private",
        folderId: folder || undefined,
        format: inferFormat(path),
        entry: path,
        files: { [path]: { uploadId: slot.uploadId } },
      }),
    );
    if (result.id !== slot.artifactId) throw new Error();
    return result.id;
  }
  async function run(paths?: readonly string[]) {
    if (!state || busy) return;
    const current = batch;
    busy = true;
    stop = false;
    state.stage = "progress";
    display();
    try {
      if (paths) {
        const selection = await collectFiles(paths, host.home);
        if (batch !== current) return;
        entries = selection;
      }
      for (const entry of entries) {
        if (current !== batch) return;
        if (entry.row.status !== "Queued") continue;
        if (stop) {
          entry.row.status = "Failed";
          entry.row.error = "Cancelled";
          continue;
        }
        entry.row.status = "Uploading...";
        display();
        let artifact: string;
        try {
          artifact = await upload(entry);
        } catch {
          entry.row.status = "Failed";
          entry.row.error = "Upload failed. Check your connection.";
          continue;
        }
        if (batch !== current) return;
        entry.row.status = "Uploaded";
        if (outside) {
          reset();
          host.navigate(`/a/${artifact}`);
          return;
        }
      }
      if (batch !== current) return;
      hidden = false;
      state.stage = entries.some((e) => e.row.status !== "Uploaded")
        ? "errors"
        : "done";
      display();
    } finally {
      if (current === batch) busy = false;
    }
  }
  function openFile(input: string) {
    const origin = host.origin();
    if (!origin || busy || state) return false;
    try {
      const file = inspect(input);
      for (const record of host.store.listFolders(origin)) {
        let root: string;
        try {
          root = localPath(record.rootPath);
        } catch {
          continue;
        }
        const rel = relative(root, file.path);
        if (!rel || !within(rel)) continue;
        const tracked = host.store.getFile(
          record.instanceOrigin,
          record.folderId,
          rel.split(sep).join("/"),
        );
        if (tracked?.artifactId && id.safeParse(tracked.artifactId).success) {
          host.navigate(`/a/${tracked.artifactId}`);
        } else host.navigate(`folder:${record.folderId}`);
        return true;
      }
      const home = realpathSync.native(host.home ?? homedir());
      outside = file;
      const parent = dirname(file.path);
      state = {
        stage: "openwith",
        folders: [],
        destination: "Library",
        rows: [],
        outside: {
          path: displayPath(home, file.path),
          parent: displayPath(home, parent),
          host: new URL(origin).host,
          syncAvailable: host.canSync(),
          allowed: host.canSync() && allowedRoot(parent, host.home),
        },
      };
      display();
      return true;
    } catch {
      return false;
    }
  }
  async function action(req: WorkspaceAction, drop?: string[]) {
    if (!host.origin()) return;
    if (req.action === "search") return search(req.query);
    if (req.action === "stop") {
      stop = true;
      return;
    }
    if (busy) {
      if (req.action === "hide") {
        hidden = true;
        host.show(null);
      }
      if (req.action === "import") {
        hidden = false;
        display();
      }
      return;
    }
    if (req.action === "cancel") {
      reset();
      return;
    }
    if (req.action === "import") {
      reset();
      state = {
        stage: "picker",
        folders: [],
        destination: "Library",
        rows: [],
      };
      display();
      const active = state;
      try {
        const { api } = await session();
        const data = await api(`${R.folders}?limit=100`);
        if (active === state && active.stage === "picker") {
          state.folders = z
            .object({ items: z.array(z.object({ id, name: z.string() })) })
            .parse(data).items;
          display();
        }
      } catch {
        /* Library root remains available. */
      }
      return;
    }
    if (!state) return;
    if (req.action === "destination") {
      const url = folder ? `/f/${folder}` : "/";
      reset();
      host.navigate(url);
      return;
    }
    if (req.action === "retry") {
      const row = entries[req.index]?.row;
      if (row?.status !== "Failed") return;
      row.status = "Queued";
      delete row.error;
      return run();
    }
    if (outside && state.stage === "openwith") {
      if (req.action === "sync") {
        const parent = dirname(outside.path);
        if (
          !host.canSync() ||
          !allowedRoot(parent, host.home) ||
          inspect(outside.path).identity !== outside.identity
        )
          throw new Error();
        busy = true;
        const current = batch;
        try {
          await host.sync(parent);
          if (current === batch) reset();
        } finally {
          if (current === batch) busy = false;
        }
        return;
      }
      if (req.action === "copy") {
        entries = [
          { ...outside, row: { name: outside.name, status: "Queued" } },
        ];
        return run();
      }
    }
    if (
      state.stage !== "picker" ||
      (req.action !== "pick-files" &&
        req.action !== "pick-folder" &&
        req.action !== "choose")
    )
      return;
    const chosen = state.folders.find((f) => f.id === req.folder);
    if (req.folder && !chosen) return;
    if (req.action === "choose") {
      folder = req.folder;
      return;
    }
    const active = state;
    const paths =
      drop ??
      (await host.dialog
        .showOpenDialog({
          title: "Import into Open Artifacts",
          properties:
            req.action === "pick-folder"
              ? ["openDirectory"]
              : ["openFile", "multiSelections"],
        })
        .then((r) => (r.canceled ? [] : r.filePaths)));
    if (
      state !== active ||
      state.stage !== "picker" ||
      !paths?.length ||
      !host.origin()
    )
      return;
    folder = chosen?.id ?? "";
    state.destination = chosen?.name ?? "Library";
    return run(paths);
  }
  return {
    reset,
    action,
    openFile,
    drop: (paths: string[]) => action({ action: "pick-files", folder }, paths),
  };
}
