// The two remaining server refusals have no audit gap yet.
// Each block runs the scenario once against the real server, pins
// what happens today, and states the intended behaviour as an expected
// failure. The fix for a gap flips both: delete the "today" test and drop
// `.fails` from the other.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  docxBytes,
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

afterAll(() => {
  for (const folder of opened.splice(0)) folder.shutdown();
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
