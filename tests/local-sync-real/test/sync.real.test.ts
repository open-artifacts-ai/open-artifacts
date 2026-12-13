// The sync loop against the real server (#4270, G64): the real engine, state
// store, watcher and HTTP client on a temp folder, and apps/server under
// `wrangler dev`. Every check of what the server holds goes through its REST
// API as a second client, never through the engine's own bookkeeping.
import { unlinkSync } from "node:fs";
import { join } from "node:path";
import { type RemoteSyncClient, VersionConflictError } from "@oa/local-sync";
import { LIMITS } from "@oa/shared";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  type Account,
  EXTERNAL,
  type FaultProxy,
  newAccount,
  type OpenFolderOptions,
  openFolder,
  pdfBytes,
  pngBytes,
  type SyncedFolder,
  sha256,
  startFaultProxy,
  Web,
} from "./harness.ts";
import { type RealServer, startRealServer } from "./server.ts";

const opened: SyncedFolder[] = [];
const proxies: FaultProxy[] = [];
/** Artifact ids per scenario, printed at the end: what to open for Version history on a staging run. */
const proof: Array<{ scenario: string; title: string; url: string }> = [];

function open(opts: OpenFolderOptions): SyncedFolder {
  const folder = openFolder(opts);
  opened.push(folder);
  return folder;
}

function close(folder: SyncedFolder): void {
  folder.shutdown();
  opened.splice(opened.indexOf(folder), 1);
}

/** Starts live sync and requires the first pass to end synced. */
async function startSynced(folder: SyncedFolder): Promise<void> {
  const snap = await folder.engine.startFolder(folder.folderId);
  expect(snap.errorMessage).toBeUndefined();
  expect(snap.status).toBe("synced");
}

function note(scenario: string, account: Account, title: string, id: string) {
  proof.push({ scenario, title, url: `${account.origin}/a/${id}` });
}

afterEach(async () => {
  for (const folder of opened.splice(0)) folder.shutdown();
  for (const proxy of proxies.splice(0)) await proxy.close();
});

// A second server, for the one scenario that stops it. It starts booting with
// the file, so it is up by the time that scenario runs.
let booting: Promise<RealServer> | undefined;
function ownServer(): Promise<RealServer> {
  booting ??= startRealServer();
  return booting;
}
beforeAll(() => {
  if (!EXTERNAL) ownServer().catch(() => {});
});
afterAll(async () => {
  const server = await booting?.catch(() => undefined);
  await server?.stop();
});

afterAll(() => {
  if (proof.length > 0) {
    console.info(
      `[local-sync-real] artifacts\n${proof.map((p) => `  ${p.scenario}: ${p.title} ${p.url}`).join("\n")}`,
    );
  }
});

