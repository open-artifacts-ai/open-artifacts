import { expect, it } from "vitest";
import { UPLOAD_MAINTENANCE_READY } from "../../../apps/server/src/maintenance-capability.ts";
import { run } from "../src/index.ts";
import { ROOT } from "./fakes.ts";
import { HOSTS, world } from "./world.ts";

it.skipIf(UPLOAD_MAINTENANCE_READY).each(["1", "2"])(
  "the actual foundation CLI refuses activation under protocol %s even with attestation",
  async (uploadProtocol) => {
    expect(UPLOAD_MAINTENANCE_READY).toBe(false);
    const w = world({ stableBundle: "foundation-only", uploadProtocol });
    expect(await run(HOSTS, w.deps, ROOT)).toBe(0);
    w.ops.length = 0;
    w.lines.length = 0;
    const before = w.argv.length;
    expect(
      await run(
        [
          ...HOSTS,
          "--activate-upload-staging",
          "--upload-drain-epoch",
          "idle:initial",
          "--upload-drained",
          "--upload-compatible-version",
          w.state().workerVersion ?? "",
        ],
        w.deps,
        ROOT,
      ),
    ).toBe(2);
    const result = w.lines
      .map((line) => JSON.parse(line))
      .find((line) => line.step === "upload_activation");
    expect(result.message).toContain("validated scheduler repair");
    expect(w.ops).toEqual([]);
    expect(w.argv.length).toBe(before);
  },
);
