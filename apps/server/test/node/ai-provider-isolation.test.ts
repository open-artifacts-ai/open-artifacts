import { readdirSync, readFileSync } from "node:fs";
import { expect, it } from "vitest";

it("keeps all model SDK imports inside the provider adapter", () => {
  const imports = [] as string[];
  for (const path of readdirSync("src", {
    recursive: true,
    encoding: "utf8",
  })) {
    if (!path.endsWith(".ts")) continue;
    if (
      /(?:from\s*|(?:require|import)\s*\(?\s*)["'](?:ai(?:\/[^"']*)?|@ai-sdk\/[^"']+|workers-ai-provider(?:\/[^"']*)?)["']/.test(
        readFileSync(`src/${path}`, "utf8"),
      )
    )
      imports.push(path);
  }
  expect(imports).toEqual(["ai/provider.ts"]);
});
