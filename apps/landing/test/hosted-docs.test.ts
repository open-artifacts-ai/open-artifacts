import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const dist = (p: string) =>
  readFileSync(fileURLToPath(new URL(`../dist/${p}`, import.meta.url)), "utf8");

describe("hosted docs", () => {
  it.each(["docs/hosted/index.html", "docs/hosted.md", "llms-full.txt"])(
    "describes immediate signup and Solo pricing in %s",
    (path) => {
      const doc = dist(path);
      expect(doc).toContain(
        "Sign up with Google to get an instance at your own address right away.",
      );
      expect(doc).toContain(
        "Solo starts with a 30-day free trial, no card needed. After that, it costs $5/month or $50/year.",
      );
      expect(doc).not.toMatch(/invite-only|waitlist/i);
    },
  );

  it("keeps the cancellation instructions in the copy for agents", () => {
    const full = dist("llms-full.txt");
    expect(full).toContain(
      "**2. Stop paying.** Open Settings, then Plan and billing, then Manage billing, and cancel. When your subscription ends, the instance becomes read-only: you can still read everything, and nothing is deleted.",
    );
    expect(full).not.toContain("free during the private beta");
    expect(full).not.toContain("Nothing to do during the beta");
  });
});
