import { describe, expect, it } from "vitest";
import {
  DESKTOP_FOCUS_DEEP_LINK,
  isDesktopFocusAttempt,
  isDesktopFocusLink,
  parseDesktopHandoffLink,
  resolveWorkspaceLink,
} from "../src/workspace-link.ts";

const origin = "https://team.example";
const handoff = (target: string) =>
  `open-artifacts://open?url=${encodeURIComponent(target)}`;
const invalid = { action: "reject", reason: "invalid" };
describe("Desktop workspace URL handoff", () => {
  it.each([
    "/",
    "/mine",
    "/shared",
    "/team",
    "/a/abc/v/2?x=a%2Bb&next=%2Ffoo#note",
    "/a/abc?thread=thr_123",
    "/inbox",
    "/inbox/threads/123",
    "/f/FldQ4Launch00001",
    "/folders/sales%20team",
    "/@leo/board",
    "/%40maya/forecast",
    "/%40leo/board?thread=thr_1",
    "/settings/billing",
    "/agents",
    "/agents/connected/",
  ])("preserves %s", (path) => {
    const url = origin + path;
    expect(resolveWorkspaceLink(handoff(url), origin)).toEqual({
      action: "open",
      url,
    });
  });
  it.each([
    "http://team.example/",
    "javascript:alert(1)",
    "data:text/html,test",
    "file:///inbox",
    "//team.example/a/id",
    "https:team.example/inbox",
    "https://user:pw@team.example/",
    "https://user@team.example/",
    "https://@team.example/",
    "https://team.example\\@other.example/a/id",
    "https://team.example\n/a/id",
  ])("rejects unsafe URLs before sign-in (%s)", (url) => {
    expect(resolveWorkspaceLink(handoff(url), null)).toEqual(invalid);
  });
  it.each([
    "/a",
    "/f",
    "/f/",
    "/folders/",
    "/mine/extra",
    "/shared/extra",
    "/team/extra",
    "/@leo",
    "/@/id",
    "/%40maya",
    "/%40/id",
    "/%40maya%40foo/bar",
    "/%2540maya/forecast",
    "/inbox-old",
    "/agentsXYZ",
    "/settings.fake",
    "/auth/callback",
    "/api/v1/me",
    "//host/inbox",
    "/a/../inbox",
    "/x/%2e%2E/settings",
    "/a/.%2e/inbox",
    "/a/%252e%252e/settings",
    "/a/foo%2fbar",
    "/a/%5Cfoo",
    "/a/%00",
    "/a/%",
    "/a/./b",
    "/a//b",
  ])("rejects non-workspace and ambiguous paths (%s)", (path) => {
    expect(resolveWorkspaceLink(handoff(origin + path), origin)).toEqual(
      invalid,
    );
  });
  it.each([
    "open-artifacts://auth/callback?code=x",
    "open-artifacts://open?url=%",
    "open-artifacts://open?url=",
    "open-artifacts://open?url=https://team.example/&url=https://other.example/",
    "open-artifacts://user@open?url=https://team.example/",
    "open-artifacts://open?url=https://team.example/#other",
    "open-artifacts://open/../open?url=https://team.example/",
  ])("rejects malformed or ambiguous envelopes (%s)", (link) => {
    expect(resolveWorkspaceLink(link, origin)).toEqual(invalid);
  });
  it.each([
    "https://other.example",
    "https://team.example.evil",
    "https://team.example:444",
  ])(
    "holds a valid link until the authenticated origin is known (%s)",
    (other) => {
      const link = handoff(`${origin}/inbox`);
      expect(resolveWorkspaceLink(link, null)).toEqual({ action: "pending" });
      expect(resolveWorkspaceLink(link, other)).toEqual({
        action: "reject",
        reason: "mismatch",
      });
      expect(resolveWorkspaceLink(link, "https://TEAM.example:443")).toEqual({
        action: "open",
        url: `${origin}/inbox`,
      });
    },
  );
  it.each(["localhost", "127.0.0.1", "[::1]"])(
    "only allows HTTP on development loopback (%s)",
    (host) => {
      const dev = `http://${host}:8080`;
      const url = `${dev}/inbox`;
      expect(resolveWorkspaceLink(handoff(url), dev)).toEqual(invalid);
      expect(
        resolveWorkspaceLink(handoff(url), dev, { allowDevHttp: true }),
      ).toEqual({ action: "open", url });
      expect(
        resolveWorkspaceLink(handoff("http://team.example/"), null, {
          allowDevHttp: true,
        }),
      ).toEqual(invalid);
    },
  );
});

