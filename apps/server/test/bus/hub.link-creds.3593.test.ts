// #3593: BusHub.linkVerdict / linkReport. A credential that linked once is
// must-link; a proof-less write call of it is recorded (a ring of 50); one
// that never linked is not. Injected clock, no sleeps.
import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { BusHub } from "../../src/bus/hub.js";
import { LINK_MISSES_MAX, LINK_TOUCH_MS } from "../../src/bus/link-creds.js";
import { e } from "./helpers.js";

type Stub = DurableObjectStub<BusHub>;
const ns = () => e.BUS_HUB as DurableObjectNamespace<BusHub>;
const fresh = (): Stub => ns().get(ns().newUniqueId());
const clock = (h: Stub, ms: number) =>
  runInDurableObject(h, (i: BusHub) => BusHub.setTestClock(i, ms));
const T0 = 1_800_000_000_000;

describe("link verdicts on the hub (#3593)", () => {
  it("a cred that never linked is not must-link and records nothing", async () => {
    const h = fresh();
    await clock(h, T0);
    expect(
      await h.linkVerdict({
        cred: "token:a",
        linked: false,
        call: true,
        why: "no_proof",
      }),
    ).toEqual({ mustLink: false });
    expect(await h.linkReport()).toEqual({ creds: [], misses: [] });
  });

  it("a linked call makes the cred must-link; a later proof-less write call is a miss", async () => {
    const h = fresh();
    await clock(h, T0);
    expect(
      await h.linkVerdict({
        cred: "grant:g1",
        linked: true,
        ref: "id1",
        call: false,
      }),
    ).toEqual({ mustLink: true });
    await clock(h, T0 + 1000);
    expect(
      await h.linkVerdict({
        cred: "grant:g1",
        linked: false,
        call: true,
        why: "no_proof",
      }),
    ).toEqual({ mustLink: true });
    // A proof-less call that is not a write call is must-link but no miss.
    await h.linkVerdict({
      cred: "grant:g1",
      linked: false,
      call: false,
      why: "no_proof",
    });
    const r = await h.linkReport();
    expect(r.creds).toEqual([
      {
        cred: "grant:g1",
        first_linked_at: T0,
        last_linked_at: T0,
        last_ref: "id1",
      },
    ]);
    expect(r.misses).toEqual([
      { at: T0 + 1000, cred: "grant:g1", why: "no_proof", outstanding: true },
    ]);
  });

  it("a relink on the same ref inside the touch window clears the miss, even at the same millisecond (#3593 review)", async () => {
    const h = fresh();
    await clock(h, T0);
    await h.linkVerdict({
      cred: "token:r",
      linked: true,
      ref: "id1",
      call: false,
    });
    // Same clock for all three events: order, not time, decides.
    await h.linkVerdict({
      cred: "token:r",
      linked: false,
      call: true,
      why: "unbound",
    });
    expect((await h.linkReport()).misses.map((m) => m.outstanding)).toEqual([
      true,
    ]);
    await h.linkVerdict({
      cred: "token:r",
      linked: true,
      ref: "id1",
      call: false,
    });
    expect((await h.linkReport()).misses.map((m) => m.outstanding)).toEqual([
      false,
    ]);
    // A later miss is outstanding again.
    await clock(h, T0 + 5);
    await h.linkVerdict({
      cred: "token:r",
      linked: false,
      call: true,
      why: "no_proof",
    });
    expect((await h.linkReport()).misses.map((m) => m.outstanding)).toEqual([
      true,
      false,
    ]);
  });

  it("a miss of a credential past the report's 200-cred cap still reads as outstanding (#3593 review)", async () => {
    const h = fresh();
    await clock(h, T0);
    await h.linkVerdict({
      cred: "token:old",
      linked: true,
      ref: "o",
      call: false,
    });
    await h.linkVerdict({
      cred: "token:old",
      linked: false,
      call: true,
      why: "no_proof",
    });
    for (let i = 0; i < 205; i += 1) {
      await clock(h, T0 + 1000 + i);
      await h.linkVerdict({
        cred: `token:n${i}`,
        linked: true,
        ref: "n",
        call: false,
      });
    }
    const r = await h.linkReport();
    expect(r.creds).toHaveLength(200);
    expect(r.creds.some((c) => c.cred === "token:old")).toBe(false);
    expect(r.misses).toEqual([
      { at: T0, cred: "token:old", why: "no_proof", outstanding: true },
    ]);
  });

  it("a cred shape other than grant:<id> or token:<id> is ignored", async () => {
    const h = fresh();
    expect(
      await h.linkVerdict({
        cred: "oa_pat_secret value",
        linked: true,
        call: true,
      }),
    ).toEqual({ mustLink: false });
    expect((await h.linkReport()).creds).toEqual([]);
  });

  it("a linked call rewrites its row at most once per LINK_TOUCH_MS, keeping first_linked_at", async () => {
    const h = fresh();
    await clock(h, T0);
    await h.linkVerdict({
      cred: "token:t",
      linked: true,
      ref: "r",
      call: true,
    });
    await clock(h, T0 + LINK_TOUCH_MS - 1);
    await h.linkVerdict({
      cred: "token:t",
      linked: true,
      ref: "r",
      call: true,
    });
    expect((await h.linkReport()).creds[0]?.last_linked_at).toBe(T0);
    await clock(h, T0 + LINK_TOUCH_MS);
    await h.linkVerdict({
      cred: "token:t",
      linked: true,
      ref: "r2",
      call: true,
    });
    const c = (await h.linkReport()).creds[0];
    expect(c).toMatchObject({
      first_linked_at: T0,
      last_linked_at: T0 + LINK_TOUCH_MS,
      last_ref: "r2",
    });
  });

  it("keeps only the last LINK_MISSES_MAX misses, newest first", async () => {
    const h = fresh();
    await clock(h, T0);
    await h.linkVerdict({ cred: "token:t", linked: true, call: true });
    for (let i = 1; i <= LINK_MISSES_MAX + 5; i++) {
      await clock(h, T0 + i);
      await h.linkVerdict({
        cred: "token:t",
        linked: false,
        call: true,
        why: "no_proof",
      });
    }
    const { misses } = await h.linkReport();
    expect(misses).toHaveLength(LINK_MISSES_MAX);
    expect(misses[0]?.at).toBe(T0 + LINK_MISSES_MAX + 5);
    expect(misses.at(-1)?.at).toBe(T0 + 6);
  });
});
