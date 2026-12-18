import { describe, expect, it } from "vitest";
import { followingText } from "../src/copy.ts";
import { AdapterFrame } from "../src/frames.ts";

describe("decision subscriptions", () => {
  it("does not lose an event filter or accept unsupported events", () => {
    for (const type of ["follow", "unfollow"]) {
      const f = {
        type,
        id: "1",
        v: 1,
        artifact: "space:abc",
        events: ["ask_answered"],
      };
      expect(AdapterFrame.parse(f)).toEqual(f);
      expect(
        AdapterFrame.safeParse({ ...f, events: ["changed"] }).success,
      ).toBe(false);
      expect(AdapterFrame.safeParse({ ...f, events: [] }).success).toBe(false);
    }
  });
  it("lists a round-trippable scope and distinguishes the ordinary page", () => {
    const entry = {
      url: "https://x.test/a/abc",
      followed_at: "2026-12-18T10:00:00Z",
    };
    expect(
      followingText([
        { ...entry, artifact_id: "artifact:abc" },
        { ...entry, artifact_id: "abc" },
      ]),
    ).toBe(
      `artifact:abc [ask_answered] ${entry.url} (since ${entry.followed_at})\n${entry.url} (since ${entry.followed_at})`,
    );
  });
});
