import {
  NOTES_PATH,
  type OnBehalfOf,
  parseSharing,
  REQUESTS_PATH,
  type ShareNote,
  type SharingPayload,
  type SharingVerification,
  sharingNonce,
  sharingOrigin,
  signSharing,
  verifySharing,
} from "@oa/auth-core/sharing";
import { describe, expect, it, vi } from "vitest";
import { keyId, publicFromPkcs8, signTranscript } from "../src/ed25519.js";

// RFC 8032 §7.1, test 1. Expected signatures computed independently with
// Node's native crypto.sign(null, bytes, key), over compact UTF-8 bytes.
const pkcs8 = Buffer.from(
  "302e020100300506032b6570042204209d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60",
  "hex",
).toString("base64url");
const x = Buffer.from(
  "d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a",
  "hex",
).toString("base64url");
const note = {
  v: 1,
  type: "ShareNote",
  iss: "https://alice.example.com",
  aud: "bob@example.net",
  kid: "If4x36FUomFia_hU",
  iat: 1797120000,
  nonce: "AQIDBAUGBwgJCgsMDQ4PEA",
  grant: "3R8W9tZx4jYq2KmN",
  rev: 1,
  artifact: "Zm2yFg3kMAVXtAHz",
  sender: "alice@example.com",
  event: "grant",
  role: "editor",
  title: "Q3 plan",
} as const satisfies ShareNote;
const read = {
  v: 1,
  type: "OnBehalfOf",
  iss: "https://bob.example.net",
  aud: "https://alice.example.com",
  kid: "If4x36FUomFia_hU",
  iat: 1797120001,
  nonce: "ERITFBUWFxgZGhscHR4fIA",
  grant: "3R8W9tZx4jYq2KmN",
  rev: 1,
  artifact: "Zm2yFg3kMAVXtAHz",
  subject: "bob@example.net",
  op: "read",
  version: null,
  path: null,
  agent: null,
} as const satisfies OnBehalfOf;
const noteSig =
  "wiSLLbYPa4tNzb69KS1wrfXLWtYM1JjG4R8Qhm58dAca3_GVHhXx-2xcHlE9F8NoJbwsRdM1WnqiQwAMHRdlBQ";
const readSig =
  "wijjuRfn5b7ze6YaZVu0cHFlXwa4TDnXF7pL2lVd4nK_xKYvYRGbj_j9QVfnvAjfsP1oTvRhl8X-ly73DZxtCA";
const noteWire = JSON.stringify({ payload: note, sig: noteSig });
const readWire = JSON.stringify({ payload: read, sig: readSig });
function verifier(p: SharingPayload): SharingVerification {
  const seen = new Set<string>();
  return {
    issuer: p.iss,
    audience: p.aud,
    now: p.iat,
    path: p.type === "ShareNote" ? NOTES_PATH : REQUESTS_PATH,
    vouch: {
      key: async () => x,
      home: async (iss, email) =>
        iss === p.iss &&
        email === (p.type === "ShareNote" ? p.sender : p.subject),
    },
    claim: async (issuer, nonce) => {
      const k = `${issuer} ${nonce}`;
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    },
  };
}

