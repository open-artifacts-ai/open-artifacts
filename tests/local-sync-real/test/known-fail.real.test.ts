// Product behaviour the real-server run confirmed and this package does not
// change (#4270: G54), and two refusals it found that no audit gap
// names yet. Each block runs the scenario once against the real server, pins
// what happens today, and states the intended behaviour as an expected
// failure. The fix for a gap flips both: delete the "today" test and drop
// `.fails` from the other.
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

describe("G54: a Markdown file", () => {
  let format = "";

  beforeAll(async () => {
    const account = await newAccount("g54-md");
    const web = new Web(account);
    const folder = open({ account });
    folder.write("spec.md", "# Spec\n\nBody.\n");
    await startSynced(folder);
    format = (await web.byTitle("spec")).format;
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
    expect(titles).toEqual(["ok"]);
  });

  it.fails("intended: the file syncs, or is skipped with a reason", () => {
    expect(status).toBe("synced");
  });
});