describe("first sync of a folder", () => {
  it("uploads mixed files, a PDF over 128 KB among them, and the server holds the same bytes", async () => {
    const account = await newAccount("upload");
    const web = new Web(account);
    const folder = open({ account });

    const pdf = pdfBytes(300 * 1024);
    const longText = `${"A line of plain text that repeats.\n".repeat(5_000)}end\n`;
    expect(pdf.byteLength).toBeGreaterThan(LIMITS.inlineBytes);
    expect(Buffer.byteLength(longText)).toBeGreaterThan(LIMITS.inlineBytes);
    const files: Record<string, string | Uint8Array> = {
      "notes.md": "# Notes\n\nFirst draft.\n",
      "page.html": "<!doctype html><title>Page</title><h1>Hello</h1>\n",
      "data.json": '{"rows":[1,2,3]}\n',
      "table.csv": "name,qty\nwidget,3\n",
      "readme.txt": "Plain text.\n",
      "pixel.png": pngBytes(),
      "report.pdf": pdf,
      "long.txt": longText,
      "logo.svg":
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 8 8"><rect width="8" height="8"/></svg>\n',
      "plans/q4 plan.md": "# Q4\n\nNested, with a space in its name.\n",
    };
    for (const [relPath, content] of Object.entries(files))
      folder.write(relPath, content);
    // Never uploaded: a secret, an editor's temp file, an unsupported type.
    folder.write(".env", "SECRET=1\n");
    folder.write("draft.tmp", "half written");
    folder.write("archive.zip", "PK");

    await startSynced(folder);

    const snap = folder.engine.getSnapshot(folder.folderId);
    expect(snap?.syncedCount).toBe(Object.keys(files).length);
    expect(snap?.pendingCount).toBe(0);
    expect(snap?.skippedFiles.map((s) => s.relPath).sort()).toEqual([
      ".env",
      "archive.zip",
      "draft.tmp",
    ]);

    const remote = await web.list();
    expect(remote.map((a) => a.title).sort()).toEqual(
      Object.keys(files).sort(),
    );
    for (const [relPath, content] of Object.entries(files)) {
      const artifact = remote.find((a) => a.title === relPath);
      if (!artifact) throw new Error(`no artifact for ${relPath}`);
      expect(artifact.currentVersion, relPath).toBe(1);
      expect(artifact.deletedAt, relPath).toBeNull();
      expect(sha256(await web.bytes(artifact.id)), relPath).toBe(
        sha256(content),
      );
      expect(folder.file(relPath), relPath).toMatchObject({
        artifactId: artifact.id,
        baseVersion: 1,
        syncState: "synced",
      });
      note("upload", account, relPath, artifact.id);
    }
    const formats = Object.fromEntries(remote.map((a) => [a.title, a.format]));
    expect(formats).toMatchObject({
      "page.html": "html",
      "pixel.png": "image",
      "report.pdf": "pdf",
      "data.json": "code",
      "logo.svg": "image",
      "notes.md": "markdown",
    });
  });

  it("uploads nothing twice: a second pass over an unchanged folder publishes no version", async () => {
    const account = await newAccount("idempotent");
    const web = new Web(account);
    const folder = open({ account });
    folder.write("notes.md", "# Notes\n");
    folder.write("report.pdf", pdfBytes(200 * 1024));
    await startSynced(folder);

    const again = await folder.engine.syncNow(folder.folderId);
    expect(again.status).toBe("synced");

    const remote = await web.list();
    expect(remote).toHaveLength(2);
    for (const artifact of remote)
      expect(await web.versions(artifact.id)).toHaveLength(1);
  });

  it("syncs a folder larger than one page of the server's listing, and keeps every file", async () => {
    const account = await newAccount("pages");
    const web = new Web(account);
    const folder = open({ account, engine: { remotePollIntervalMs: 0 } });
    // The client lists 100 at a time: 105 files need a second page.
    const names = Array.from(
      { length: 105 },
      (_, i) => `items/item-${String(i).padStart(3, "0")}.txt`,
    );
    for (const name of names) folder.write(name, `${name}\n`);
    await startSynced(folder);

    // A second pass reads the whole listing back. A file missing from it
    // would be taken for deleted on the web and removed from disk.
    const again = await folder.engine.syncNow(folder.folderId);
    expect(again.status).toBe("synced");
    expect(again.syncedCount).toBe(names.length);
    expect(folder.tree()).toEqual(names);
    const remote = await web.list();
    expect(remote.map((a) => a.title).sort()).toEqual(names);
    expect(remote.every((a) => a.currentVersion === 1)).toBe(true);
  });

  it("keeps to its server folder when it is bound to one", async () => {
    const owner = await newAccount("bound");
    const web = new Web(owner);
    const serverFolder =
      owner.remoteFolderId ?? (await web.createFolder("Bound folder")).id;
    const account: Account = { ...owner, remoteFolderId: serverFolder };
    const inFolder = new Web(account);
    // A page of the same account that lives outside the folder.
    const outside = await new Web({ ...owner, remoteFolderId: null }).create({
      title: "outside.md",
      format: "markdown",
      content: "# Outside the folder\n",
    });
    const folder = open({ account });
    folder.write("inside.md", "# Inside\n");
    await startSynced(folder);

    const made = await inFolder.create({
      title: "from-web.html",
      format: "html",
      content: "<h1>Made in the folder</h1>\n",
    });
    await folder.until("from-web.html on disk", () =>
      folder.exists("from-web.html"),
    );

    expect(folder.tree()).toEqual(["from-web.html", "inside.md"]);
    const listed = await inFolder.list();
    expect(listed.map((a) => a.title).sort()).toEqual([
      "from-web.html",
      "inside.md",
    ]);
    expect(listed.some((a) => a.id === made.id)).toBe(true);
    expect(listed.some((a) => a.id === outside.id)).toBe(false);
  });
});

