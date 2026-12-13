// Product behaviour the real-server run confirmed and this package does not
// change (#4270: G53, G62, G54), and three refusals it found that no audit gap
// names yet. Each block runs the scenario once against the real server, pins
// what happens today, and states the intended behaviour as an expected
// failure. The fix for a gap flips both: delete the "today" test and drop
// `.fails` from the other.
import { renameSync } from "node:fs";
import { join } from "node:path";
import type { ArtifactSummary } from "@oa/shared";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  docxBytes,
  EXTERNAL,
  newAccount,
  openFolder,
  type SyncedFolder,
  Web,
} from "./harness.ts";

const opened: SyncedFolder[] = [];
const open = (...args: Parameters<typeof openFolder>): SyncedFolder => {
  const folder = openFolder(...args);
  opened.push(folder);
  return folder;
};

async function startSynced(folder: SyncedFolder): Promise<void> {
  const snap = await folder.engine.startFolder(folder.folderId);
  expect(snap.errorMessage).toBeUndefined();
  expect(snap.status).toBe("synced");
}

afterAll(() => {
  for (const folder of opened.splice(0)) folder.shutdown();
});

// Two unbound folders are what the app makes today; an external run binds
// every folder so it cannot reach the account's library, and has none.
describe.skipIf(EXTERNAL)(
  "G53: every synced folder mirrors the whole personal library",
  () => {
    let first: string[] = [];
    let second: string[] = [];

    beforeAll(async () => {
      const account = await newAccount("g53");
      const a = open({ account });
      const b = open({ account });
      a.write("board-deck.md", "# Board deck\n");
      b.write("recipes.md", "# Recipes\n");
      await startSynced(a);
      await startSynced(b);
      // A further pass of the first folder, now that the second has uploaded.
      await a.engine.syncNow(a.folderId);
      first = a.tree();
      second = b.tree();
    });

    it("today: each folder receives the other's file", () => {
      expect(first).toEqual(["board-deck.md", "recipes.md"]);
      expect(second).toEqual(["board-deck.md", "recipes.md"]);
    });

    it.fails("intended: a folder holds only its own files", () => {
      expect(first).toEqual(["board-deck.md"]);
      expect(second).toEqual(["recipes.md"]);
    });
  },
);

describe("G62: renaming a local file", () => {
  let original: ArtifactSummary;
  let live: ArtifactSummary[] = [];
  let trashed: string[] = [];

  beforeAll(async () => {
    const account = await newAccount("g62-rename");
    const web = new Web(account);
    const folder = open({ account, engine: { remotePollIntervalMs: 0 } });
    folder.write("plan.md", "# Plan\n");
    folder.write("other.md", "# Other\n");
    await startSynced(folder);
    original = await web.byTitle("plan.md");

    renameSync(join(folder.root, "plan.md"), join(folder.root, "roadmap.md"));
    await folder.until(
      "the rename synced",
      () =>
        folder.file("plan.md") === null &&
        folder.file("roadmap.md")?.syncState === "synced",
    );
    live = await web.list();
    trashed = await web.trashedIds();
  });

  it("today: the artifact goes to Trash and a new one starts at version 1", () => {
    const renamed = live.find((a) => a.title === "roadmap.md");
    expect(trashed).toContain(original.id);
    expect(renamed?.id).not.toBe(original.id);
    expect(renamed?.currentVersion).toBe(1);
  });

  it.fails("intended: the same artifact, renamed, with its history", () => {
    const renamed = live.find((a) => a.title === "roadmap.md");
    expect(renamed?.id).toBe(original.id);
    expect(trashed).not.toContain(original.id);
  });
});

describe("G62: a conflict copy", () => {
  let titles: string[] = [];

  beforeAll(async () => {
    const account = await newAccount("g62-copy");
    const web = new Web(account);
    const folder = open({ account });
    folder.write("data.json", '{"v":"base"}\n');
    await startSynced(folder);
    const data = await web.byTitle("data.json");

    folder.engine.pauseFolder(folder.folderId);
    folder.write("data.json", '{"v":"local"}\n');
    await web.publishVersion(data.id, {
      title: "data.json",
      format: "code",
      content: '{"v":"web"}\n',
    });
    await folder.engine.resumeFolder(folder.folderId);
    await folder.until("the copy and a pass after it", () => {
      const copy = folder.tree().find((p) => p.startsWith("data (conflict "));
      return copy !== undefined && folder.file(copy)?.syncState === "synced";
    });
    titles = (await web.list()).map((a) => a.title).sort();
  });

  it("today: the copy is published as a page of its own", () => {
    expect(titles).toHaveLength(2);
    expect(titles[0]).toMatch(/^data \(conflict .*\)\.json$/);
    expect(titles[1]).toBe("data.json");
  });

  it.fails("intended: the copy stays on disk, a quiet local file", () => {
    expect(titles).toEqual(["data.json"]);
  });
});

