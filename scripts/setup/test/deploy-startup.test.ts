import { describe, expect, it } from "vitest";
import { run } from "../src/index.ts";
import { ROOT } from "./fakes.ts";
import { HOSTS, world } from "./world.ts";

// Recorded from release-please run 50721299351 (#5509).
const STARTUP =
  "✘ [ERROR] Your Worker failed validation because it exceeded startup limits.\n  - Error: Script startup exceeded CPU time limit.\n   [code: 10021]";

async function install(deployFailsFirst: string[]) {
  const w = world({ deployFailsFirst });
  const code = await run(HOSTS, w.deps, ROOT);
  const line = w.lines
    .map((l) => JSON.parse(l))
    .find((j) => j.step === "deploy");
  const count = (op: string) => w.ops.filter((o) => o === op).length;
  return {
    code,
    line,
    refused: count("deploy refused"),
    deployed: count("deploy"),
  };
}

describe("#5509: Cloudflare refusing the Worker's startup time", () => {
  it("uploads again, and says so", async () => {
    const r = await install([STARTUP, STARTUP]);
    expect(r).toMatchObject({ code: 0, refused: 2, deployed: 1 });
    expect(r.line.status).toBe("ok");
    expect(r.line.message).toContain(
      "startup CPU limit (10021) refused 2 uploads",
    );
  });

  it("gives up after three refusals", async () => {
    const r = await install([STARTUP, STARTUP, STARTUP, STARTUP]);
    expect(r).toMatchObject({ refused: 3, deployed: 0 });
    expect(r.code).not.toBe(0);
    expect(r.line.status).toBe("error");
    expect(r.line.message).toContain("code: 10021");
  });

  it("never repeats any other failed deploy", async () => {
    for (const other of [
      "A request to the Cloudflare API failed. [code: 10000]",
      "Script startup exceeded CPU time limit.",
      "Your Worker failed validation: Uncaught SyntaxError. [code: 10021]",
      "A request failed. [code: 100210]",
    ]) {
      const r = await install([other]);
      expect(r, other).toMatchObject({ refused: 1, deployed: 0 });
      expect(r.line.status).toBe("error");
    }
  });
});
