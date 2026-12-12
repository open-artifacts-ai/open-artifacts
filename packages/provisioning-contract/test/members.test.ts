// The membership index sync body (open-artifacts-cloud#849 Slice 3).
import { describe, expect, it } from "vitest";
import {
  MEMBER_SYNC_MAX_BYTES,
  MEMBER_SYNC_MAX_ENTRIES,
  MEMBER_SYNC_PATH,
  MemberSyncBodySchema,
  MemberSyncResponseSchema,
} from "../src/members.js";

const h = (n: number) => n.toString(16).padStart(64, "0");
const delta = {
  ts: 1765400000000,
  nonce: "abcdefghijklmnopqrstuv",
  mode: "delta",
  gen: null,
  page: null,
  last: null,
  methods: ["google", "email"],
  upserts: [{ h1: h(1), role: "member", status: "active" }],
  removes: [h(2)],
};
const full = {
  ...delta,
  mode: "full",
  gen: "0123456789abcdef",
  page: 0,
  last: false,
  removes: [],
};

describe("member sync body", () => {
  it("the route", () => expect(MEMBER_SYNC_PATH).toBe("/members/sync"));

  it("accepts a delta and a full page", () => {
    expect(MemberSyncBodySchema.safeParse(delta).success).toBe(true);
    expect(MemberSyncBodySchema.safeParse(full).success).toBe(true);
  });

  it.each([
    ["an extra key", { ...delta, extra: 1 }],
    [
      "an extra upsert key",
      {
        ...delta,
        upserts: [{ h1: h(1), role: "member", status: "active", x: 1 }],
      },
    ],
    [
      "a bad h1 (uppercase)",
      {
        ...delta,
        upserts: [
          {
            h1: h(1).toUpperCase().replace(/^0+/, "A"),
            role: "member",
            status: "active",
          },
        ],
      },
    ],
    [
      "a short h1",
      { ...delta, upserts: [{ h1: "ab", role: "member", status: "active" }] },
    ],
    ["a bad remove", { ...delta, removes: ["nope"] }],
    [
      "a bad role",
      { ...delta, upserts: [{ h1: h(1), role: "guest", status: "active" }] },
    ],
    [
      "a bad status",
      { ...delta, upserts: [{ h1: h(1), role: "member", status: "removed" }] },
    ],
    ["a duplicate method", { ...delta, methods: ["google", "google"] }],
    ["an unknown method", { ...delta, methods: ["github"] }],
    ["removes in full mode", { ...full, removes: [h(2)] }],
    ["a full page with no gen", { ...full, gen: null }],
    ["a delta with a gen", { ...delta, gen: "0123456789abcdef" }],
    ["a bad gen", { ...full, gen: "XYZ" }],
    ["a short nonce", { ...delta, nonce: "short" }],
  ])("rejects %s", (_n, body) => {
    expect(MemberSyncBodySchema.safeParse(body).success).toBe(false);
  });

  it("caps entries at 60 in total", () => {
    const up = (n: number) =>
      Array.from({ length: n }, (_, i) => ({
        h1: h(i),
        role: "member",
        status: "active",
      }));
    expect(MEMBER_SYNC_MAX_ENTRIES).toBe(60);
    expect(
      MemberSyncBodySchema.safeParse({ ...delta, upserts: up(60), removes: [] })
        .success,
    ).toBe(true);
    expect(
      MemberSyncBodySchema.safeParse({ ...delta, upserts: up(61), removes: [] })
        .success,
    ).toBe(false);
    expect(
      MemberSyncBodySchema.safeParse({
        ...delta,
        upserts: up(30),
        removes: Array.from({ length: 31 }, (_, i) => h(i + 100)),
      }).success,
    ).toBe(false);
  });

  it("a full 60-entry body stays under the byte cap", () => {
    const body = {
      ...delta,
      upserts: Array.from({ length: 60 }, (_, i) => ({
        h1: h(i),
        role: "admin",
        status: "restricted",
      })),
      removes: [],
    };
    expect(new TextEncoder().encode(JSON.stringify(body)).length).toBeLessThan(
      MEMBER_SYNC_MAX_BYTES,
    );
    expect(MemberSyncBodySchema.safeParse(body).success).toBe(true);
  });
});

describe("member sync response", () => {
  it("accepts a delta count and a page answer, nothing else", () => {
    expect(
      MemberSyncResponseSchema.safeParse({ ok: true, applied: 3 }).success,
    ).toBe(true);
    expect(
      MemberSyncResponseSchema.safeParse({ ok: true, page: 1, done: false })
        .success,
    ).toBe(true);
    expect(MemberSyncResponseSchema.safeParse({ ok: true }).success).toBe(
      false,
    );
    expect(
      MemberSyncResponseSchema.safeParse({ ok: true, applied: 1, extra: 1 })
        .success,
    ).toBe(false);
  });
});