describe("G54: a Markdown file", () => {
  let format = "";

  beforeAll(async () => {
    const account = await newAccount("g54-md");
    const web = new Web(account);
    const folder = open({ account });
    folder.write("spec.md", "# Spec\n\nBody.\n");
    await startSynced(folder);
    format = (await web.byTitle("spec.md")).format;
  });

  it("today: it is published as plain Markdown", () => {
    expect(format).toBe("markdown");
  });

  it.fails("intended: it is published as a Doc", () => {
    expect(format).toBe("doc");
  });
});

// Needs Docs open on the server: the booted one turns the preview on.
describe.skipIf(EXTERNAL)("G54: a real Doc edited on disk", () => {
  let status = "";
  let error = "";
  let onServer = "";

  beforeAll(async () => {
    const account = await newAccount("g54-doc");
    const web = new Web(account);
    const doc = await web.create({
      title: "handbook.md",
      format: "doc",
      content: "# Handbook\n\nWritten in the Doc editor.\n",
    });
    expect((await web.get(doc.id)).format).toBe("doc");
    const folder = open({ account, engine: { remotePollIntervalMs: 0 } });
    await startSynced(folder);
    expect(folder.tree()).toEqual(["handbook.md"]);

    const failed = folder.nextSnapshot(
      "the pass after the edit",
      (s) => s.status !== "syncing",
    );
    folder.write(
      "handbook.md",
      `${folder.read("handbook.md")}\nAdded on disk.\n`,
    );
    const snap = await failed;
    status = snap.status;
    error = snap.errorMessage ?? "";
    onServer = await web.text(doc.id);
  });

  it("today: the edit is refused and the folder shows an error", () => {
    expect(status).toBe("error");
    expect(error).toContain("REST version publish refused");
    expect(onServer).not.toContain("Added on disk.");
  });

  it.fails("intended: the edit reaches the Doc", () => {
    expect(status).toBe("synced");
    expect(onServer).toContain("Added on disk.");
  });
});

// Found by this suite: files the app accepts into a synced folder and the
// server then refuses on every pass. Each needs a product or server decision,
// so none is fixed here.
describe.each([
  {
    name: "a Word file",
    why: "the server has no format for a binary .docx (400 binary_entry)",
    relPath: "memo.docx",
    content: docxBytes() as string | Uint8Array,
  },
  {
    name: "a text file that is not UTF-8",
    why: "format code takes UTF-8 text only (400 binary_entry)",
    relPath: "export.csv",
    content: new Uint8Array([0x63, 0x61, 0x66, 0xe9, 0x2c, 0x31, 0x0a]),
  },
  {
    name: "a file whose path is over 200 characters",
    why: "the path is sent as the title, which the server caps at 200 (400 bad_request)",
    relPath: `${"a".repeat(70)}/${"b".repeat(70)}/${"c".repeat(70)}.md`,
    content: "# Deep\n",
  },
])("finding: $name is refused by the server", ({ relPath, content }) => {
  let status = "";
  let error = "";
  let fileState: string | undefined;
  let neighbour: string | undefined;
  let titles: string[] = [];

  beforeAll(async () => {
    const account = await newAccount("refused");
    const web = new Web(account);
    const folder = open({ account, engine: { remotePollIntervalMs: 0 } });
    folder.write(relPath, content);
    folder.write("ok.md", "# Fine\n");
    const snap = await folder.engine.startFolder(folder.folderId);
    status = snap.status;
    error = snap.errorMessage ?? "";
    fileState = folder.file(relPath)?.syncState;
    neighbour = folder.file("ok.md")?.syncState;
    titles = (await web.list()).map((a) => a.title);
  });

  it("today: the folder shows an error and the file never becomes a page", () => {
    expect(status).toBe("error");
    expect(error).toBe("Failed to publish remote artifact (400)");
    expect(fileState).toBe("error");
    // The file next to it still syncs.
    expect(neighbour).toBe("synced");
    expect(titles).toEqual(["ok.md"]);
  });

  it.fails("intended: the file syncs, or is skipped with a reason", () => {
    expect(status).toBe("synced");
  });
});