describe("Desktop single-use auth handoff link (#5851)", () => {
  const validCode = "a".repeat(43);

  it("parses valid HTTPS handoff links and normalizes origin", () => {
    const link = `open-artifacts://handoff?origin=${encodeURIComponent("https://TEAM.example:443")}&code=${validCode}`;
    expect(parseDesktopHandoffLink(link)).toEqual({
      origin: "https://team.example",
      code: validCode,
    });
  });

  it("allows loopback HTTP only when allowDevHttp is true", () => {
    const link = `open-artifacts://handoff?origin=${encodeURIComponent("http://localhost:8787")}&code=${validCode}`;
    expect(parseDesktopHandoffLink(link)).toBeNull();
    expect(parseDesktopHandoffLink(link, { allowDevHttp: true })).toEqual({
      origin: "http://localhost:8787",
      code: validCode,
    });
  });

  it.each([
    `open-artifacts://handoff?origin=https://team.example&code=short`,
    `open-artifacts://handoff?origin=https://team.example&code=${validCode}&extra=1`,
    `open-artifacts://handoff?origin=http://team.example&code=${validCode}`,
    `open-artifacts://handoff?origin=https://user@team.example&code=${validCode}`,
    `open-artifacts://handoff?origin=https://team.example/path&code=${validCode}`,
    `open-artifacts://handoff?origin=https://team.example&code=${validCode}#frag`,
    `open-artifacts://handoff?origin=https://team.example\n&code=${validCode}`,
    `open-artifacts://handoff?origin=https://intranet&code=${validCode}`,
    `open-artifacts://handoff?origin=https://2130706433&code=${validCode}`,
    `open-artifacts://handoff?origin=https://0x7f000001&code=${validCode}`,
    `open-artifacts://handoff?origin=https://bad..example&code=${validCode}`,
    `open-artifacts://open?url=https://team.example/`,
  ])("rejects malformed or unsafe handoff link (%s)", (link) => {
    expect(parseDesktopHandoffLink(link)).toBeNull();
  });
});

describe("Desktop focus/return deep link (#6091)", () => {
  it.each([
    DESKTOP_FOCUS_DEEP_LINK,
    "OPEN-ARTIFACTS://FOCUS",
    "Open-Artifacts://Focus",
  ])("accepts exact raw parameterless focus deep link (%s)", (link) => {
    expect(isDesktopFocusLink(link)).toBe(true);
    expect(isDesktopFocusAttempt(link)).toBe(true);
  });

  it.each([
    " open-artifacts://focus ",
    "open-artifacts://fo\tcus",
    "open-artifacts://focus extra",
    "open-artifacts://focus\textra",
    "open-artifacts://focus/",
    "open-artifacts://focus///",
    "open-artifacts://focus/extra/..",
    "open-artifacts://focus?token=secret",
    "open-artifacts://focus?code=abc",
    "open-artifacts://focus#frag",
    "open-artifacts://focus/extra",
    "open-artifacts://user@focus",
    "open-artifacts://focus:443",
    "open-artifacts://focus\n",
  ])(
    "rejects malformed focus variant (%s) and flags it as a focus attempt",
    (link) => {
      expect(isDesktopFocusLink(link)).toBe(false);
      expect(isDesktopFocusAttempt(link)).toBe(true);
    },
  );

  it.each([
    "open-artifacts://auth/callback?code=abc&state=xyz",
    "open-artifacts://open?url=https://team.example/",
    "https://focus",
    "",
  ])("does not classify non-focus link (%s) as focus", (link) => {
    expect(isDesktopFocusLink(link)).toBe(false);
    expect(isDesktopFocusAttempt(link)).toBe(false);
  });
});
