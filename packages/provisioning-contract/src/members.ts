// The hosted membership index sync (open-artifacts-cloud#849 Slice 3): what an
// install sends the platform through the LoginGate binding. One definition
// both repos use; the cloud route (apps/provisioning routes/members.ts) keeps
// an identical local copy until it pins this.
//
// The platform never receives an address. The install sends h1 =
// HMAC-SHA256(MEMBER_HASH_KEY, "oa-member-v1:" + normalized address), lowercase
// hex; the platform stores a second HMAC of h1 and never h1 itself. The body
// names no install: the gate stamps it. The body is signed with one of the
// install's registry keys (x-oa-kid and x-oa-sig over path, kid and the exact
// body text).
import { z } from "zod";

/** The gate's fixed route for the sync (POST, JSON). */
export const MEMBER_SYNC_PATH = "/members/sync";

/** At most this many entries (upserts plus removes) in one request. */
export const MEMBER_SYNC_MAX_ENTRIES = 60;
/** At most this many bytes in the serialized body (under the gate's 8192). */
export const MEMBER_SYNC_MAX_BYTES = 7680;

/** h1: 64 lowercase hex characters. */
export const MEMBER_H1_RE = /^[0-9a-f]{64}$/;
/** A request nonce: 16 to 64 URL-safe characters, never reused by an install. */
export const MEMBER_NONCE_RE = /^[A-Za-z0-9_-]{16,64}$/;
/** A full sync's generation: 16 lowercase hex characters. */
export const MEMBER_GEN_RE = /^[0-9a-f]{16}$/;

export const MemberSyncUpsertSchema = z.strictObject({
  h1: z.string().regex(MEMBER_H1_RE),
  role: z.enum(["owner", "admin", "member"]),
  status: z.enum(["active", "suspended", "restricted"]),
});
export type MemberSyncUpsert = z.infer<typeof MemberSyncUpsertSchema>;

/** POST /members/sync: exactly these keys. Full-only fields are null in a delta. */
export const MemberSyncBodySchema = z
  .strictObject({
    /** ms since the epoch; the platform refuses a skew past ASSERTION_SKEW_MS. */
    ts: z.number().finite(),
    nonce: z.string().regex(MEMBER_NONCE_RE),
    mode: z.enum(["delta", "full"]),
    gen: z.string().regex(MEMBER_GEN_RE).nullable(),
    page: z.number().int().min(0).nullable(),
    last: z.boolean().nullable(),
    /** The sign-in methods this install offers (authProviders), always sent. */
    methods: z
      .array(z.enum(["google", "email"]))
      .max(2)
      .refine((m) => new Set(m).size === m.length, "duplicate method"),
    upserts: z.array(MemberSyncUpsertSchema).max(MEMBER_SYNC_MAX_ENTRIES),
    removes: z
      .array(z.string().regex(MEMBER_H1_RE))
      .max(MEMBER_SYNC_MAX_ENTRIES),
  })
  .superRefine((b, ctx) => {
    if (b.upserts.length + b.removes.length > MEMBER_SYNC_MAX_ENTRIES)
      ctx.addIssue({ code: "custom", message: "too many entries" });
    if (b.mode === "full") {
      if (b.removes.length > 0)
        ctx.addIssue({ code: "custom", message: "removes in a full sync" });
      if (b.gen === null || b.page === null || b.last === null)
        ctx.addIssue({ code: "custom", message: "full needs gen, page, last" });
    } else if (b.gen !== null || b.page !== null || b.last !== null) {
      ctx.addIssue({ code: "custom", message: "delta has no gen, page, last" });
    }
    if (
      new TextEncoder().encode(JSON.stringify(b)).length > MEMBER_SYNC_MAX_BYTES
    )
      ctx.addIssue({ code: "custom", message: "body too large" });
  });
export type MemberSyncBody = z.infer<typeof MemberSyncBodySchema>;

/** POST /members/sync -> 200: a delta's count or a full page's progress. */
export const MemberSyncResponseSchema = z.union([
  z.strictObject({ ok: z.literal(true), applied: z.number().int().min(0) }),
  z.strictObject({
    ok: z.literal(true),
    page: z.number().int().min(0),
    done: z.boolean(),
  }),
]);
export type MemberSyncResponse = z.infer<typeof MemberSyncResponseSchema>;
