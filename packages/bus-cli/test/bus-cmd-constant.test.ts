import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { BUS_CMD } from "@oa/bus-protocol";
import { expect, it } from "vitest";

const walk = (dir: string): string[] =>
  readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    return statSync(p).isDirectory() ? walk(p) : p.endsWith(".ts") ? [p] : [];
  });

it("#1448 item 5 / #4260: no bus package recommends npx @open-artifacts/bus; BUS_CMD is oa-bus", () => {
  const root = resolve(import.meta.dirname, "../..");
  const hits: string[] = [];
  for (const pkg of readdirSync(root).filter((n) => n.startsWith("bus-")))
    for (const f of walk(join(root, pkg, "src")))
      for (const line of readFileSync(f, "utf8").split("\n"))
        if (
          line.includes("npx @open-artifacts/bus") &&
          !/^\s*(\/\/|\*|\/\*)/.test(line)
        )
          hits.push(`${f}: ${line.trim()}`);
  expect(hits).toEqual([]);
  // The pi asset is self-contained (it imports nothing): never npx, and its CLI hints match BUS_CMD.
  const assets = join(root, "bus-adapter-pi/assets");
  const npxFound: string[] = [];
  const cmdFound: string[] = [];
  for (const f of walk(assets)) {
    const text = readFileSync(f, "utf8");
    for (const m of text.matchAll(/npx @[\w.-]+\/[\w.-]+/g))
      npxFound.push(`${f}: ${m[0]}`);
    for (const m of text.matchAll(/\boa-bus (?:doctor|global add)\b/g))
      cmdFound.push(`${f}: ${m[0]}`);
  }
  expect(npxFound).toEqual([]);
  expect(cmdFound.length).toBeGreaterThan(0);
  expect(BUS_CMD).toBe("oa-bus");
});