describe("an edit on disk", () => {
  it("becomes version 2 of the same artifact, with version 1 kept in history", async () => {
    const account = await newAccount("disk-edit");
    const web = new Web(account);
    // No remote poll: only the folder watcher can start the next pass.
    const folder = open({ account, engine: { remotePollIntervalMs: 0 } });
    const pdfV1 = pdfBytes(200 * 1024);
    const pdfV2 = pdfBytes(220 * 1024);
    folder.write("notes.md", "# Notes\n\nFirst draft.\n");
    folder.write("report.pdf", pdfV1);
    await startSynced(folder);
    const notes = await web.byTitle("notes.md");
    const report = await web.byTitle("report.pdf");

    folder.write("notes.md", "# Notes\n\nSecond draft, typed on disk.\n");
    await folder.until(
      "notes.md at version 2",
      () => folder.file("notes.md")?.baseVersion === 2,
    );
    folder.write("report.pdf", pdfV2);
    await folder.until(
      "report.pdf at version 2",
      () => folder.file("report.pdf")?.baseVersion === 2,
    );

    const notesHistory = await web.versions(notes.id);
    expect(notesHistory.map((v) => v.version)).toEqual([2, 1]);
    expect(await web.text(notes.id, 2)).toBe(
      "# Notes\n\nSecond draft, typed on disk.\n",
    );
    expect(await web.text(notes.id, 1)).toBe("# Notes\n\nFirst draft.\n");

    const reportHistory = await web.versions(report.id);
    expect(reportHistory.map((v) => v.version)).toEqual([2, 1]);
    expect(sha256(await web.bytes(report.id, 2))).toBe(sha256(pdfV2));
    expect(sha256(await web.bytes(report.id, 1))).toBe(sha256(pdfV1));

    // Still two artifacts: an edit never makes a new page.
    expect(await web.list()).toHaveLength(2);
    note("disk edit", account, "notes.md", notes.id);
    note("disk edit", account, "report.pdf", report.id);
  });

  it("is picked up for a new file dropped into the folder", async () => {
    const account = await newAccount("disk-new");
    const web = new Web(account);
    const folder = open({ account, engine: { remotePollIntervalMs: 0 } });
    folder.write("notes.md", "# Notes\n");
    await startSynced(folder);

    folder.write("added.html", "<h1>Added later</h1>\n");
    await folder.until(
      "added.html uploaded",
      () => folder.file("added.html")?.syncState === "synced",
    );

    const added = await web.byTitle("added.html");
    expect(await web.text(added.id)).toBe("<h1>Added later</h1>\n");
  });
});

