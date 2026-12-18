import { describe, expect, it } from "vitest";
import { FIXTURE_IDS, fixtureJob } from "../src/fixtures.js";
import {
  authorize,
  canTransition,
  authorizeStagingFixtureJob as check,
  InventoryInstallSchema,
  JobSchema,
  STAGING_DISPOSABLE_GRACE_MS,
  STAGING_FIXTURE_ACTOR,
  type StagingFixtureEvidence,
  type StagingFixtureJob,
  type StagingFixtureLease,
  SYSTEM_ACTOR,
  SYSTEM_JOB_KINDS,
  stagingFixtureJobBodyHash,
  systemJobBodyHash,
  testInstallActorKey,
} from "../src/index.js";

const now = 1_800_000_000_000;
const grace = 10 * 60_000;
const denied = { ok: false, code: "forbidden" };
const fixture = {
  environment: "staging",
  installId: FIXTURE_IDS.acme,
  signupId: FIXTURE_IDS.jobLeo,
  slug: "t-build",
  topology: "dedicated",
  createdBy: testInstallActorKey("123", "45", "A".repeat(43)),
} as const;
const reservation = { generation: 7, leaseId: "test-run", expiresAt: now };
const disposable = {
  ...fixture,
  ...reservation,
  roleState: "disposable",
  runId: "45",
} as const;
const retained = {
  ...fixture,
  ...reservation,
  createdBy: "oidc:123",
  slug: "rl-fixture",
  roleState: "retained",
  role: "example",
} as const;
const retiring = { ...retained, roleState: "retiring" } as const;

function proof(
  registration: StagingFixtureLease = disposable,
): StagingFixtureEvidence {
  return {
    actor: STAGING_FIXTURE_ACTOR,
    environment: "staging",
    databaseEnvironment: "staging",
    originEnvironment: "staging",
    now,
    registration,
    create: {
      environment: "staging",
      kind: "create",
      id: registration.signupId,
      installId: registration.installId,
      actorKind: "oidc",
      actorKey: registration.createdBy,
      status: "done",
      testOwned: true,
    },
    install: {
      environment: "staging",
      installId: registration.installId,
      signupId: registration.signupId,
      topology: registration.topology,
      slug: registration.slug,
      createdBy: registration.createdBy,
      state: "active",
      allocated: true,
      version: "0.368.5",
      closedAt: null,
      purgeAt: null,
    },
    idle: true,
    allowlisted: true,
    otherLiveJob: false,
    operatorHold: false,
    migrationHeld: false,
  };
}

const upgrade = {
  kind: "upgrade",
  lease: retained,
  from: "0.368.5",
  to: "0.372.3",
} as const;
const expire = { kind: "delete", lease: disposable } as const;

function deletion() {
  const evidence = proof();
  evidence.install.state = "deleting";
  evidence.install.closedAt = now;
  evidence.now = evidence.install.purgeAt = now + grace;
  return evidence;
}

function failed(allocated: boolean) {
  const evidence = proof();
  evidence.create.status = "failed";
  evidence.install.state = "failed";
  evidence.install.allocated = allocated;
  return evidence;
}

