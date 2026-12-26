import { describe, expect, it } from "vitest";
import {
  type DirectoryHandleLike,
  type FileHandleLike,
  readDirectoryHandle,
  readWebkitDirectoryFiles,
  validateFolderFiles,
  validateRelativePath,
} from "../src/lib/folder-upload.ts";

describe("validateRelativePath", () => {
  it("accepts clean relative paths", () => {
    expect(validateRelativePath("index.html")).toBe("index.html");
    expect(validateRelativePath("assets/css/main.css")).toBe(
      "assets/css/main.css",
    );
  });

  it("rejects path traversal, backslashes, absolute paths, drive prefixes, reserved segments, and control chars", () => {
    expect(() => validateRelativePath("../secret.txt")).toThrow(/traversal/i);
    expect(() => validateRelativePath("a/../../etc/passwd")).toThrow(
      /traversal/i,
    );
    expect(() => validateRelativePath("./index.html")).toThrow(/traversal/i);
    expect(() => validateRelativePath("/etc/passwd")).toThrow(/Absolute/i);
    expect(() => validateRelativePath("assets\\main.css")).toThrow(
      /Backslashes/i,
    );
    expect(() => validateRelativePath("C:\\Windows\\win.ini")).toThrow(
      /Drive-prefixed/i,
    );
    expect(() => validateRelativePath("bad\0name.html")).toThrow(/control/i);
    expect(() => validateRelativePath("a//b.html")).toThrow(/empty segment/i);
    expect(() => validateRelativePath("__proto__/x.html")).toThrow(/Reserved/i);
    expect(() => validateRelativePath("a/constructor/b.js")).toThrow(
      /Reserved/i,
    );
  });
});

describe("validateFolderFiles", () => {
  const enc = new TextEncoder();

  it("accepts a valid multi-file folder with index.html", () => {
    const bundle = validateFolderFiles([
      {
        path: "index.html",
        bytes: enc.encode("<h1>Hello</h1>"),
        contentType: "text/html; charset=utf-8",
      },
      {
        path: "assets/style.css",
        bytes: enc.encode("h1 { color: blue; }"),
        contentType: "text/css; charset=utf-8",
      },
    ]);

    expect(bundle.entry).toBe("index.html");
    expect(bundle.format).toBe("html");
    expect(bundle.files).toHaveLength(2);
    expect(bundle.totalBytes).toBeGreaterThan(0);
  });

  it("rejects 0-byte files before upload", () => {
    expect(() =>
      validateFolderFiles([
        {
          path: "index.html",
          bytes: enc.encode("<h1>Hello</h1>"),
          contentType: "text/html",
        },
        {
          path: "empty.txt",
          bytes: new Uint8Array(0),
          contentType: "text/plain",
        },
      ]),
    ).toThrow(/empty \(0 bytes\)/i);
  });

  it("rejects folders without root index.html", () => {
    expect(() =>
      validateFolderFiles([
        {
          path: "readme.md",
          bytes: enc.encode("# Hi"),
          contentType: "text/markdown",
        },
      ]),
    ).toThrow(/index\.html/);
  });

  it("rejects case-colliding paths", () => {
    expect(() =>
      validateFolderFiles([
        {
          path: "index.html",
          bytes: enc.encode("a"),
          contentType: "text/html",
        },
        {
          path: "Index.html",
          bytes: enc.encode("b"),
          contentType: "text/html",
        },
      ]),
    ).toThrow(/case-colliding/i);
  });

  it("enforces file-count, per-file size, and total size caps", () => {
    expect(() =>
      validateFolderFiles(
        [
          {
            path: "index.html",
            bytes: enc.encode("a"),
            contentType: "text/html",
          },
          { path: "a.txt", bytes: enc.encode("b"), contentType: "text/plain" },
          { path: "b.txt", bytes: enc.encode("c"), contentType: "text/plain" },
        ],
        { maxFiles: 2 },
      ),
    ).toThrow(/limit/);

    expect(() =>
      validateFolderFiles(
        [
          {
            path: "index.html",
            bytes: new Uint8Array(100),
            contentType: "text/html",
          },
        ],
        { maxFileBytes: 50 },
      ),
    ).toThrow(/per-file limit/);

    expect(() =>
      validateFolderFiles(
        [
          {
            path: "index.html",
            bytes: new Uint8Array(40),
            contentType: "text/html",
          },
          {
            path: "data.bin",
            bytes: new Uint8Array(40),
            contentType: "application/octet-stream",
          },
        ],
        { maxFileBytes: 50, maxTotalBytes: 60 },
      ),
    ).toThrow(/total size/i);
  });
});

