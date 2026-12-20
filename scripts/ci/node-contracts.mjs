// The four libraries built by test:prep form the Node side of the hosted
// boundary. Run each package as its own ESM consumer. No Vite aliases,
// test shims, Worker globals or TypeScript loader can mask an import leak.
import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";

/** @param {URL} directory */
export function checkNodeExports(directory) {
  const script = String.raw`
    import { readFileSync } from "node:fs";
    const {name, exports} = JSON.parse(readFileSync("package.json", "utf8"));
    if (!Object.hasOwn(exports, ".")) throw new Error("Missing root export for " + name);
    for (const [key, entry] of Object.entries(exports)) {
      // auth-core also exports TypeScript for bundlers. Use its tsc
      // output so native Node resolves the emitted .js imports.
      const specifier = typeof entry === "string" && entry.startsWith("./src/") && entry.endsWith(".ts")
        ? entry.replace("./src/", "./dist/").replace(/\.ts$/, ".js")
        : name + key.slice(1);
      try {
        await import(specifier);
      } catch (cause) {
        throw new Error("Node cannot import " + name + key.slice(1), { cause });
      }
    }
  `;
  execFileSync(process.execPath, ["--input-type=module", "-e", script], {
    cwd: directory,
    timeout: 10000,
    stdio: "pipe",
    env: { ...process.env, NODE_OPTIONS: "" },
  });
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  for (const pkg of ["auth-core", "bundle", "shared", "provisioning-contract"])
    checkNodeExports(new URL(`../../packages/${pkg}/`, import.meta.url));
}