describe("cross-instance sharing v1", () => {
  it("matches the two pinned wire vectors regardless of input insertion order", async () => {
    for (const [p, wire] of [
      [note, noteWire],
      [read, readWire],
    ] as const) {
      const reversed = Object.fromEntries(
        Object.entries(p).reverse(),
      ) as SharingPayload;
      expect(await signSharing(reversed, pkcs8)).toBe(wire);
      expect(
        await verifySharing(new TextEncoder().encode(wire), verifier(p)),
      ).toEqual({ payload: p, verifiedHome: true });
    }
  });
  it("round trips all supported operations and roles", async () => {
    const inputs: SharingPayload[] = [
      { ...note, title: "🔐".repeat(128), role: "viewer" },
      { ...note, title: '"é" <b>', role: "commenter" },
      { ...note, event: "revoke", title: "", role: null, rev: 2 },
      { ...read, op: "accept" },
      { ...read, op: "file", version: 42, path: "assets/img-1.0.png" },
    ];
    for (const p of inputs) {
      const wire = await signSharing(p, pkcs8);
      expect(parseSharing(wire)).toEqual(p);
      expect((await verifySharing(wire, verifier(p)))?.payload).toEqual(p);
    }
  });
  it("rejects cross-protocol, cross-path and changed-field signatures before claiming a nonce", async () => {
    const opts = verifier(read);
    opts.claim = vi.fn(opts.claim);
    opts.vouch.home = vi.fn(opts.vouch.home);
    for (const prefix of [
      `oa-redeem-v1\nPOST\n${REQUESTS_PATH}`,
      `oa-xshare-v1\nGET\n${REQUESTS_PATH}`,
      `oa-xshare-v1\nPOST\n${NOTES_PATH}`,
    ]) {
      const sig = await signTranscript(
        pkcs8,
        `${prefix}\n${JSON.stringify(read)}`,
      );
      expect(
        await verifySharing(JSON.stringify({ payload: read, sig }), opts),
      ).toBeNull();
    }
    for (const patch of [
      { subject: "eve@example.net" },
      { rev: 2 },
      { iat: read.iat + 1 },
      { artifact: note.grant },
      { grant: note.artifact },
      { nonce: note.nonce },
      { op: "accept" },
    ]) {
      expect(
        await verifySharing(
          JSON.stringify({ payload: { ...read, ...patch }, sig: readSig }),
          opts,
        ),
      ).toBeNull();
    }
    expect(opts.claim).not.toHaveBeenCalled();
    expect(opts.vouch.home).not.toHaveBeenCalled();
  });
  it("requires independent matching route, issuer and destination before key resolution", async () => {
    const opts = verifier(note);
    opts.vouch.key = vi.fn(opts.vouch.key);
    for (const patch of [
      { path: REQUESTS_PATH },
      { path: `${NOTES_PATH}?x` },
      { issuer: read.iss },
      { audience: "eve@example.net" },
      { now: NaN },
      { now: note.iat + 0.1 },
    ])
      expect(await verifySharing(noteWire, { ...opts, ...patch })).toBeNull();
    expect(opts.vouch.key).not.toHaveBeenCalled();
  });
  it.each([-61, -60, 0, 60, 61])("bounds skew at %i seconds", async (delta) => {
    const result = await verifySharing(readWire, {
      ...verifier(read),
      now: read.iat + delta,
    });
    expect(!!result).toBe(Math.abs(delta) <= 60);
  });
  it("claims once across concurrent requests, retains through expiry, permits fresh retries", async () => {
    const opts = verifier(read);
    opts.claim = vi.fn(opts.claim);
    const responses = await Promise.all(
      Array.from({ length: 10 }, () => verifySharing(readWire, opts)),
    );
    expect(responses.filter(Boolean)).toHaveLength(1);
    expect(opts.claim).toHaveBeenCalledWith(
      read.iss,
      read.nonce,
      read.iat + 120,
    );
    const nonce = sharingNonce();
    expect(nonce).not.toBe(sharingNonce());
    expect(Buffer.from(nonce, "base64url")).toHaveLength(16);
    expect(
      await verifySharing(await signSharing({ ...read, nonce }, pkcs8), opts),
    ).toBeTruthy();
  });
  it("refuses readers with no home, while marking mismatched senders unverified", async () => {
    const vouch = { key: async () => x, home: async () => false };
    expect(
      await verifySharing(readWire, { ...verifier(read), vouch }),
    ).toBeNull();
    expect(await verifySharing(noteWire, { ...verifier(note), vouch })).toEqual(
      { payload: note, verifiedHome: false },
    );
  });
  it("fails closed on verifier and replay-store outages", async () => {
    const fail = async () => {
      throw new Error("offline");
    };
    for (const p of [note, read]) {
      const wire = await signSharing(p, pkcs8);
      const opts = verifier(p);
      for (const patch of [
        { claim: fail },
        { vouch: { ...opts.vouch, key: fail } },
        { vouch: { ...opts.vouch, home: fail } },
      ]) {
        expect(await verifySharing(wire, { ...opts, ...patch })).toBeNull();
      }
    }
  });
  it("checks key identity and validity at signing and verification, including rotation overlap", async () => {
    const second = Buffer.concat([
      Buffer.from("302e020100300506032b657004220420", "hex"),
      Buffer.alloc(32, 7),
    ]).toString("base64url");
    const next = await publicFromPkcs8(second);
    const kid = await keyId(next);
    await expect(signSharing(read, second)).rejects.toThrow();
    const nextWire = await signSharing(
      { ...read, kid, nonce: sharingNonce() },
      second,
    );
    const opts = verifier(read);
    opts.now += 1;
    opts.vouch.key = async (_iss, k) => (k === kid ? next : x);
    expect(await verifySharing(readWire, opts)).toBeTruthy();
    expect(await verifySharing(nextWire, opts)).toBeTruthy();
    for (const resolve of [
      () => null,
      () => next,
      () => `${x}=`,
      (t: number) => (t === read.iat ? null : x),
      (t: number) => (t === read.iat ? x : null),
    ]) {
      const fresh = verifier(read);
      fresh.vouch.key = async (_iss, _kid, t) => resolve(t);
      expect(
        await verifySharing(readWire, { ...fresh, now: opts.now }),
      ).toBeNull();
    }
  });
  it("rejects noncanonical encodings and invalid UTF-8", () => {
    for (const wire of [
      "null",
      "[]",
      "{",
      ` ${noteWire}`,
      `${noteWire}\n`,
      `\ufeff${noteWire}`,
      noteWire.replace('"v":1', '"v":1,"v":1'),
      noteWire.replace('"v":1', '"v":1.0'),
      noteWire.replace("plan", "pl\\u0061n"),
      noteWire.replace(noteSig, `${noteSig}=`),
      noteWire.replace(noteSig, `${noteSig.slice(0, -1)}R`),
      noteWire.replace('{"payload":', '{"extra":true,"payload":'),
      JSON.stringify({ sig: noteSig, payload: note }),
      "x".repeat(8193),
      new Uint8Array([0xc3, 0x28]),
      Buffer.concat([Buffer.from([239, 187, 191]), Buffer.from(noteWire)]),
    ])
      expect(parseSharing(wire)).toBeNull();
  });
  it("refuses unknown or malformed note fields on both paths", async () => {
    for (const patch of [
      { v: 2 },
      { type: "share" },
      { iat: -1 },
      { iat: Number.MAX_SAFE_INTEGER },
      { rev: 0 },
      { rev: 1.5 },
      { kid: "bad" },
      { nonce: "bad" },
      { nonce: `${note.nonce.slice(0, -1)}B` },
      { grant: "0".repeat(16) },
      { artifact: null },
      { aud: "Bob@example.net" },
      { sender: " alice@example.com" },
      { sender: "a@b,com" },
      { role: "admin" },
      { event: "revoke" },
      { role: null },
      { title: "é".repeat(257) },
      { title: "\u202eabc" },
      { title: "\n" },
      { title: "\ud800" },
      { agent: null },
    ]) {
      const payload = { ...note, ...patch };
      expect(
        parseSharing(JSON.stringify({ payload, sig: noteSig })),
      ).toBeNull();
      await expect(
        signSharing(payload as SharingPayload, pkcs8),
      ).rejects.toThrow();
    }
  });
  it("refuses unexpected reader privileges and unsafe files", () => {
    for (const patch of [
      { op: "edit" },
      { agent: "bot" },
      { subject: "bob" },
      { aud: read.iss },
      { path: "a" },
      { version: 1 },
      { op: "file", path: "a", version: 0 },
      ...[
        "",
        "/etc",
        "..",
        "a/../b",
        "./a",
        "a//b",
        "a\\b",
        "%2f",
        "é",
        "a?q",
        "a#b",
        "a".repeat(513),
      ].map((path) => ({ op: "file", version: 1, path })),
    ]) {
      expect(
        parseSharing(
          JSON.stringify({ payload: { ...read, ...patch }, sig: readSig }),
        ),
      ).toBeNull();
    }
  });
  it.each([
    "http://peer.com",
    "https://Peer.com",
    "https://peer.com:443",
    "https://peer.com:8443",
    "https://peer.com/",
    "https://peer.com?",
    "https://peer.com#",
    "https://peer.com.",
    "https://me@peer.com",
    "https://127.0.0.1",
    "https://[::1]",
    "https://localhost",
    "https://a.internal",
    "https://a.local",
    "https://169.254.169.254",
    "https://0x7f000001",
    "https://%61.example.com",
    "https://a..com",
    "https://a.com\n",
  ])("rejects origin %s", (origin) => {
    expect(sharingOrigin(origin)).toBe(false);
  });
});