describe("readDirectoryHandle", () => {
  const makeFile = (name: string, content: string): FileHandleLike => ({
    kind: "file",
    name,
    async getFile() {
      return new File([content], name);
    },
  });

  it("walks nested directories, skips .DS_Store and 0-byte files cleanly, and validates paths", async () => {
    const subDir: DirectoryHandleLike = {
      kind: "directory",
      name: "js",
      async *entries() {
        yield ["app.js", makeFile("app.js", "console.log('ok');")];
        yield ["empty.js", makeFile("empty.js", "")];
      },
    };

    const rootDir: DirectoryHandleLike = {
      kind: "directory",
      name: "demo-site",
      async *entries() {
        yield [".DS_Store", makeFile(".DS_Store", "ignored")];
        yield ["index.html", makeFile("index.html", "<h1>Demo</h1>")];
        yield ["js", subDir];
      },
    };

    const bundle = await readDirectoryHandle(rootDir);
    expect(bundle.entry).toBe("index.html");
    expect(bundle.files.map((f) => f.path)).toEqual([
      "index.html",
      "js/app.js",
    ]);
    expect(bundle.skippedEmptyFiles).toEqual(["js/empty.js"]);
  });

  it("enforces max recursion depth and detects directory cycles", async () => {
    const deepLeaf: DirectoryHandleLike = {
      kind: "directory",
      name: "d3",
      async *entries() {
        yield ["a.txt", makeFile("a.txt", "ok")];
      },
    };
    const d2: DirectoryHandleLike = {
      kind: "directory",
      name: "d2",
      async *entries() {
        yield ["d3", deepLeaf];
      },
    };
    const d1: DirectoryHandleLike = {
      kind: "directory",
      name: "d1",
      async *entries() {
        yield ["d2", d2];
      },
    };
    const rootDeep: DirectoryHandleLike = {
      kind: "directory",
      name: "root",
      async *entries() {
        yield ["index.html", makeFile("index.html", "<h1>hi</h1>")];
        yield ["d1", d1];
      },
    };

    await expect(
      readDirectoryHandle(rootDeep, { maxDepth: 2 }),
    ).rejects.toThrow(/maximum depth/i);

    // Self-referential cycle
    const cyclic: DirectoryHandleLike = {
      kind: "directory",
      name: "loop",
      async *entries() {
        yield ["again", cyclic];
      },
    };
    await expect(readDirectoryHandle(cyclic)).rejects.toThrow(/cycle/i);
  });
});

describe("readWebkitDirectoryFiles (Firefox webkitdirectory fallback)", () => {
  const makeWebkitFile = (relativePath: string, content: string): File => {
    const name = relativePath.split("/").pop() ?? relativePath;
    const file = new File([content], name);
    Object.defineProperty(file, "webkitRelativePath", {
      value: relativePath,
      configurable: true,
    });
    return file;
  };

  it("preserves nested relative paths, strips the root folder prefix, and skips ignored OS/.git and 0-byte files", async () => {
    const { folderName, bundle } = await readWebkitDirectoryFiles([
      makeWebkitFile("my-demo/.DS_Store", "mac"),
      makeWebkitFile("my-demo/Thumbs.db", "win"),
      makeWebkitFile("my-demo/.git/HEAD", "ref: refs/heads/main"),
      makeWebkitFile("my-demo/index.html", "<h1>Hello Firefox</h1>"),
      makeWebkitFile("my-demo/assets/css/app.css", "body { color: black; }"),
      makeWebkitFile("my-demo/assets/empty.js", ""),
    ]);

    expect(folderName).toBe("my-demo");
    expect(bundle.entry).toBe("index.html");
    expect(bundle.files.map((f) => f.path)).toEqual([
      "index.html",
      "assets/css/app.css",
    ]);
    expect(bundle.skippedEmptyFiles).toEqual(["assets/empty.js"]);
  });

  it("rejects path traversal, null bytes, backslashes, reserved segments, and mismatched root folders", async () => {
    await expect(
      readWebkitDirectoryFiles([makeWebkitFile("site/../secret.txt", "bad")]),
    ).rejects.toThrow(/traversal/i);

    await expect(
      readWebkitDirectoryFiles([makeWebkitFile("../site/index.html", "bad")]),
    ).rejects.toThrow(/traversal/i);

    await expect(
      readWebkitDirectoryFiles([makeWebkitFile("site/bad\0.html", "bad")]),
    ).rejects.toThrow(/control/i);

    await expect(
      readWebkitDirectoryFiles([makeWebkitFile("site\\index.html", "bad")]),
    ).rejects.toThrow(/Backslashes/i);

    await expect(
      readWebkitDirectoryFiles([
        makeWebkitFile("site/__proto__/index.html", "bad"),
      ]),
    ).rejects.toThrow(/Reserved/i);

    await expect(
      readWebkitDirectoryFiles([
        makeWebkitFile("site-a/index.html", "<h1>A</h1>"),
        makeWebkitFile("site-b/style.css", "body {}"),
      ]),
    ).rejects.toThrow(/Inconsistent root folder/i);
  });

  it("enforces maxDepth, maxFiles, maxFileBytes, and maxTotalBytes", async () => {
    await expect(
      readWebkitDirectoryFiles(
        [
          makeWebkitFile("root/index.html", "<h1>ok</h1>"),
          makeWebkitFile("root/d1/d2/d3/deep.txt", "deep"),
        ],
        { maxDepth: 2 },
      ),
    ).rejects.toThrow(/maximum depth/i);

    await expect(
      readWebkitDirectoryFiles(
        [
          makeWebkitFile("root/index.html", "a"),
          makeWebkitFile("root/a.txt", "b"),
          makeWebkitFile("root/b.txt", "c"),
        ],
        { maxFiles: 2 },
      ),
    ).rejects.toThrow(/limit/i);

    await expect(
      readWebkitDirectoryFiles(
        [makeWebkitFile("root/index.html", "x".repeat(64))],
        { maxFileBytes: 32 },
      ),
    ).rejects.toThrow(/per-file limit/i);

    await expect(
      readWebkitDirectoryFiles(
        [
          makeWebkitFile("root/index.html", "x".repeat(30)),
          makeWebkitFile("root/app.js", "y".repeat(30)),
        ],
        { maxFileBytes: 50, maxTotalBytes: 40 },
      ),
    ).rejects.toThrow(/total size/i);
  });
});
