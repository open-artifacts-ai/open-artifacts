import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { expect, it } from "vitest";

// Keep this pin in sync with the shell policy assertions in the server embed tests.
const THEME_SCRIPT_HASH = "sha256-N5rJxW9xbLcq843LZruRRHVSDG/j/0J0eGtbnbTKAFo=";
const html = readFileSync(new URL("../index.html", import.meta.url), "utf8");
const boot = html.match(/<script id="oa-theme">([^<]+)<\/script>/)?.[1] ?? "";

it("runs before the first background rule and matches the shell CSP hash", () => {
  expect(boot).not.toBe("");
  expect(html.indexOf(boot)).toBeLessThan(html.indexOf("<style>"));
  const hash = createHash("sha256").update(boot).digest("base64");
  expect(`sha256-${hash}`).toBe(THEME_SCRIPT_HASH);
});

it.each(["light", "dark", "system", "blue", null, "blocked"])(
  "sets only an explicit preference before paint (%s)",
  (value) => {
    const dataset = {};
    runInNewContext(boot, {
      document: { documentElement: { dataset } },
      localStorage: {
        getItem(key: string) {
          if (value === "blocked") throw new Error("storage disabled");
          return key === "oa:theme" ? value : null;
        },
      },
    });
    expect(dataset).toEqual(
      value === "light" || value === "dark" ? { theme: value } : {},
    );
  },
);
