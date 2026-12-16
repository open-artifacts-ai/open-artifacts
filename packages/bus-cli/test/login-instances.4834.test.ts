import {
  existsSync,
  mkdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import {
  credentialsFor,
  instanceFile,
  instancesDir,
  saveInstance,
  writeRevokedMarker,
} from "@oa/bus-daemon";
import { describe, expect, it, vi } from "vitest";
import { loginStep } from "../src/commands/install.ts";
import { main } from "../src/main.ts";
import { deviceCode, fakeCtx, HUB, LABEL, TOKEN } from "./fake.ts";

const MAIN = "https://main.example.com";
const OLD = `oa_machine_${"b".repeat(32)}`;
const SECONDARY = {
  name: "hq",
  hub: HUB,
  label: LABEL,
  machine_id: "",
  machine_token: OLD,
};

function fixture(
  onPoll = () => Response.json({ status: "approved", machine_token: TOKEN }),
) {
  const fetch = vi.fn(
    async (url: string | URL | Request, _init?: RequestInit) =>
      String(url).endsWith("/bus/device") ? deviceCode() : onPoll(),
  );
  const ctx = fakeCtx({ fetch });
  const file = join(ctx.home, "machine.json");
  const revoked = join(ctx.home, "revoked");
  const hq = instanceFile("hq", ctx.home);
  const hqRevoked = join(instancesDir(ctx.home), "hq.revoked");
  const writeMain = (hub = MAIN) => {
    mkdirSync(ctx.home, { recursive: true, mode: 0o700 });
    writeFileSync(
      file,
      JSON.stringify({ hub, label: LABEL, machine_token: OLD }),
      { mode: 0o600 },
    );
  };
  const login = (url = HUB) => main(["login", "--instance", url], () => ctx);
  return { ctx, fetch, file, revoked, hq, hqRevoked, writeMain, login };
}

describe("oa-bus login --instance (#4834)", () => {
  it("creates main on a fresh install", async () => {
    const { ctx, file, login } = fixture();
    expect(await login()).toBe(0);
    expect(JSON.parse(readFileSync(file, "utf8"))).toMatchObject({
      hub: HUB,
      machine_token: TOKEN,
    });
    expect(ctx.out().join("\n")).toContain("machine.json");
  });

  it("renews the same main origin and clears only its marker", async () => {
    const { ctx, file, revoked, hq, hqRevoked, writeMain, login } = fixture();
    writeMain("wss://BUS.example.com:443/hub");
    writeRevokedMarker(revoked, OLD);
    saveInstance({ ...SECONDARY, hub: MAIN }, ctx.home);
    writeRevokedMarker(hqRevoked, OLD);
    const before = readFileSync(hq, "utf8");
    expect(await login(`${HUB}/`)).toBe(0);
    expect(JSON.parse(readFileSync(file, "utf8")).machine_token).toBe(TOKEN);
    expect(existsSync(revoked)).toBe(false);
    expect(readFileSync(hq, "utf8")).toBe(before);
    expect(existsSync(hqRevoked)).toBe(true);
  });

  it("renews a revoked secondary in place and leaves main and its marker byte-identical", async () => {
    const { ctx, fetch, file, revoked, hq, hqRevoked, writeMain, login } =
      fixture();
    writeMain();
    writeRevokedMarker(revoked, OLD);
    saveInstance(SECONDARY, ctx.home);
    writeRevokedMarker(hqRevoked, OLD);
    const before = [file, revoked].map((p) => readFileSync(p, "utf8"));
    expect(() => credentialsFor("hq", ctx.home)).toThrow(/revoked/);
    expect(await login("https://BUS.example.com:443/")).toBe(0);
    expect([file, revoked].map((p) => readFileSync(p, "utf8"))).toEqual(before);
    expect(existsSync(hqRevoked)).toBe(false);
    expect(credentialsFor("hq", ctx.home)).toMatchObject({
      hub: HUB,
      machine_token: TOKEN,
    });
    if (process.platform !== "win32")
      expect(statSync(hq).mode & 0o777).toBe(0o600);
    expect(fetch).toHaveBeenCalledTimes(2);
    for (const [, init] of fetch.mock.calls)
      expect(init?.redirect).toBe("manual");
    const output = ctx.all().join("\n");
    expect(output).toContain(join("instances", "hq.json"));
    expect(output).not.toContain("machine.json");
    expect(output).not.toContain(TOKEN);
    expect(output).not.toContain(OLD);
  });

  it("does not create main when the requested address is already a secondary", async () => {
    const { ctx, file, login } = fixture();
    saveInstance(SECONDARY, ctx.home);
    expect(await login()).toBe(0);
    expect(existsSync(file)).toBe(false);
    expect(credentialsFor("hq", ctx.home).machine_token).toBe(TOKEN);
  });

  it("uses the exact added path even when main shares its origin", async () => {
    const { ctx, file, writeMain, login } = fixture();
    writeMain(HUB);
    saveInstance({ ...SECONDARY, hub: `${HUB}/work` }, ctx.home);
    const before = readFileSync(file, "utf8");
    expect(await login(`${HUB}/work/`)).toBe(0);
    expect(readFileSync(file, "utf8")).toBe(before);
    expect(credentialsFor("hq", ctx.home).machine_token).toBe(TOKEN);
  });

  it("refuses to follow a redirect during secondary approval", async () => {
    const { ctx, file, hq, hqRevoked, writeMain, login } = fixture(() =>
      Response.redirect(MAIN),
    );
    writeMain();
    saveInstance(SECONDARY, ctx.home);
    writeRevokedMarker(hqRevoked, OLD);
    const before = readFileSync(hq, "utf8");
    expect(await login()).toBe(1);
    expect(ctx.err().join("\n")).toMatch(/redirected/);
    expect(readFileSync(hq, "utf8")).toBe(before);
    expect(existsSync(hqRevoked)).toBe(true);
    expect(JSON.parse(readFileSync(file, "utf8")).hub).toBe(MAIN);
  });

  it("keeps the secondary and both revocations intact if approval is denied", async () => {
    const { ctx, file, revoked, hq, hqRevoked, writeMain, login } = fixture(
      () => Response.json({ status: "denied" }),
    );
    writeMain();
    writeRevokedMarker(revoked, OLD);
    saveInstance(SECONDARY, ctx.home);
    writeRevokedMarker(hqRevoked, OLD);
    const snapshot = () =>
      [file, revoked, hq, hqRevoked].map((p) => readFileSync(p, "utf8"));
    const before = snapshot();
    expect(await login()).toBe(1);
    expect(snapshot()).toEqual(before);
  });

  it.each([false, true])(
    "refuses an unknown origin before approval (revoked main: %s)",
    async (isRevoked) => {
      const { ctx, file, revoked, writeMain, login } = fixture();
      writeMain();
      if (isRevoked) writeRevokedMarker(revoked, OLD);
      const before = readFileSync(file, "utf8");
      expect(await login()).toBe(1);
      expect(ctx.err().join("\n")).toContain(`${ctx.busCmd} add ${HUB}`);
      expect(ctx.fetch).not.toHaveBeenCalled();
      expect(ctx.openBrowser).not.toHaveBeenCalled();
      expect(readFileSync(file, "utf8")).toBe(before);
      expect(existsSync(revoked)).toBe(isRevoked);
    },
  );

  it("guards an environment override too", async () => {
    const { ctx, file, writeMain } = fixture();
    writeMain();
    ctx.env.OA_BUS_INSTANCE = HUB;
    const before = readFileSync(file, "utf8");
    expect(await main(["login"], () => ctx)).toBe(1);
    expect(ctx.fetch).not.toHaveBeenCalled();
    expect(readFileSync(file, "utf8")).toBe(before);
  });

  it("does not treat an unreadable main as a fresh install", async () => {
    const { ctx, file, writeMain, login } = fixture();
    writeMain();
    const broken = `{"machine_token":"${OLD}",`;
    writeFileSync(file, broken);
    expect(await login()).toBe(1);
    expect(ctx.fetch).not.toHaveBeenCalled();
    expect(readFileSync(file, "utf8")).toBe(broken);
    expect(ctx.err().join("\n")).not.toContain(OLD);
  });

  it("never echoes credentials or shell syntax in an add suggestion", async () => {
    const { ctx, writeMain, login } = fixture();
    writeMain();
    expect(await login("https://user:secret@example.com/")).toBe(1);
    expect(await login("https://example.com/$(cmd)")).toBe(1);
    expect(ctx.err().join("\n")).not.toMatch(/secret|\$\(cmd\)/);
    expect(ctx.err().join("\n")).toContain("add <url>");
    expect(ctx.fetch).not.toHaveBeenCalled();
  });

  it("keeps install bound to main even when main was revoked", async () => {
    const { ctx, file, revoked, writeMain } = fixture();
    writeMain();
    writeRevokedMarker(revoked, OLD);
    saveInstance(SECONDARY, ctx.home);
    const before = readFileSync(file, "utf8");
    expect(await loginStep(ctx, { hub: HUB })).toBe(false);
    expect(ctx.fetch).not.toHaveBeenCalled();
    expect(readFileSync(file, "utf8")).toBe(before);
    expect(existsSync(revoked)).toBe(true);
    expect(credentialsFor("hq", ctx.home).machine_token).toBe(OLD);
  });

  it("does not overwrite a different main created while approval was pending", async () => {
    const { file, writeMain, login } = fixture(() => {
      writeMain();
      return Response.json({ status: "approved", machine_token: TOKEN });
    });
    expect(await login()).toBe(1);
    expect(JSON.parse(readFileSync(file, "utf8"))).toMatchObject({
      hub: MAIN,
      machine_token: OLD,
    });
  });

  it("stops if the secondary is repointed during approval, without falling back to main", async () => {
    const moved = JSON.stringify({
      ...SECONDARY,
      hub: "https://moved.example.com",
    });
    const { ctx, file, hq, hqRevoked, writeMain, login } = fixture(() => {
      writeFileSync(hq, moved);
      return Response.json({ status: "approved", machine_token: TOKEN });
    });
    writeMain();
    saveInstance(SECONDARY, ctx.home);
    writeRevokedMarker(hqRevoked, OLD);
    const before = readFileSync(file, "utf8");
    expect(await login()).toBe(1);
    expect(readFileSync(hq, "utf8")).toBe(moved);
    expect(existsSync(hqRevoked)).toBe(true);
    expect(readFileSync(file, "utf8")).toBe(before);
    expect(ctx.err().join("\n")).toMatch(/changed during login/);
  });
});