describe("an edit on the web", () => {
  it("reaches the file on disk on the engine's own poll, and is not echoed back", async () => {
    const account = await newAccount("web-edit");
    const web = new Web(account);
    const folder = open({ account });
    folder.write("page.html", "<h1>From disk</h1>\n");
    folder.write("notes.md", "# Notes\n\nFrom disk.\n");
    await startSynced(folder);
    const page = await web.byTitle("page.html");
    const notes = await web.byTitle("notes.md");

    await web.publishVersion(page.id, {
      title: "page.html",
      format: "html",
      content: "<h1>Edited on the web</h1>\n",
    });
    await web.publishVersion(notes.id, {
      title: "notes.md",
      format: "markdown",
      content: "# Notes\n\nEdited on the web.\n",
    });

    await folder.until(
      "the web edits on disk",
      () =>
        folder.read("page.html") === "<h1>Edited on the web</h1>\n" &&
        folder.read("notes.md") === "# Notes\n\nEdited on the web.\n",
    );
    expect(folder.file("page.html")).toMatchObject({
      artifactId: page.id,
      baseVersion: 2,
      syncState: "synced",
    });

    // One more full pass, then the history: the pull did not come back as version 3.
    await folder.nextSnapshot("another pass", (s) => s.status === "synced");
    expect((await web.versions(page.id)).map((v) => v.version)).toEqual([2, 1]);
    expect((await web.versions(notes.id)).map((v) => v.version)).toEqual([
      2, 1,
    ]);
    note("web edit", account, "page.html", page.id);
  });

  it("brings a page made on the web into the folder", async () => {
    const account = await newAccount("web-new");
    const web = new Web(account);
    const folder = open({ account });
    folder.write("notes.md", "# Notes\n");
    await startSynced(folder);

    const made = await web.create({
      title: "from-web.md",
      format: "markdown",
      content: "# Made on the web\n",
    });

    await folder.until("from-web.md on disk", () =>
      folder.exists("from-web.md"),
    );
    expect(folder.read("from-web.md")).toBe("# Made on the web\n");
    expect(folder.file("from-web.md")).toMatchObject({
      artifactId: made.id,
      baseVersion: 1,
      syncState: "synced",
    });
  });
});

describe("a server that is temporarily unavailable", () => {
  it("queues the edit while the server answers 503 and publishes it once it recovers", async () => {
    const account = await newAccount("503");
    const web = new Web(account);
    const proxy = await startFaultProxy(account.origin);
    proxies.push(proxy);
    const folder = open({ account, origin: proxy.origin });
    folder.write("notes.md", "# Notes\n\nBefore the outage.\n");
    await startSynced(folder);
    const notes = await web.byTitle("notes.md");
    expect(proxy.forwarded).toBeGreaterThan(0);

    const offline = folder.nextSnapshot(
      "an offline snapshot",
      (s) => s.status === "offline",
    );
    proxy.failing = true;
    folder.write("notes.md", "# Notes\n\nTyped during the outage.\n");
    const snap = await offline;
    expect(snap.errorMessage).toContain("503");
    expect(proxy.refused).toBeGreaterThan(0);
    await folder.until(
      "the edit queued",
      () => folder.file("notes.md")?.syncState === "offline",
    );
    // The edit is on disk and nowhere else.
    expect(await web.versions(notes.id)).toHaveLength(1);

    proxy.failing = false;
    await folder.until(
      "the queued edit published",
      () => folder.file("notes.md")?.baseVersion === 2,
    );
    expect(folder.engine.getSnapshot(folder.folderId)?.status).toBe("synced");
    expect(await web.text(notes.id, 2)).toBe(
      "# Notes\n\nTyped during the outage.\n",
    );
    expect((await web.versions(notes.id)).map((v) => v.version)).toEqual([
      2, 1,
    ]);
    note("503 recovery", account, "notes.md", notes.id);
  });
});

// Needs a server this suite may stop: never an install somebody else runs.
describe.skipIf(EXTERNAL)("a server that goes away", () => {
  it("goes offline when the server stops, and publishes the edit when it is back", async () => {
    const server = await ownServer();
    const account = await newAccount("outage", server.origin);
    const web = new Web(account);
    const folder = open({ account });
    folder.write("notes.md", "# Notes\n\nBefore the server stopped.\n");
    await startSynced(folder);
    const notes = await web.byTitle("notes.md");

    const offline = folder.nextSnapshot(
      "an offline snapshot",
      (s) => s.status === "offline",
    );
    await server.stop();
    await offline;
    folder.write("notes.md", "# Notes\n\nTyped while it was down.\n");
    await folder.until(
      "the edit queued",
      () => folder.file("notes.md")?.syncState === "offline",
    );

    await server.start();
    await folder.until(
      "the queued edit published",
      () => folder.file("notes.md")?.baseVersion === 2,
    );
    expect(await web.text(notes.id, 2)).toBe(
      "# Notes\n\nTyped while it was down.\n",
    );
  });
});

