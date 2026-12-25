// Preload for `astro build` in browser tests (NODE_OPTIONS=--import <this>).
// It answers the build's GitHub release lookup with a deterministic
// immutable v*-desktop release, so signed, unsigned and mixed states can be
// built without network access. LANDING_TEST_RELEASE is a comma list such as
// "mac=unsigned,win=signed". Values: signed, unsigned, legacy (no declaration)
// or absent (no installer). Unset leaves fetch untouched.
const spec = process.env.LANDING_TEST_RELEASE;
const repo = "https://github.com/open-artifacts-ai/open-artifacts";
const tag = "v1.2.3-desktop";
const digest = "f".repeat(64);

if (spec) {
  const state = Object.fromEntries(spec.split(",").map((p) => p.split("=")));
  const asset = (suffix) => {
    const name = `Open-Artifacts-1.2.3-${suffix}`;
    return {
      name,
      state: "uploaded",
      size: 12345,
      digest: `sha256:${digest}`,
      browser_download_url: `${repo}/releases/download/${tag}/${name}`,
    };
  };
  const assets = [
    ...(state.mac === "absent"
      ? []
      : [asset("mac-arm64.dmg"), asset("mac-x64.dmg")]),
    ...(state.win === "absent" ? [] : [asset("win-x64-setup.exe")]),
  ];
  const declared = ["mac", "win"].filter((os) =>
    ["signed", "unsigned"].includes(state[os]),
  );
  const body = declared.length
    ? `Desktop build.\n\n<!-- oa-desktop-signing: ${declared.map((os) => `${os}=${state[os]}`).join(" ")} -->`
    : "Desktop build.";
  const release = {
    draft: false,
    prerelease: false,
    tag_name: tag,
    published_at: "2026-12-25T00:00:00Z",
    body,
    assets,
  };
  const real = globalThis.fetch;
  globalThis.fetch = (input, init) =>
    String(input).includes("/releases?per_page=100")
      ? Promise.resolve(Response.json([release]))
      : real(input, init);
}
