// The scheduler checks this at admission. The provisioner repeats the same
// check with fresh database reads under its lease, before each transition.
// No API principal or ordinary scheduler job receives these rights.
import { z } from "zod";
import { parseTestInstallActorKey } from "./authz.js";
import { bodyHash, canonicalJson } from "./bodyhash.js";
import { InstallStateSchema } from "./enums.js";
import { InstallIdSchema, JobIdSchema, TokenIdSchema } from "./ids.js";
import { InstallTopologySchema } from "./inventory.js";
import { SlugSchema, VersionSchema } from "./schemas.js";
import { STAGING_FIXTURE_ACTOR } from "./system.js";

const epoch = z.int().nonnegative();
const id = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
const staging = z.literal("staging");
// Authentication alone is insufficient. A matching trusted test create is
// also required below, including for historical admin and token creates.
const creator = z
  .string()
  .max(260)
  .refine(
    (value) =>
      /^oidc:\d{1,32}$/.test(value) ||
      parseTestInstallActorKey(value)?.mode === "create" ||
      (value.startsWith("token:") &&
        TokenIdSchema.safeParse(value.slice(6)).success) ||
      (value.startsWith("admin:") &&
        z.email().safeParse(value.slice(6)).success),
  );

const identity = {
  environment: staging,
  installId: InstallIdSchema,
  signupId: JobIdSchema,
  slug: SlugSchema,
  topology: InstallTopologySchema,
  createdBy: creator,
};
const lease = {
  ...identity,
  generation: z.int().positive(),
  leaseId: id,
  /** End of the last test reservation, or the disposable fixture's TTL, in epoch ms. */
  expiresAt: epoch,
};
export const StagingFixtureLeaseSchema = z.discriminatedUnion("roleState", [
  z.strictObject({
    ...lease,
    roleState: z.literal("disposable"),
    runId: id,
  }),
  z.strictObject({
    ...lease,
    roleState: z.enum(["retained", "retiring"]),
    role: id,
  }),
]);
export type StagingFixtureLease = z.infer<typeof StagingFixtureLeaseSchema>;

/** An immutable claim on one generation, never a request by slug. */
export const StagingFixtureJobSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("upgrade"),
    lease: StagingFixtureLeaseSchema,
    from: VersionSchema,
    to: VersionSchema,
  }),
  z.strictObject({
    kind: z.enum(["delete", "purge", "discard"]),
    lease: StagingFixtureLeaseSchema,
  }),
]);
export type StagingFixtureJob = z.infer<typeof StagingFixtureJobSchema>;

export function stagingFixtureJobBodyHash(job: StagingFixtureJob) {
  const claim = StagingFixtureJobSchema.parse(job);
  return bodyHash(STAGING_FIXTURE_ACTOR.key, claim.lease.installId, claim);
}

/**
 * Trusted inputs only. Resolve the environment of the actual database and
 * origin independently of OA_ENV. Read registration from the fixture registry,
 * ownership from the verified create job, and state from the target install.
 * Never populate this record from the job arguments or a caller's labels.
 */
const Evidence = z.object({
  actor: z.object({
    kind: z.literal(STAGING_FIXTURE_ACTOR.kind),
    key: z.literal(STAGING_FIXTURE_ACTOR.key),
  }),
  environment: staging,
  databaseEnvironment: staging,
  originEnvironment: staging,
  now: epoch,
  registration: StagingFixtureLeaseSchema,
  create: z.object({
    environment: staging,
    kind: z.literal("create"),
    id: JobIdSchema,
    installId: InstallIdSchema,
    actorKind: z.enum(["oidc", "token", "admin", "test-admin"]),
    actorKey: creator,
    status: z.enum(["done", "failed"]),
    testOwned: z.literal(true),
  }),
  install: z.object({
    ...identity,
    state: InstallStateSchema,
    allocated: z.boolean(),
    version: VersionSchema.nullable(),
    closedAt: epoch.nullable(),
    purgeAt: epoch.nullable(),
  }),
  /** Explicit allowlist or exact registered role binding, plus a final idle check. */
  allowlisted: z.literal(true),
  idle: z.literal(true),
  otherLiveJob: z.literal(false),
  operatorHold: z.literal(false),
  migrationHeld: z.literal(false),
});
export type StagingFixtureEvidence = z.input<typeof Evidence>;

