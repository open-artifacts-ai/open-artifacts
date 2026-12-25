import { describe, expect, it } from "vitest";
import { CodexLinkReasonSchema, codexLinkVerdict } from "../src/protocol.js";

describe("codexLinkVerdict (#3325)", () => {
  it("names every bounded reason's outcome", () => {
    expect(
      Object.fromEntries(
        CodexLinkReasonSchema.options.map((r) => [r, codexLinkVerdict(r)]),
      ),
    ).toEqual({
      attested: "linked",
      daemon_refused: "refused",
      lookup_timeout: "timeout",
      hub_rate_limit: "rate_limited",
      item_limit: "rate_limited",
      already_used: "refused",
      in_flight: "refused",
      cached_miss: "refused",
      no_daemon: "no_daemon",
      no_agent: "refused",
      invalid_check: "metadata_invalid",
      lookup_error: "refused",
    });
  });
});
