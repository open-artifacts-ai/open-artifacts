import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { expect, it } from "vitest";
import { checkNodeExports } from "./node-contracts.mjs";

it("loads import-only subpaths and rejects a transitive Worker dependency in native Node", () => {
  const root = mkdtempSync(join(tmpdir(), "oa-node-contract-"));
  const dir = pathToFileURL(`${root}/`);
  try {
    writeFileSync(
      join(root, "package.json"),
      JSON.stringify({
        name: "test-contract",
        type: "module",
        exports: { ".": "./index.js", "./service": { import: "./service.js" } },
      }),
    );
    writeFileSync(join(root, "index.js"), "export const ok = true;");
    writeFileSync(join(root, "service.js"), 'import "./sdk.js";');
    writeFileSync(join(root, "sdk.js"), "export {};");
    expect(() => checkNodeExports(dir)).not.toThrow();
    writeFileSync(join(root, "sdk.js"), 'import "cloudflare:workers";');
    expect(() => checkNodeExports(dir)).toThrow(
      /test-contract\/service[\s\S]*cloudflare:/,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
