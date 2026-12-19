import { createHash } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  attestationsUrl,
  tarballUrl,
} from "../../packages/bus-daemon/src/update/fetch.ts";
import {
  GOLDEN_NOW,
  golden,
} from "../../packages/bus-daemon/test/update-helpers.ts";
import { releaseCommits } from "./release-fixtures.ts";
import {
  type Publication,
  verifyBusPublication,
} from "./verify-bus-publication.ts";

const pkg = "@open-artifacts/bus";
const url = "https://registry.npmjs.org/@open-artifacts%2Fbus";
const g = golden();
const p: Publication = {
  tag: `v${g.version}`,
  sha: "3b62435bce64bc43457a20b9a079fb727d088676",
  sha256: createHash("sha256").update(g.tarball).digest("hex"),
  sha512: g.sha512,
};
const integrity = `sha512-${Buffer.from(p.sha512, "hex").toString("base64")}`;
const meta = {
  name: pkg,
  version: g.version,
  oaBus: { commit: p.sha },
  dist: { integrity, tarball: tarballUrl(g.version) },
};

function registry(
  o: {
    status?: number;
    record?: unknown;
    versions?: string[];
    latest?: string;
    proof?: unknown;
    tarball?: Buffer;
    reason?: string;
    attempt?: string;
  } = {},
) {
  let time = 0;
  const waits: number[] = [];
  const hits: string[] = [];
  const latest = o.latest ?? "0.457.0";
  const versions = Object.fromEntries(
    (o.versions ?? [latest]).map((version) => [version, { version }]),
  );
  return {
    waits,
    hits,
    now: () => time,
    random: () => 0.5,
    sleep: async (ms: number) => {
      waits.push(ms);
      time += ms;
    },
    recovery: { reason: o.reason ?? "rekor", attempt: o.attempt ?? "1" },
    fetch: async (input: string | Request | URL, init?: RequestInit) => {
      const u = String(input);
      hits.push(u);
      if ((init?.method ?? "GET") !== "GET")
        throw new Error("unexpected write");
      if (u === url)
        return Response.json({ name: pkg, versions, "dist-tags": { latest } });
      if (u === attestationsUrl(g.version))
        return Response.json(o.proof ?? g.attestations);
      if (u === tarballUrl(g.version))
        return new Response(new Uint8Array(o.tarball ?? g.tarball));
      if (u.startsWith(`${url}/`))
        return Response.json(o.record ?? meta, { status: o.status ?? 200 });
      throw new Error("unexpected origin");
    },
  };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("npm delivery, independent of the command exit and deploy", () => {
  it.each(["rekor", "lost-ack", "refused"])(
    "accepts only the signed registry bytes after %s",
    async (reason) => {
      vi.useFakeTimers({ now: GOLDEN_NOW });
      const r = registry({ reason });
      expect(await verifyBusPublication(p, r)).toEqual({
        ...p,
        status: "verified",
        integrity,
      });
      expect(r.hits).toEqual([
        `${url}/${g.version}`,
        attestationsUrl(g.version),
        tarballUrl(g.version),
      ]);
    },
  );

  it.each([
    ["#4857 Rekor 409", "v0.506.0", "rekor"],
    ["#4520 interrupted Rekor response", "v0.457.1", "rekor"],
    ["lost acknowledgement", "v0.457.1", "lost-ack"],
  ])(
    "%s: corroborated absence allows one recovery, never a success",
    async (_, tag, reason) => {
      const pack = { ...p, tag, sha: releaseCommits[tag.slice(1)] };
      const r = registry({
        status: 404,
        reason,
        latest: tag === "v0.506.0" ? "0.505.2" : "0.457.0",
        versions: ["0.0.0-stage", tag === "v0.506.0" ? "0.505.2" : "0.457.0"],
      });
      expect(await verifyBusPublication(pack, r)).toMatchObject({
        status: "recover",
      });
      expect(r.hits).toEqual([...Array(4).fill(`${url}/${tag.slice(1)}`), url]);
      expect(r.waits).toEqual([1000, 2000, 4000]);
      const final = registry({ status: 404 });
      await expect(
        verifyBusPublication(pack, { ...final, recovery: undefined }),
      ).rejects.toThrow(/missing on npm/);
      expect(final.hits).not.toContain(url);
    },
  );

  it.each([
    { latest: "0.507.0" },
    { latest: "0.506.0" },
    { latest: "0.0.0-stage", versions: ["0.0.0-stage", "0.505.0"] },
    { latest: "0.505.0", versions: ["0.0.0-stage"] },
    {
      latest: "0.505.0",
      versions: ["0.0.0-stage", "0.505.0", "0.506.0-rc.1"],
    },
    { latest: "0.505.0", versions: ["0.505.0", "0.506.0"] },
    { latest: "0.505.0", versions: ["0.505.0", "0.510.0"] },
    { latest: "0.505.0", versions: [] },
    { latest: "invalid" },
    { attempt: "2" },
    { reason: "refused" },
    { reason: "409" },
  ])(
    "holds a missing version on unsafe or exhausted recovery %o",
    async (args) => {
      await expect(
        verifyBusPublication(
          { ...p, tag: "v0.506.0" },
          registry({ status: 404, ...args }),
        ),
      ).rejects.toThrow();
    },
  );

  it("does not turn a mixture of timeouts and 404s into evidence of absence", async () => {
    const r = registry({ status: 404 });
    const read = r.fetch;
    let n = 0;
    r.fetch = async (input, init) => {
      if (!n++) throw new DOMException("timeout", "TimeoutError");
      return read(input, init);
    };
    await expect(
      verifyBusPublication({ ...p, tag: "v0.506.0" }, r),
    ).rejects.toThrow(/missing on npm/);
    expect(r.hits).toHaveLength(3);
    expect(r.hits).not.toContain(url);
  });

  it.each([401, 403, 409, 422, 429, 500, 503])(
    "HTTP %s is neither delivery nor absence",
    async (status) => {
      const r = registry({ status });
      await expect(verifyBusPublication(p, r)).rejects.toThrow(
        `HTTP ${status}`,
      );
      expect(r.hits).toHaveLength(status >= 500 ? 4 : 1);
      expect(r.hits).not.toContain(url);
    },
  );

  it.each([
    {},
    { ...meta, errors: [{ message: "partial" }] },
    { version: g.version },
    { ...meta, name: "unrelated" },
    { ...meta, version: "0.186.1" },
    { ...meta, oaBus: {} },
    { ...meta, gitHead: "a".repeat(40) },
    { ...meta, dist: { ...meta.dist, integrity: "sha512-hostile" } },
    {
      ...meta,
      dist: { ...meta.dist, tarball: "https://example.invalid/evil" },
    },
  ])("rejects conflicting metadata before following links", async (record) => {
    const r = registry({ record });
    await expect(verifyBusPublication(p, r)).rejects.toThrow(/conflicting/);
    expect(r.hits).toEqual([`${url}/${g.version}`]);
  });

  it("retries an interrupted tarball stream within the evidence budget", async () => {
    vi.useFakeTimers({ now: GOLDEN_NOW });
    const r = registry();
    const read = r.fetch;
    let attempts = 0;
    r.fetch = async (input, init) => {
      if (String(input) === tarballUrl(g.version) && attempts++ === 0) {
        return new Response(
          new ReadableStream({
            start(controller) {
              controller.error(
                Object.assign(new Error("reset"), { code: "ECONNRESET" }),
              );
            },
          }),
        );
      }
      return read(input, init);
    };
    expect((await verifyBusPublication(p, r)).status).toBe("verified");
    expect(r.waits).toEqual([1000]);
    expect(attempts).toBe(2);
  });

  it.each([401, 403, 404, 429, 503])(
    "an evidence HTTP %i cannot authorize recovery",
    async (status) => {
      const r = registry();
      const read = r.fetch;
      r.fetch = async (input, init) =>
        String(input) === attestationsUrl(g.version)
          ? new Response(null, { status })
          : read(input, init);
      await expect(verifyBusPublication(p, r)).rejects.toThrow(
        `HTTP ${status}`,
      );
      expect(r.waits.length).toBe(status === 503 ? 3 : 0);
      expect(r.hits).not.toContain(url);
    },
  );

  it("rejects a matching version and metadata when a byte was changed", async () => {
    const altered = Buffer.from(g.tarball);
    altered[20] ^= 1;
    await expect(
      verifyBusPublication(p, registry({ tarball: altered })),
    ).rejects.toThrow(/bytes differ/);
  });

  it("rejects forged metadata even when it agrees with the expected commit", async () => {
    vi.useFakeTimers({ now: GOLDEN_NOW });
    const sha = "b".repeat(40);
    const r = registry({ record: { ...meta, oaBus: { commit: sha } } });
    await expect(verifyBusPublication({ ...p, sha }, r)).rejects.toThrow(
      /signed release identity/,
    );
  });

  it("does not recover a version with absent or untrusted provenance", async () => {
    vi.useFakeTimers({ now: GOLDEN_NOW });
    for (const proof of [
      {},
      { attestations: [] },
      {
        attestations: [
          { predicateType: "https://slsa.dev/provenance/v1", bundle: {} },
        ],
      },
    ]) {
      const r = registry({ proof });
      await expect(verifyBusPublication(p, r)).rejects.toThrow(
        /no_attestation|proof_failed/,
      );
      expect(r.hits).not.toContain(url);
    }
  });

  it.each([
    { tag: "v1.0.0-rc.1" },
    { sha: "" },
    { sha256: "0" },
    { sha512: "?" },
  ])("refuses an incomplete pack identity %o", async (bad) => {
    const r = registry();
    await expect(verifyBusPublication({ ...p, ...bad }, r)).rejects.toThrow(
      /invalid/,
    );
    expect(r.hits).toEqual([]);
  });
});