describe("a file changed on both sides", () => {
  it("keeps the local bytes in a conflict copy and takes the web version", async () => {
    const account = await newAccount("conflict");
    const web = new Web(account);
    const folder = open({ account });
    folder.write("data.json", '{"v":"base"}\n');
    await startSynced(folder);
    const data = await web.byTitle("data.json");

    // Both sides change while sync is paused.
    folder.engine.pauseFolder(folder.folderId);
    folder.write("data.json", '{"v":"local"}\n');
    await web.publishVersion(data.id, {
      title: "data.json",
      format: "code",
      content: '{"v":"web"}\n',
    });

    await folder.engine.resumeFolder(folder.folderId);
    await folder.until("a conflict copy on disk", () =>
      folder.tree().some((p) => p.startsWith("data (conflict ")),
    );

    const copy = folder.tree().find((p) => p.startsWith("data (conflict "));
    expect(copy).toMatch(
      /^data \(conflict \d{4}-\d{2}-\d{2} \d{2}-\d{2}\)\.json$/,
    );
    expect(folder.read(copy as string)).toBe('{"v":"local"}\n');
    expect(folder.read("data.json")).toBe('{"v":"web"}\n');
    expect(folder.file("data.json")).toMatchObject({
      artifactId: data.id,
      baseVersion: 2,
      syncState: "synced",
    });
    // The web version stands: the local bytes were not published over it.
    expect(await web.text(data.id)).toBe('{"v":"web"}\n');
    note("conflict copy", account, "data.json", data.id);
  });

  it("makes the same copy when the server refuses the upload with 409", async () => {
    const account = await newAccount("conflict-409");
    const web = new Web(account);
    let raceOnce: (() => Promise<void>) | null = null;
    const refused: unknown[] = [];
    // The real client, with one web publish placed between its listing and
    // its upload: the engine believes version 1 is current and the server
    // answers 409 version_conflict.
    const wrapRemote = (remote: RemoteSyncClient): RemoteSyncClient => ({
      ...remote,
      publishFile: async (opts) => {
        const race = raceOnce;
        raceOnce = null;
        if (!race || opts.relPath !== "data.json")
          return remote.publishFile(opts);
        await race();
        try {
          return await remote.publishFile(opts);
        } catch (err) {
          refused.push(err);
          throw err;
        }
      },
    });
    const folder = open({
      account,
      wrapRemote,
      engine: { remotePollIntervalMs: 0 },
    });
    folder.write("data.json", '{"v":"base"}\n');
    await startSynced(folder);
    const data = await web.byTitle("data.json");

    raceOnce = async () => {
      await web.publishVersion(data.id, {
        title: "data.json",
        format: "code",
        content: '{"v":"web"}\n',
      });
    };
    folder.write("data.json", '{"v":"local"}\n');
    await folder.until("a conflict copy on disk", () =>
      folder.tree().some((p) => p.startsWith("data (conflict ")),
    );

    // The server's 409 named the version that is current.
    expect(refused).toHaveLength(1);
    expect(refused[0]).toBeInstanceOf(VersionConflictError);
    expect((refused[0] as VersionConflictError).currentVersion).toBe(2);
    const copy = folder.tree().find((p) => p.startsWith("data (conflict "));
    expect(folder.read(copy as string)).toBe('{"v":"local"}\n');
    expect(folder.read("data.json")).toBe('{"v":"web"}\n');
    expect(await web.text(data.id)).toBe('{"v":"web"}\n');
    expect((await web.versions(data.id)).map((v) => v.version)).toEqual([2, 1]);
  });

  it("merges a Markdown file edited in two places and loses neither edit", async () => {
    const account = await newAccount("merge");
    const web = new Web(account);
    const folder = open({ account });
    folder.write(
      "notes.md",
      "# Notes\n\nFirst paragraph.\n\nLast paragraph.\n",
    );
    await startSynced(folder);
    const notes = await web.byTitle("notes.md");

    folder.engine.pauseFolder(folder.folderId);
    folder.write(
      "notes.md",
      "# Notes\n\nFirst paragraph, edited on disk.\n\nLast paragraph.\n",
    );
    await web.publishVersion(notes.id, {
      title: "notes.md",
      format: "markdown",
      content:
        "# Notes\n\nFirst paragraph.\n\nLast paragraph, edited on the web.\n",
    });

    await folder.engine.resumeFolder(folder.folderId);
    await folder.until(
      "the merge published",
      () => folder.file("notes.md")?.baseVersion === 3,
    );

    const merged = folder.read("notes.md");
    expect(merged).toContain("edited on disk");
    expect(merged).toContain("edited on the web");
    expect(await web.text(notes.id, 3)).toBe(merged);
    expect(folder.tree()).toEqual(["notes.md"]);
    note("merge", account, "notes.md", notes.id);
  });
});