/** Ordinary and retained installs keep the seven-day deletion grace. */
export const STAGING_DISPOSABLE_GRACE_MS = 10 * 60_000;
const ordinaryGraceMs = 7 * 86_400_000;

type Decision =
  | { ok: false; code: "forbidden" }
  | { ok: true; kind: "upgrade" | "purge" | "discard" }
  | { ok: true; kind: "delete"; graceMs: number };
const deny = { ok: false, code: "forbidden" } as const;

function forward(from: string, to: string) {
  const target = to.split(".").map(Number);
  for (const [i, part] of from.split(".").entries()) {
    const delta = target[i] - Number(part);
    if (delta !== 0) return delta > 0;
  }
  return false;
}

/** Does not broaden TRANSITIONS, authorize(), or SYSTEM_JOB_KINDS. */
export function authorizeStagingFixtureJob(
  job: unknown,
  evidence: unknown,
): Decision {
  const request = StagingFixtureJobSchema.safeParse(job);
  const proof = Evidence.safeParse(evidence);
  if (!request.success || !proof.success) return deny;
  const claim = request.data;
  const { registration: current, create, install, now } = proof.data;
  const creatorKind =
    create.actorKind === "test-admin" ? "admin" : create.actorKind;
  if (
    canonicalJson(claim.lease) !== canonicalJson(current) ||
    current.expiresAt > now ||
    create.id !== current.signupId ||
    create.installId !== current.installId ||
    !create.actorKey.startsWith(`${creatorKind}:`) ||
    create.actorKey !== current.createdBy ||
    install.installId !== current.installId ||
    install.signupId !== current.signupId ||
    install.createdBy !== current.createdBy ||
    install.slug !== current.slug ||
    install.topology !== current.topology
  )
    return deny;

  const disposable = current.roleState === "disposable";
  if (disposable && !/^(?:t-|rl-n-|mt-test-)/.test(current.slug)) return deny;
  if (
    create.actorKind === "oidc" &&
    (current.slug.startsWith("t-") ||
      current.createdBy.includes(":test-install"))
  ) {
    const owner = parseTestInstallActorKey(current.createdBy);
    if (
      owner?.mode !== "create" ||
      !disposable ||
      !current.slug.startsWith("t-") ||
      owner.runId !== current.runId
    )
      return deny;
  }

  if (claim.kind === "upgrade") {
    return current.roleState === "retained" &&
      current.topology === "dedicated" &&
      create.status === "done" &&
      install.state === "active" &&
      install.allocated &&
      install.version === claim.from &&
      forward(claim.from, claim.to)
      ? { ok: true, kind: "upgrade" }
      : deny;
  }
  if (current.roleState === "retained") return deny;
  if (install.state === "failed" && create.status === "failed") {
    // A failed create reserves an ID even before it allocates resources.
    // Once allocated it needs the managed purge, never a bare discard.
    const kind = install.allocated ? "purge" : "discard";
    return claim.kind === kind ? { ok: true, kind } : deny;
  }
  if (create.status !== "done" || !install.allocated) return deny;
  const graceMs = disposable ? STAGING_DISPOSABLE_GRACE_MS : ordinaryGraceMs;
  if (claim.kind === "delete" && install.state === "active")
    return { ok: true, kind: "delete", graceMs };
  if (
    claim.kind === "purge" &&
    install.state === "deleting" &&
    install.closedAt !== null &&
    install.closedAt >= current.expiresAt &&
    install.purgeAt !== null &&
    install.purgeAt >= install.closedAt + graceMs &&
    now >= install.purgeAt
  )
    return { ok: true, kind: "purge" };
  return deny;
}
