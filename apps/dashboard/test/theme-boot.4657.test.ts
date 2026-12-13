import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { expect, it } from "vitest";

const html = readFileSync(new URL("../index.html", import.meta.url), "utf8");
const boot = html.match(/<script id="oa-theme">([^<]+)<\/script>/)?.[1] ?? "";

it("runs before the first background rule and matches the shell CSP hash", () => {
  expect(boot).not.toBe("");
  expect(html.indexOf(boot)).toBeLessThan(html.indexOf("<style>"));
  const hash = createHash("sha256").update(boot).digest("base64");
  const middleware = readFileSync(
    new URL("../../server/src/http/middleware.ts", import.meta.url),
    "utf8",
  );
  expect(middleware).toContain(`script-src 'self' 'sha256-${hash}'`);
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
