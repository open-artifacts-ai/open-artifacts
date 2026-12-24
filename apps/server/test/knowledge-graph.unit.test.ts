import { describe, expect, it } from "vitest";
import {
  canonicalEntityKey,
  displayNameFromEmail,
  extractEmailDomain,
  extractEmails,
  extractInternalLinks,
  isSyntheticEmail,
} from "../src/services/knowledge-graph-extract.js";

describe("knowledge-graph deterministic extraction", () => {
  it("extracts /a/<id> and /@handle/slug links from markdown, HTML, and URLs", () => {
    const sample = [
      "See [Spec](/a/nhxjjDJEUDgAT94F) and https://hq.open-artifacts.app/a/HRRUvvZTtdwpvWxs?thread=abc#top.",
      '<a href="/a/bZyoP2pPsrFUQcKk">Analysis</a>',
      "Also check [Launch Plan](https://hq.open-artifacts.app/@leo/launch-plan-2026) and /@alice/pricing-notes.",
      "Ignore invalid /a/short and duplicate /a/nhxjjDJEUDgAT94F.",
    ].join("\n");

    const out = extractInternalLinks(sample);
    expect(out.ids).toEqual([
      "nhxjjDJEUDgAT94F",
      "HRRUvvZTtdwpvWxs",
      "bZyoP2pPsrFUQcKk",
    ]);
    expect(out.slugRefs).toEqual([
      { handle: "leo", slug: "launch-plan-2026" },
      { handle: "alice", slug: "pricing-notes" },
    ]);
  });

  it("extracts non-consumer company domains and excludes webmail and synthetic emails", () => {
    expect(extractEmailDomain("Stuart.Layton@FinQore.com")).toBe("finqore.com");
    expect(extractEmailDomain("alex@sub.acme.co.uk")).toBe("sub.acme.co.uk");

    for (const consumer of [
      "me@gmail.com",
      "me@googlemail.com",
      "me@icloud.com",
      "me@outlook.com",
      "me@hotmail.com",
      "me@yahoo.com",
      "me@proton.me",
      "me@protonmail.com",
      "me@fastmail.com",
      "removed+u123@invalid",
      "anon@foo.invalid",
      "local@service.local",
      "not-an-email",
    ]) {
      expect(extractEmailDomain(consumer), consumer).toBeNull();
    }

    expect(isSyntheticEmail("removed+u123@invalid")).toBe(true);
    expect(isSyntheticEmail("real@finqore.com")).toBe(false);
  });

  it("extracts deduplicated emails from text, skipping synthetic ones", () => {
    const emails = extractEmails(
      "Contact Stuart.Layton@FinQore.com, stuart.layton@finqore.com, jane@gmail.com, removed+abc@invalid.",
    );
    expect(emails).toEqual(["stuart.layton@finqore.com", "jane@gmail.com"]);
  });

  it("builds canonical keys and readable display names", () => {
    expect(
      canonicalEntityKey("person", {
        displayName: "Stuart.Layton@FinQore.com",
      }),
    ).toBe("email:stuart.layton@finqore.com");
    expect(canonicalEntityKey("company", { displayName: "FinQore.com" })).toBe(
      "domain:finqore.com",
    );
    expect(
      canonicalEntityKey("project", {
        explicitKey: "oa-platform",
        displayName: "OA Platform",
      }),
    ).toBe("project:oa-platform");
    expect(displayNameFromEmail("stuart.layton@finqore.com")).toBe(
      "Stuart Layton",
    );
  });
});