describe("pause and resume", () => {
  it("publishes nothing while paused, and the edit as soon as sync resumes", async () => {
    const account = await newAccount("pause");
    const web = new Web(account);
    const folder = open({ account });
    folder.write("notes.md", "# Notes\n\nBefore the pause.\n");
    await startSynced(folder);
    const notes = await web.byTitle("notes.md");

    expect(folder.engine.pauseFolder(folder.folderId).status).toBe("paused");
    // Paused: no watcher on the folder and no timer left to wake the engine.
    expect(folder.live).toEqual({ watchers: 0, timers: 0 });
    folder.write("notes.md", "# Notes\n\nTyped while paused.\n");
    // Even asked outright, a paused folder does not sync.
    expect((await folder.engine.syncNow(folder.folderId)).status).toBe(
      "paused",
    );
    expect(await web.versions(notes.id)).toHaveLength(1);
    expect(folder.live).toEqual({ watchers: 0, timers: 0 });

    const resumed = await folder.engine.resumeFolder(folder.folderId);
    expect(resumed.status).toBe("synced");
    expect(folder.file("notes.md")?.baseVersion).toBe(2);
    expect(await web.text(notes.id, 2)).toBe(
      "# Notes\n\nTyped while paused.\n",
    );
    note("pause and resume", account, "notes.md", notes.id);
  });

  it("stays paused across a restart of the engine", async () => {
    const account = await newAccount("pause-restart");
    const web = new Web(account);
    const first = open({ account });
    first.write("notes.md", "# Notes\n");
    await startSynced(first);
    const notes = await web.byTitle("notes.md");
    first.engine.pauseFolder(first.folderId);
    close(first);

    first.write("notes.md", "# Notes\n\nTyped while the app was closed.\n");
    const second = open({ account, reopen: first });
    expect(second.store.getFolder(second.origin, second.folderId)?.paused).toBe(
      true,
    );
    expect((await second.engine.startFolder(second.folderId)).status).toBe(
      "paused",
    );
    expect(await web.versions(notes.id)).toHaveLength(1);
  });
});

describe("a restart of the engine", () => {
  it("picks up where it left off: edits made on both sides while it was down, and no duplicate pages", async () => {
    const account = await newAccount("restart");
    const web = new Web(account);
    const first = open({ account });
    first.write("notes.md", "# Notes\n\nBefore the restart.\n");
    first.write("page.html", "<h1>Before the restart</h1>\n");
    first.write("report.pdf", pdfBytes(150 * 1024));
    await startSynced(first);
    const before = await web.list();
    const idOf = (title: string) =>
      before.find((a) => a.title === title)?.id as string;
    // Quit: the engine stops and the state DB closes.
    close(first);

    first.write("notes.md", "# Notes\n\nTyped while the app was closed.\n");
    first.write("added.txt", "Made while the app was closed.\n");
    await web.publishVersion(idOf("page.html"), {
      title: "page.html",
      format: "html",
      content: "<h1>Edited on the web meanwhile</h1>\n",
    });

    // Launch: a new store on the same DB file and a new engine.
    const second = open({ account, reopen: first });
    await startSynced(second);

    expect(second.file("notes.md")).toMatchObject({
      artifactId: idOf("notes.md"),
      baseVersion: 2,
    });
    expect(await web.text(idOf("notes.md"), 2)).toBe(
      "# Notes\n\nTyped while the app was closed.\n",
    );
    expect(second.read("page.html")).toBe(
      "<h1>Edited on the web meanwhile</h1>\n",
    );
    const after = await web.list();
    expect(after.map((a) => a.title).sort()).toEqual([
      "added.txt",
      "notes.md",
      "page.html",
      "report.pdf",
    ]);
    // The untouched PDF was not uploaded again.
    expect(await web.versions(idOf("report.pdf"))).toHaveLength(1);
    for (const artifact of before)
      expect(after.find((a) => a.id === artifact.id)?.title).toBe(
        artifact.title,
      );
    note("restart", account, "notes.md", idOf("notes.md"));
  });
});