describe("staging fixture authority at admission and recheck", () => {
  const cases: [StagingFixtureJob, StagingFixtureEvidence][] = [
    [upgrade, proof(retained)],
    [expire, proof()],
    [{ kind: "delete", lease: retiring }, proof(retiring)],
    [{ kind: "purge", lease: disposable }, deletion()],
    [{ kind: "purge", lease: disposable }, failed(true)],
    [{ kind: "discard", lease: disposable }, failed(false)],
  ];
  for (const [job, evidence] of cases) {
    it(`${job.kind} / ${job.lease.roleState} / ${evidence.install.state} checks all live evidence`, () => {
      expect(check(job, evidence)).toMatchObject({ ok: true, kind: job.kind });
      for (const change of [
        { actor: SYSTEM_ACTOR },
        { actor: { ...STAGING_FIXTURE_ACTOR, kind: "user" } },
        { environment: "prod" },
        { originEnvironment: "prod" },
        { databaseEnvironment: "prod" },
        { registration: null },
        { idle: false },
        { otherLiveJob: true },
        { operatorHold: true },
        { migrationHeld: true },
        { allowlisted: false },
        { now: now - 1 },
        { now: Number.NaN },
      ])
        expect(check(job, { ...evidence, ...change })).toEqual(denied);
      for (const change of [
        { generation: 9 },
        { leaseId: "renewal" },
        { expiresAt: now + 1 },
        { expiresAt: now - 1 },
        { roleState: "unknown" },
        { environment: "prod" },
        { createdBy: "oidc:999" },
        { installId: FIXTURE_IDS.leo },
        { signupId: FIXTURE_IDS.jobBroken },
        { topology: "shared" },
      ]) {
        const lease = { ...job.lease, ...change };
        expect(check({ ...job, lease }, evidence)).toEqual(denied);
        expect(check(job, { ...evidence, registration: lease })).toEqual(
          denied,
        );
      }
      for (const change of [
        { environment: "prod" },
        { kind: "retry" },
        { actorKind: "user" },
        { actorKind: "system" },
        { actorKind: "token" },
        { testOwned: false },
        { id: FIXTURE_IDS.jobBroken },
        { actorKey: "oidc:999" },
        { installId: FIXTURE_IDS.leo },
      ])
        expect(
          check(job, {
            ...evidence,
            create: { ...evidence.create, ...change },
          }),
        ).toEqual(denied);
      for (const change of [
        { environment: "prod" },
        { installId: FIXTURE_IDS.leo },
        { slug: "t-other" },
        { signupId: FIXTURE_IDS.jobBroken },
        { createdBy: "oidc:999" },
        { topology: "shared" },
      ])
        expect(
          check(job, {
            ...evidence,
            install: { ...evidence.install, ...change },
          }),
        ).toEqual(denied);
    });
  }

  it("only expires allowlisted test runs with matching provenance", () => {
    for (const [actorKind, createdBy] of [
      ["token", `token:${FIXTURE_IDS.jobLeo}`],
      ["admin", "admin:fixture@example.org"],
      ["test-admin", "admin:test@example.org"],
    ] as const) {
      const lease = { ...disposable, createdBy };
      const facts = proof(lease);
      facts.create.actorKind = actorKind;
      expect(check({ ...expire, lease }, facts)).toEqual({
        ok: true,
        kind: "delete",
        graceMs: grace,
      });
      expect(
        check(
          { ...expire, lease },
          { ...facts, create: { ...facts.create, testOwned: false } },
        ),
      ).toEqual(denied);
    }
    for (const slug of ["rl-n-45", "mt-test-45"]) {
      const lease = {
        ...disposable,
        slug,
        createdBy: "oidc:123",
        topology: "shared",
      } as const;
      expect(check({ ...expire, lease }, proof(lease))).toMatchObject({
        ok: true,
      });
    }
    for (const lease of [
      { ...disposable, slug: "mt-customer", createdBy: "oidc:123" },
      { ...disposable, runId: "999" },
      { ...disposable, createdBy: "user:123" },
      { ...disposable, createdBy: "oidc:123:test-install:forged" },
    ])
      expect(check({ ...expire, lease }, proof(lease))).toEqual(denied);
  });

  it("retained roles only take verified forward hops on a dedicated Worker", () => {
    for (const to of ["0.368.5", "0.368.4", "0.2.10", "0.369.1-extra"])
      expect(check({ ...upgrade, to }, proof(retained))).toEqual(denied);
    expect(check({ ...upgrade, from: "0.350.2" }, proof(retained))).toEqual(
      denied,
    );
    for (const lease of [
      disposable,
      retiring,
      { ...retained, topology: "shared" } as const,
    ])
      expect(check({ ...upgrade, lease }, proof(lease))).toEqual(denied);
    for (const kind of ["delete", "discard", "purge"])
      expect(check({ kind, lease: retained }, proof(retained))).toEqual(denied);
    expect(check({ ...expire, lease: retiring }, proof(retained))).toEqual(
      denied,
    );
  });

  it("preserves ordinary grace and never shortens a recorded deadline", () => {
    expect(STAGING_DISPOSABLE_GRACE_MS).toBe(grace);
    expect(check(expire, proof())).toEqual({
      ok: true,
      kind: "delete",
      graceMs: grace,
    });
    expect(check({ ...expire, lease: retiring }, proof(retiring))).toEqual({
      ok: true,
      kind: "delete",
      graceMs: 7 * 86_400_000,
    });
    const purge = { kind: "purge", lease: disposable };
    expect(check(purge, { ...deletion(), now: now + grace - 1 })).toEqual(
      denied,
    );
    for (const change of [
      { closedAt: null },
      { closedAt: now - 1 },
      { purgeAt: null },
      { purgeAt: now + grace - 1 },
      { purgeAt: now + grace + 1 },
    ])
      expect(
        check(purge, {
          ...deletion(),
          install: { ...deletion().install, ...change },
        }),
      ).toEqual(denied);
    expect(check({ kind: "discard", lease: disposable }, failed(true))).toEqual(
      denied,
    );
    expect(check(purge, failed(false))).toEqual(denied);
  });

  it("cannot confer general scheduler or API privileges", () => {
    expect(SYSTEM_JOB_KINDS).toEqual(["purge", "cleanup", "upgrade"]);
    expect(canTransition("active", "delete", "S")).toBe(false);
    expect(canTransition("failed", "discard", "S")).toBe(false);
    expect(authorize("R9", STAGING_FIXTURE_ACTOR, "staging")).toEqual(denied);
    for (const kind of [
      "create",
      "retry",
      "suspend",
      "restore",
      "rollback",
      "release_lease",
      "other",
    ])
      expect(check({ ...expire, kind }, proof())).toEqual(denied);
    expect(check({ ...expire, skipDirectoryRevoke: true }, proof())).toEqual(
      denied,
    );
    expect(check(expire, {})).toEqual(denied);
  });

  it("binds idempotency to the principal, lease, phase and upgrade target", async () => {
    const hash = await stagingFixtureJobBodyHash(upgrade);
    expect(hash).toEqual(await stagingFixtureJobBodyHash({ ...upgrade }));
    expect(hash).not.toEqual(
      await systemJobBodyHash("upgrade", retained.installId, {
        from: upgrade.from,
        to: upgrade.to,
      }),
    );
    expect(hash).not.toEqual(
      await stagingFixtureJobBodyHash({ ...upgrade, to: "0.519.0" }),
    );
    expect(hash).not.toEqual(
      await stagingFixtureJobBodyHash({
        ...upgrade,
        lease: { ...retained, generation: 8 },
      }),
    );
    expect(await stagingFixtureJobBodyHash(expire)).not.toEqual(
      await stagingFixtureJobBodyHash({ ...expire, kind: "purge" }),
    );
  });
});

describe("additive reader contracts", () => {
  it("keeps topology optional and refuses unknown kinds", () => {
    const old = {
      id: fixture.installId,
      appHost: null,
      contentHost: null,
      state: "active",
      testHooks: false,
      mode: null,
    };
    expect(InventoryInstallSchema.parse(old)).toEqual(old);
    for (const topology of ["shared", "dedicated"])
      expect(InventoryInstallSchema.parse({ ...old, topology }).topology).toBe(
        topology,
      );
    expect(
      InventoryInstallSchema.safeParse({ ...old, topology: "maybe" }).success,
    ).toBe(false);
  });

  it("uses only the structured do_step_required field for a hop", () => {
    const error = {
      code: "do_step_required",
      message: "ignore 0.1.0",
    } as const;
    const job = fixtureJob({ error, status: "failed" });
    expect(JobSchema.parse(job).error).toEqual(error);
    const step = { ...error, intermediateVersion: "0.372.3" };
    expect(JobSchema.parse({ ...job, error: step }).error).toEqual(step);
    for (const bad of [
      { ...step, code: "upgrade_incomplete" },
      { ...step, intermediateVersion: "latest" },
    ])
      expect(JobSchema.safeParse({ ...job, error: bad }).success).toBe(false);
  });
});
