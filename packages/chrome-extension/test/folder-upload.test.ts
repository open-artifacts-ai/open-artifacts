import { describe, expect, it } from "vitest";
import {
  type DirectoryHandleLike,
  type FileHandleLike,
  readDirectoryHandle,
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

  it("rejects path traversal, absolute paths, drive prefixes, and control chars", () => {
    expect(() => validateRelativePath("../secret.txt")).toThrow(/traversal/i);
    expect(() => validateRelativePath("a/../../etc/passwd")).toThrow(
      /traversal/i,
    );
    expect(() => validateRelativePath("./index.html")).toThrow(/traversal/i);
    expect(() => validateRelativePath("/etc/passwd")).toThrow(/Absolute/i);
    expect(() => validateRelativePath("C:\\Windows\\win.ini")).toThrow(
      /Drive-prefixed/i,
    );
    expect(() => validateRelativePath("bad\0name.html")).toThrow(/control/i);
    expect(() => validateRelativePath("a//b.html")).toThrow(/empty segment/i);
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
  it("walks nested directories, skips .DS_Store, and validates paths", async () => {
    const makeFile = (name: string, content: string): FileHandleLike => ({
      kind: "file",
      name,
      async getFile() {
        return new File([content], name);
      },
    });

    const subDir: DirectoryHandleLike = {
      kind: "directory",
      name: "js",
      async *entries() {
        yield ["app.js", makeFile("app.js", "console.log('ok');")];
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
  });
});