// What sync does with a delete today. The rule itself is an open decision
// (#4270 G62: ask first, or never delete); this pins the wire, not the rule.
describe("a delete, as sync treats it today", () => {
  it("moves the artifact to Trash when its file is deleted on disk", async () => {
    const account = await newAccount("delete-local");
    const web = new Web(account);
    const folder = open({ account, engine: { remotePollIntervalMs: 0 } });
    folder.write("keep.md", "# Keep\n");
    folder.write("drop.md", "# Drop\n");
    await startSynced(folder);
    const drop = await web.byTitle("drop.md");

    unlinkSync(join(folder.root, "drop.md"));
    await folder.until(
      "drop.md forgotten",
      () => folder.file("drop.md") === null,
    );

    expect((await web.list()).map((a) => a.title)).toEqual(["keep.md"]);
    expect(await web.trashedIds()).toContain(drop.id);
  });

  it("removes the file when its artifact is trashed on the web", async () => {
    const account = await newAccount("delete-web");
    const web = new Web(account);
    const folder = open({ account });
    folder.write("keep.md", "# Keep\n");
    folder.write("drop.md", "# Drop\n");
    await startSynced(folder);

    await web.remove((await web.byTitle("drop.md")).id);
    await folder.until(
      "drop.md gone from disk",
      () => !folder.exists("drop.md"),
    );

    expect(folder.tree()).toEqual(["keep.md"]);
    expect(folder.file("drop.md")).toBeNull();
    expect((await web.list()).map((a) => a.title)).toEqual(["keep.md"]);
  });
});

describe("stop syncing", () => {
  it("leaves the files and the artifacts in place and never syncs the folder again", async () => {
    const account = await newAccount("stop");
    const web = new Web(account);
    const folder = open({ account });
    folder.write("notes.md", "# Notes\n");
    folder.write("page.html", "<h1>Page</h1>\n");
    await startSynced(folder);
    const before = await web.list();

    // What the app's "Stop syncing" does: stop the folder, forget its state.
    folder.engine.stopFolder(folder.folderId);
    folder.store.removeFolder(folder.origin, folder.folderId);

    expect(folder.engine.getSnapshot(folder.folderId)).toBeUndefined();
    expect(folder.store.listFolders(folder.origin)).toEqual([]);
    // Nothing is left that could start a pass: no watcher, no timer.
    expect(folder.live).toEqual({ watchers: 0, timers: 0 });

    folder.write("notes.md", "# Notes\n\nTyped after stopping.\n");
    unlinkSync(join(folder.root, "page.html"));
    expect(folder.live).toEqual({ watchers: 0, timers: 0 });

    expect(folder.tree()).toEqual(["notes.md"]);
    const after = await web.list();
    expect(after.map((a) => a.title).sort()).toEqual(["notes.md", "page.html"]);
    for (const artifact of after) {
      expect(artifact.deletedAt).toBeNull();
      expect(artifact.currentVersion).toBe(1);
      expect(before.some((a) => a.id === artifact.id)).toBe(true);
    }
  });
});
