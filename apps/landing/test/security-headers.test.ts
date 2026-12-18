import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

it("emits the baseline headers and a self-only script policy for every route", () => {
  const rules = readFileSync(
    new URL("../dist/_headers", import.meta.url),
    "utf8",
  )
    .trim()
    .split("\n");
  expect(rules.shift()).toBe("/*");
  expect(rules.map((line) => line.trim()).sort()).toEqual([
    "Content-Security-Policy: default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'self'; frame-ancestors 'none'; form-action 'self'; upgrade-insecure-requests",
    "Permissions-Policy: camera=(), microphone=(), geolocation=()",
    "Referrer-Policy: strict-origin-when-cross-origin",
    "X-Content-Type-Options: nosniff",
    "X-Frame-Options: DENY",
  ]);
});
