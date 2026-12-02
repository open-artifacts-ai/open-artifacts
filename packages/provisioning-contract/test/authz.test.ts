import { describe, expect, it } from "vitest";
import {
  AUTHZ,
  AUTHZ_COLUMNS,
  authorize,
  CREATE_FIELDS,
  canTransition,
  checkCreateFields,
  checkPurgeFields,
  checkRedlineCreds,
  createFieldRule,
  fieldRulesOf,
  fixtureDeleteProofPayload,
  fixtureOwnerKeyId,
  InstallStateSchema,
  isFixtureOwnerPublicKey,
  JobKindSchema,
  OIDC_LIMITS,
  oidcMayCreate,
  oidcOwns,
  PROTOCOL_ROUTES,
  PURGE_FIELD_RULES,
  parseTestInstallActorKey,
  ROUTE_IDS,
  ROUTES,
  signFixtureDeleteProof,
  TEST_INSTALL,
  TEST_MEMBER,
  TOKEN_DELETING_PURGE,
  TokenScopeSchema,
  TRANSITIONS,
  testInstallActorKey,
  testInstallDeleteActorKey,
  testInstallOwns,
  testMemberOwns,
  verifyFixtureDeleteProof,
} from "../src/index.js";

const ALL_SCOPES = TokenScopeSchema.options;

describe("authz table", () => {
  it("covers every route x principal column", () => {
    expect(Object.keys(AUTHZ).sort()).toEqual([...ROUTE_IDS].sort());
    for (const id of ROUTE_IDS)
      for (const c of AUTHZ_COLUMNS)
        expect(AUTHZ[id][c], `${id} ${c}`).toBeDefined();
  });

  it("no auth is 401 everywhere except the sign-in routes", () => {
    for (const id of ROUTE_IDS) {
      const d = authorize(id, null, "prod");
      if (id === "R22" || id === "R23") expect(d.ok, id).toBe(true);
      else expect(d, id).toEqual({ ok: false, code: "unauthenticated" });
    }
  });

  it("a token needs the row's scope; every token row with a scope refuses without it", () => {
    for (const id of ROUTE_IDS) {
      const r = AUTHZ[id].token;
      if (!r.allow || !r.scope) continue;
      expect(authorize(id, { kind: "token", scopes: [] }, "prod"), id).toEqual({
        ok: false,
        code: "forbidden",
      });
      const kind = r.tokenKind ? { tokenKind: r.tokenKind } : {};
      expect(
        authorize(id, { kind: "token", scopes: [r.scope], ...kind }, "prod").ok,
        id,
      ).toBe(true);
    }
  });

  it("tokens cannot mint, manage tokens, release leases, cancel, or get redline creds", () => {
    for (const id of ["R13", "R19", "R20", "R21", "R25", "R26"] as const)
      expect(
        authorize(id, { kind: "token", scopes: ALL_SCOPES }, "prod"),
        id,
      ).toEqual({
        ok: false,
        code: "forbidden",
      });
  });

  it("pins the scope per token row", () => {
    const scope = (id: (typeof ROUTE_IDS)[number]) => {
      const r = AUTHZ[id].token;
      return r.allow ? (r.scope ?? null) : r.code;
    };
    expect(scope("R1")).toBeNull();
    for (const id of ["R2", "R3", "R14", "R15", "R16", "R18", "R27"] as const)
      expect(scope(id), id).toBe("installs:read");
    for (const id of ["R4", "R5", "R6", "R7", "R8", "R12"] as const)
      expect(scope(id), id).toBe("installs:write");
    for (const id of ["R9", "R10", "R11"] as const)
      expect(scope(id), id).toBe("installs:delete");
    expect(scope("R17")).toBe("audit:read");
  });

  it("admin session reaches every API route but R26 and R28 (O's own) and R29 and R30 (admin MCP only)", () => {
    for (const id of ROUTE_IDS) {
      const d = authorize(id, { kind: "admin" }, "prod");
      if (id === "R26" || id === "R28" || id === "R29" || id === "R30")
        expect(d, id).toEqual({ ok: false, code: "forbidden" });
      else expect(d.ok, id).toBe(true);
    }
  });

  it("self-serve user: own installs only, never operator routes", () => {
    const u = (id: (typeof ROUTE_IDS)[number]) =>
      authorize(id, { kind: "user" }, "prod");
    for (const id of ["R2", "R3", "R4", "R9", "R10", "R14", "R15"] as const)
      expect(u(id), id).toEqual({ ok: true, reach: "own" });
    for (const id of [
      "R5",
      "R6",
      "R7",
      "R8",
      "R11",
      "R12",
      "R13",
      "R16",
      "R17",
      "R19",
      "R20",
      "R21",
      "R25",
      "R26",
      "R27",
    ] as const)
      expect(u(id), id).toEqual({ ok: false, code: "forbidden" });
    expect(u("R18")).toEqual({ ok: true, reach: "all" });
  });

  it("system never goes through a route", () => {
    for (const id of ROUTE_IDS)
      expect(authorize(id, { kind: "system" }, "staging").ok, id).toBe(false);
  });
});

describe("OIDC principal (Q1: staging only, rl- test installs)", () => {
  it("prod refuses OIDC on every route", () => {
    for (const id of ROUTE_IDS)
      expect(authorize(id, { kind: "oidc" }, "prod"), id).toEqual({
        ok: false,
        code: "unauthenticated",
      });
  });

  it("staging: own rl- installs for writes and reads, never tokens, leases, cancel or world", () => {
    const o = (id: (typeof ROUTE_IDS)[number]) =>
      authorize(id, { kind: "oidc" }, "staging");
    for (const id of [
      "R2",
      "R3",
      "R4",
      "R5",
      "R6",
      "R7",
      "R8",
      "R9",
      "R10",
      "R11",
      "R12",
      "R14",
      "R15",
      "R17",
      "R26",
    ] as const)
      expect(o(id), id).toEqual({ ok: true, reach: "own" });
    for (const id of ["R1", "R16", "R18"] as const)
      expect(o(id).ok, id).toBe(true);
    for (const id of ["R13", "R19", "R20", "R21", "R25", "R27"] as const)
      expect(o(id), id).toEqual({ ok: false, code: "forbidden" });
  });

  it("the test member's workflow: exactly R2, R3, R5, R15 and R26 (own reach) on staging, 403 on every other route, 401 on prod", () => {
    const tm = { kind: "oidc", oidcWorkflow: "test-member" } as const;
    expect(TEST_MEMBER.routes).toEqual(["R2", "R3", "R5", "R15", "R26"]);
    for (const id of ROUTE_IDS) {
      expect(authorize(id, tm, "prod"), id).toEqual({
        ok: false,
        code: "unauthenticated",
      });
      expect(authorize(id, tm, "staging"), id).toEqual(
        TEST_MEMBER.routes.includes(id)
          ? { ok: true, reach: "own" }
          : { ok: false, code: "forbidden" },
      );
    }
  });

  it("isolates fixture operations from production, rl-agents, and other same-repo fixtures across create and later cleanup", async () => {
    const createPrincipal = {
      kind: "oidc",
      oidcWorkflow: "test-install",
    } as const;
    const deletePrincipal = {
      kind: "oidc",
      oidcWorkflow: "test-install",
      testInstallMode: "delete",
    } as const;
    const allowed = ["R3", "R4", "R9", "R11", "R15", "R26"];
    const deleteAllowed = ["R3", "R9", "R11", "R15"];
    expect(TEST_INSTALL.routes).toEqual(allowed);
    expect(TEST_INSTALL.deleteRoutes).toEqual(deleteAllowed);
    for (const route of ROUTE_IDS) {
      expect(authorize(route, createPrincipal, "staging").ok, route).toBe(
        allowed.includes(route),
      );
      expect(authorize(route, deletePrincipal, "staging").ok, route).toBe(
        deleteAllowed.includes(route),
      );
      expect(authorize(route, createPrincipal, "prod").ok, route).toBe(false);
      expect(authorize(route, deletePrincipal, "prod").ok, route).toBe(false);
    }

    const mkOwnerKey = async () => {
      const pair = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, [
        "sign",
        "verify",
      ])) as CryptoKeyPair;
      const raw = new Uint8Array(
        (await crypto.subtle.exportKey("raw", pair.publicKey)) as ArrayBuffer,
      );
      const pub = Buffer.from(raw).toString("base64url");
      expect(isFixtureOwnerPublicKey(pub)).toBe(true);
      return {
        pub,
        privateKey: pair.privateKey,
        keyId: await fixtureOwnerKeyId(pub),
      };
    };

    // Two independent fixtures created from the same repository (42).
    const ownerA = await mkOwnerKey();
    const ownerB = await mkOwnerKey();
    const actorA = testInstallActorKey("42", "1001", ownerA.keyId);
    const actorB = testInstallActorKey("42", "1002", ownerB.keyId);
    expect(actorA).not.toBe(actorB);

    const scopeA = parseTestInstallActorKey(actorA);
    const scopeB = parseTestInstallActorKey(actorB);
    expect(scopeA).toEqual({
      mode: "create",
      actorKey: actorA,
      repositoryId: "42",
      runId: "1001",
      ownerKeyId: ownerA.keyId,
    });
    expect(scopeB).toEqual({
      mode: "create",
      actorKey: actorB,
      repositoryId: "42",
      runId: "1002",
      ownerKeyId: ownerB.keyId,
    });
    if (!scopeA || !scopeB) throw new Error("expected parsed create scopes");

    expect(parseTestInstallActorKey("oidc:42:test-member")).toBeNull();
    expect(parseTestInstallActorKey("oidc:42:test-install")).toBeNull();
    expect(parseTestInstallActorKey("oidc:42:test-install:bad")).toBeNull();
    expect(
      parseTestInstallActorKey("oidc:42:test-install:i0123456789a"),
    ).toBeNull();

    const fixtureA = {
      id: "i0123456789a",
      slug: "t-alpha",
      testHooks: true,
      createdBy: actorA,
    };
    const fixtureB = {
      id: "i0123456789b",
      slug: "t-beta",
      testHooks: true,
      createdBy: actorB,
    };

    // Create-run isolation: each owns only its own create, never the other's.
    expect(testInstallOwns(fixtureA, scopeA)).toBe(true);
    expect(testInstallOwns(fixtureB, scopeB)).toBe(true);
    expect(testInstallOwns(fixtureA, scopeB)).toBe(false);
    expect(testInstallOwns(fixtureB, scopeA)).toBe(false);
    expect(testInstallOwns({ ...fixtureA, createdBy: "token:1" }, scopeA)).toBe(
      false,
    );
    expect(
      testInstallOwns(
        {
          ...fixtureA,
          createdBy: testInstallActorKey("99", "1001", ownerA.keyId),
        },
        scopeA,
      ),
    ).toBe(false);
    for (const slug of ["rl-agents", "rl-a", "acme"])
      expect(testInstallOwns({ ...fixtureA, slug }, scopeA)).toBe(false);
    expect(testInstallOwns({ ...fixtureA, testHooks: false }, scopeA)).toBe(
      false,
    );

    // Later cleanup (new workflow run): authenticated Ed25519 delete proof
    // binds the caller to the original fixture owner key and target install.
    const now = Date.UTC(2026, 10, 28, 12, 0, 0);
    const expiresAt = now + 10 * 60_000;
    expect(
      fixtureDeleteProofPayload({
        repositoryId: "42",
        installId: fixtureA.id,
        expiresAt,
      }),
    ).toBe(
      `${TEST_INSTALL.deleteProofDomain}\n42\n${fixtureA.id}\n${expiresAt}`,
    );

    const proofA = await signFixtureDeleteProof(ownerA.privateKey, {
      repositoryId: "42",
      installId: fixtureA.id,
      expiresAt,
    });
    const verifiedA = await verifyFixtureDeleteProof({
      ownerPublicKey: ownerA.pub,
      proof: proofA,
      repositoryId: "42",
      now,
    });
    expect(verifiedA).toEqual({
      installId: fixtureA.id,
      expiresAt,
      ownerKeyId: ownerA.keyId,
    });

    // Wrong key, wrong repo, expired, over-TTL, or tampered proof all fail closed.
    expect(
      await verifyFixtureDeleteProof({
        ownerPublicKey: ownerB.pub,
        proof: proofA,
        repositoryId: "42",
        now,
      }),
    ).toBeNull();
    expect(
      await verifyFixtureDeleteProof({
        ownerPublicKey: ownerA.pub,
        proof: proofA,
        repositoryId: "99",
        now,
      }),
    ).toBeNull();
    expect(
      await verifyFixtureDeleteProof({
        ownerPublicKey: ownerA.pub,
        proof: proofA,
        repositoryId: "42",
        now: expiresAt + 1,
      }),
    ).toBeNull();
    const overTtl = await signFixtureDeleteProof(ownerA.privateKey, {
      repositoryId: "42",
      installId: fixtureA.id,
      expiresAt: now + TEST_INSTALL.deleteProofMaxTtlMs + 1,
    });
    expect(
      await verifyFixtureDeleteProof({
        ownerPublicKey: ownerA.pub,
        proof: overTtl,
        repositoryId: "42",
        now,
      }),
    ).toBeNull();
    expect(
      await verifyFixtureDeleteProof({
        ownerPublicKey: ownerA.pub,
        proof: proofA.replace(fixtureA.id, fixtureB.id),
        repositoryId: "42",
        now,
      }),
    ).toBeNull();

    // Verified cleanup scope owns ONLY fixtureA, never fixtureB.
    const delKeyA = testInstallDeleteActorKey("42", ownerA.keyId, fixtureA.id);
    const delScopeA = parseTestInstallActorKey(delKeyA);
    expect(delScopeA).toEqual({
      mode: "delete",
      actorKey: delKeyA,
      repositoryId: "42",
      ownerKeyId: ownerA.keyId,
      installId: fixtureA.id,
    });
    if (!delScopeA) throw new Error("expected delete scope");
    expect(testInstallOwns(fixtureA, delScopeA)).toBe(true);
    expect(testInstallOwns(fixtureB, delScopeA)).toBe(false);

    // Owner B signing fixtureA's install ID gets a valid proof for key B,
    // which still fails testInstallOwns against fixtureA (owned by key A).
    const crossProof = await signFixtureDeleteProof(ownerB.privateKey, {
      repositoryId: "42",
      installId: fixtureA.id,
      expiresAt,
    });
    const verifiedCross = await verifyFixtureDeleteProof({
      ownerPublicKey: ownerB.pub,
      proof: crossProof,
      repositoryId: "42",
      now,
    });
    expect(verifiedCross?.ownerKeyId).toBe(ownerB.keyId);
    const crossScope = parseTestInstallActorKey(
      testInstallDeleteActorKey("42", ownerB.keyId, fixtureA.id),
    );
    if (!crossScope) throw new Error("expected cross scope");
    expect(testInstallOwns(fixtureA, crossScope)).toBe(false);
    expect(testInstallOwns(fixtureB, crossScope)).toBe(false);
  });

  it("restricts test-install R26 to hookKeyOnly in create mode (no admin PAT mint, revoke, or delete-mode creds)", () => {
    expect(
      checkRedlineCreds({ revoke: false, hookKeyOnly: true }, "test-install"),
    ).toBeNull();
    expect(
      checkRedlineCreds(
        { revoke: false, hookKeyOnly: true },
        "test-install",
        "create",
      ),
    ).toBeNull();
    expect(
      checkRedlineCreds(
        { revoke: false, hookKeyOnly: true },
        "test-install",
        "delete",
      ),
    ).toEqual({
      field: "hookKeyOnly",
      code: "forbidden",
    });
    expect(checkRedlineCreds({ revoke: false }, "test-install")).toEqual({
      field: "hookKeyOnly",
      code: "forbidden",
    });
    expect(checkRedlineCreds({ revoke: true }, "test-install")).toEqual({
      field: "revoke",
      code: "forbidden",
    });
    for (const wf of ["redline", "test-member", undefined] as const) {
      expect(checkRedlineCreds({ revoke: false }, wf)).toBeNull();
      expect(checkRedlineCreds({ revoke: true }, wf)).toBeNull();
      expect(
        checkRedlineCreds({ revoke: false, hookKeyOnly: true }, wf),
      ).toEqual({
        field: "hookKeyOnly",
        code: "forbidden",
      });
    }
  });
  it("the test member's reach is exactly rl-agents with test hooks", () => {
    expect(TEST_MEMBER.slug).toBe("rl-agents");
    expect(testMemberOwns({ slug: "rl-agents", testHooks: true })).toBe(true);
    for (const slug of [
      "rl-a",
      "rl-agents2",
      "rl-agent",
      "RL-AGENTS",
      "agents",
    ])
      expect(testMemberOwns({ slug, testHooks: true }), slug).toBe(false);
    expect(testMemberOwns({ slug: "rl-agents", testHooks: false })).toBe(false);
  });

  it("limits: rl- slug, testHooks and a @STAGING_TEST_DOMAIN owner", () => {
    expect(OIDC_LIMITS).toEqual({
      envs: ["staging"],
      slugPrefix: "rl-",
      testHooks: true,
    });
    const D = "test.example";
    const ok = { slug: "rl-a", testHooks: true, ownerEmail: "ci@test.example" };
    expect(oidcMayCreate(ok, D)).toBe(true);
    expect(oidcMayCreate({ ...ok, ownerEmail: "CI@Test.Example" }, D)).toBe(
      true,
    );
    expect(oidcMayCreate({ ...ok, testHooks: undefined }, D)).toBe(false);
    expect(oidcMayCreate({ ...ok, slug: "acme" }, D)).toBe(false);
    expect(oidcMayCreate({ ...ok, ownerEmail: "ci@acme.com" }, D)).toBe(false);
    expect(
      oidcMayCreate({ ...ok, ownerEmail: "ci@evil.test.example" }, D),
    ).toBe(false);
    expect(oidcMayCreate({ ...ok, ownerEmail: undefined }, D)).toBe(false);
    expect(oidcOwns({ slug: "rl-b", testHooks: true })).toBe(true);
    expect(oidcOwns({ slug: "rl-b", testHooks: false })).toBe(false);
    expect(oidcOwns({ slug: "leo", testHooks: true })).toBe(false);
  });
});

describe("protocol routes", () => {
  it("are not API routes; host placement is fixed", () => {
    const at = (p: string) => PROTOCOL_ROUTES.find((r) => r.path === p)?.host;
    expect(at("/mcp")).toBe("api");
    expect(at("/oauth/authorize")).toBe("admin");
    expect(at("/oauth/token")).toBe("api");
    expect(at("/oauth/register")).toBe("api");
    expect(
      PROTOCOL_ROUTES.filter((r) => r.path === "/oauth/authorize").map(
        (r) => `${r.method} ${r.host}`,
      ),
    ).toEqual(["GET admin", "POST admin"]);
    // RFC 9728, the path WWW-Authenticate's resource_metadata names (9A.3).
    expect(at("/.well-known/oauth-protected-resource/mcp")).toBe("api");
    expect(at("/.well-known/oauth-protected-resource")).toBeUndefined();
    for (const r of PROTOCOL_ROUTES)
      expect(
        Object.values(ROUTES).some((x) => x.path === r.path),
        r.path,
      ).toBe(false);
  });
});

describe("TRANSITIONS", () => {
  const states = ["none", ...InstallStateSchema.options] as const;

  it("is total: every state has a row, every target is a state, every kind is a job kind", () => {
    expect(Object.keys(TRANSITIONS).sort()).toEqual([...states].sort());
    for (const s of states)
      for (const [kind, t] of Object.entries(TRANSITIONS[s])) {
        expect(JobKindSchema.options, `${s} ${kind}`).toContain(kind);
        for (const to of t?.to ?? [])
          expect(InstallStateSchema.options).toContain(to);
      }
  });

  it("pins the 5.1 table", () => {
    expect(canTransition("none", "create", "A")).toBe(true);
    expect(canTransition("none", "create", "U")).toBe(true);
    expect(canTransition("failed", "retry", "A")).toBe(true);
    expect(canTransition("failed", "purge", "A")).toBe(true);
    expect(canTransition("failed", "discard", "A")).toBe(true);
    expect(canTransition("active", "upgrade", "A")).toBe(true);
    expect(canTransition("active", "suspend", "A")).toBe(true);
    expect(canTransition("active", "delete", "U")).toBe(true);
    expect(canTransition("suspended", "delete", "A")).toBe(true);
    expect(canTransition("suspended", "delete", "U")).toBe(false);
    expect(canTransition("suspended", "upgrade", "A")).toBe(true);
    expect(canTransition("deleting", "restore", "U")).toBe(true);
    expect(canTransition("deleting", "purge", "A")).toBe(true);
    expect(canTransition("deleting", "purge", "S")).toBe(true);
    expect(canTransition("deleting", "purge", "U")).toBe(false);
    expect(TRANSITIONS.deleting.restore?.to).toEqual(["active", "suspended"]);
  });

  it("tokens (T): A's rows, but never purge a deleting install (4.1)", () => {
    expect(canTransition("failed", "purge", "T")).toBe(true);
    expect(canTransition("failed", "discard", "T")).toBe(true);
    expect(canTransition("deleting", "purge", "T")).toBe(false);
    expect(canTransition("active", "redline_creds", "T")).toBe(false);
    expect(canTransition("active", "release_lease", "T")).toBe(false);
    // update: admin MCP only (#1008), so T alone; its authz row says which.
    for (const [from, row] of Object.entries(TRANSITIONS))
      for (const [kind, t] of Object.entries(row))
        if (t?.actors.includes("T") && kind !== "update")
          expect(t.actors, `${from} ${kind}`).toContain("A");
  });

  it("refuses what the table does not list", () => {
    expect(canTransition("active", "resume", "A")).toBe(false);
    expect(canTransition("active", "purge", "A")).toBe(false);
    expect(canTransition("deleted", "restore", "A")).toBe(false);
    expect(canTransition("provisioning", "upgrade", "A")).toBe(false);
    expect(canTransition("suspended", "suspend", "A")).toBe(false);
    for (const k of JobKindSchema.options)
      expect(canTransition("deleted", k, "A"), k).toBe(false);
  });
});

describe("R4 field rules (3.3)", () => {
  const D = "test.example";
  const auth = { providers: ["google"], domains: ["acme.com"] };
  const full = { ownerEmail: "o@acme.com", tier: "team", auth };
  it("creates only isolated email-code fixtures in the staging test domain or invite-only (no sign-in domains)", () => {
    const fixture = {
      ...full,
      slug: "t-alpha",
      ownerEmail: `owner@${D}`,
      testHooks: true,
      auth: { providers: ["email"], domains: [D], domainCodes: true },
    };
    const inviteOnly = {
      ...fixture,
      auth: { providers: ["email"], domains: [] as string[] },
    };
    const check = (
      body: Partial<Omit<typeof fixture, "auth">> & {
        auth?: {
          providers?: string[];
          domains: string[];
          domainCodes?: boolean;
        };
        sendWelcome?: boolean;
      },
    ) => checkCreateFields(body, "oidc", "staging", D, "test-install");
    expect(check(fixture)).toBeNull();
    expect(check(inviteOnly)).toBeNull();
    expect(
      check({
        ...inviteOnly,
        auth: { ...inviteOnly.auth, domainCodes: false },
      }),
    ).toBeNull();
    // Missing required fields still answer 400 invalid_input before fixture value checks.
    const { auth: _omitAuth, ...noAuth } = fixture;
    expect(check(noAuth)).toEqual({ field: "auth", code: "invalid_input" });
    expect(check({ ...noAuth, sendWelcome: true })).toEqual({
      field: "sendWelcome",
      code: "forbidden",
    });
    for (const body of [
      { ...fixture, slug: "rl-agents" },
      { ...fixture, slug: "customer" },
      { ...fixture, testHooks: false },
      { ...fixture, auth: { ...fixture.auth, domains: ["other.example"] } },
      { ...fixture, auth: { ...fixture.auth, providers: ["google", "email"] } },
      { ...fixture, auth: { ...fixture.auth, domainCodes: false } },
      { ...fixture, ownerEmail: "owner@other.example" },
      { ...inviteOnly, auth: { ...inviteOnly.auth, domainCodes: true } },
      { ...inviteOnly, auth: { providers: ["google"], domains: [] } },
      { ...inviteOnly, auth: { providers: ["google", "email"], domains: [] } },
      { ...inviteOnly, ownerEmail: "owner@other.example" },
    ])
      expect(check(body)?.code).toBe("forbidden");
    expect(
      checkCreateFields(fixture, "oidc", "staging", D, "redline")?.code,
    ).toBe("forbidden");
    expect(
      checkCreateFields(inviteOnly, "oidc", "staging", D, "redline")?.code,
    ).toBe("forbidden");
  });

  it("admin and token can request test hooks only on staging; tokens require a test-install slug", () => {
    for (const principal of ["admin", "token"] as const) {
      expect(createFieldRule("testHooks", principal, "staging")).toBe(
        "optional",
      );
      expect(createFieldRule("testHooks", principal, "prod")).toBe("forbidden");
      for (const slug of [
        "t-proof",
        "t-smoke",
        "t-rehearsal",
        "bus1299-b",
        "bus-smoke",
      ]) {
        expect(
          checkCreateFields(
            { ...full, slug, testHooks: true },
            principal,
            "staging",
            D,
          ),
          `${principal} staging ${slug}`,
        ).toBeNull();
        expect(
          checkCreateFields(
            { ...full, slug, testHooks: true },
            principal,
            "prod",
            D,
          ),
          `${principal} prod ${slug}`,
        ).toEqual({ field: "testHooks", code: "forbidden" });
      }
    }
    expect(
      checkCreateFields(
        { ...full, slug: "acme", testHooks: true },
        "admin",
        "staging",
        D,
      ),
    ).toBeNull();
    expect(
      checkCreateFields({ ...full, testHooks: true }, "token", "staging", D),
    ).toEqual({ field: "slug", code: "invalid_input" });
    for (const slug of [
      "acme",
      "business",
      "bus",
      "busy",
      "rl-proof",
      "rl-smoke",
      "t",
    ])
      expect(
        checkCreateFields(
          { ...full, slug, testHooks: true },
          "token",
          "staging",
          D,
        ),
        slug,
      ).toEqual({ field: "slug", code: "forbidden" });
    expect(
      checkCreateFields(
        { ...full, slug: "m2-walk", testHooks: true },
        "token",
        "staging",
        D,
        undefined,
        ["m2-walk"],
      ),
    ).toBeNull();
    expect(
      checkCreateFields(
        { ...full, slug: "rl-agents", testHooks: true },
        "token",
        "staging",
        D,
        undefined,
        ["rl-agents"],
      ),
    ).toEqual({ field: "slug", code: "forbidden" });
    expect(
      checkCreateFields(
        { ...full, slug: "m2-walk", testHooks: true },
        "token",
        "prod",
        D,
        undefined,
        ["m2-walk"],
      ),
    ).toEqual({ field: "testHooks", code: "forbidden" });
    expect(
      checkCreateFields({ ...full, slug: "acme" }, "token", "staging", D),
    ).toBeNull();
  });

  describe("auth.domains empty: owner and invites only", () => {
    const body = (domains: string[], ownerEmail: string) => ({
      ownerEmail,
      tier: "team",
      auth: { providers: ["google"], domains },
    });

    it("token: any owner email passes with no domains", () => {
      expect(
        checkCreateFields(body([], "me@gmail.com"), "token", "prod", D),
      ).toBeNull();
    });

    it("token: a domains set still pins the owner's domain", () => {
      expect(
        checkCreateFields(body(["acme.com"], "o@acme.com"), "token", "prod", D),
      ).toBeNull();
      expect(
        checkCreateFields(
          body(["acme.com"], "me@gmail.com"),
          "token",
          "prod",
          D,
        ),
      ).toEqual({ field: "ownerEmail", code: "forbidden" });
    });
  });

  describe("auth.domainCodes: the owner must be able to sign in (#1088)", () => {
    const codes = {
      providers: ["email"],
      domains: ["acme.com"],
      domainCodes: true,
    };
    const owner = (ownerEmail: string) => ({
      ownerEmail,
      tier: "team",
      auth: codes,
    });

    it("admin: the owner's domain must be listed", () => {
      expect(
        checkCreateFields(owner("o@acme.com"), "admin", "prod", D),
      ).toBeNull();
      expect(
        checkCreateFields(owner("o@ACME.com"), "admin", "prod", D),
      ).toBeNull();
      expect(
        checkCreateFields(owner("o@other.com"), "admin", "prod", D),
      ).toEqual({ field: "ownerEmail", code: "forbidden" });
    });

    it("token: the same", () => {
      expect(
        checkCreateFields(owner("o@acme.com"), "token", "prod", D),
      ).toBeNull();
      expect(
        checkCreateFields(owner("o@other.com"), "token", "prod", D),
      ).toEqual({ field: "ownerEmail", code: "forbidden" });
    });

    it("oidc, which the test admin's rules are: the test domain must be listed", () => {
      expect(fieldRulesOf("test-admin")).toBe("oidc");
      const o = { slug: "rl-a", testHooks: true, tier: "team" };
      expect(
        checkCreateFields(
          {
            ...o,
            ownerEmail: `o@${D}`,
            auth: { ...codes, domains: [D] },
          },
          "oidc",
          "staging",
          D,
        ),
      ).toBeNull();
      expect(
        checkCreateFields(
          { ...o, ownerEmail: `o@${D}`, auth: codes },
          "oidc",
          "staging",
          D,
        ),
      ).toEqual({ field: "ownerEmail", code: "forbidden" });
    });

    it("user: auth is the server's, so the field never reaches the rule", () => {
      expect(checkCreateFields({ auth: codes }, "user", "prod", D)).toEqual({
        field: "auth",
        code: "forbidden",
      });
    });

    it("off or absent: no such rule for an admin", () => {
      for (const domainCodes of [false, undefined])
        expect(
          checkCreateFields(
            {
              ...owner("o@other.com"),
              auth: { ...codes, domainCodes },
            },
            "admin",
            "prod",
            D,
          ),
        ).toBeNull();
    });
  });

  it("token: ownerEmail's domain must be in auth.domains", () => {
    expect(checkCreateFields(full, "token", "prod", D)).toBeNull();
    expect(
      checkCreateFields(
        { ...full, ownerEmail: "o@ACME.com" },
        "token",
        "prod",
        D,
      ),
    ).toBeNull();
    expect(
      checkCreateFields(
        { ...full, ownerEmail: "o@evil.com" },
        "token",
        "prod",
        D,
      ),
    ).toEqual({ field: "ownerEmail", code: "forbidden" });
    for (const f of ["sendWelcome", "testHooks"] as const)
      expect(
        checkCreateFields({ ...full, [f]: true }, "token", "prod", D),
      ).toEqual({ field: f, code: "forbidden" });
  });

  it("oidc: testHooks true and an @STAGING_TEST_DOMAIN owner", () => {
    const o = {
      ...full,
      slug: "rl-a",
      ownerEmail: "ci@test.example",
      testHooks: true,
    };
    expect(checkCreateFields(o, "oidc", "staging", D)).toBeNull();
    expect(
      checkCreateFields(
        { ...o, ownerEmail: "o@acme.com" },
        "oidc",
        "staging",
        D,
      ),
    ).toEqual({ field: "ownerEmail", code: "forbidden" });
    expect(
      checkCreateFields({ ...o, testHooks: false }, "oidc", "staging", D),
    ).toEqual({ field: "testHooks", code: "forbidden" });
    expect(
      checkCreateFields({ ...o, testHooks: undefined }, "oidc", "staging", D),
    ).toEqual({ field: "testHooks", code: "invalid_input" });
  });

  it("oidc slug: rl- only on staging, refused on prod; one call enforces it", () => {
    const o = {
      ...full,
      slug: "rl-a",
      ownerEmail: "ci@test.example",
      testHooks: true,
    };
    expect(checkCreateFields(o, "oidc", "staging", D)).toBeNull();
    expect(
      checkCreateFields({ ...o, slug: "rl-q-123" }, "oidc", "staging", D),
    ).toBeNull();
    expect(
      checkCreateFields({ ...o, slug: "acme" }, "oidc", "staging", D),
    ).toEqual({ field: "slug", code: "forbidden" });
    expect(
      checkCreateFields({ ...o, slug: undefined }, "oidc", "staging", D),
    ).toEqual({ field: "slug", code: "invalid_input" });
    expect(checkCreateFields(o, "oidc", "prod", D)).toEqual({
      field: "slug",
      code: "forbidden",
    });
    // Other principals: any slug.
    for (const p of ["admin", "token"] as const)
      expect(
        checkCreateFields({ ...full, slug: "acme" }, p, "prod", D),
      ).toBeNull();
  });

  it("user: server-set and forbidden fields are 403 if present; turnstile is its own step", () => {
    expect(checkCreateFields({}, "user", "prod", D)).toBeNull();
    for (const f of [
      "ownerEmail",
      "tier",
      "auth",
      "version",
      "sendWelcome",
      "testHooks",
    ] as const)
      expect(checkCreateFields({ [f]: "x" }, "user", "prod", D), f).toEqual({
        field: f,
        code: "forbidden",
      });
  });

  it("missing required fields are 400; forbidden ones come first", () => {
    expect(
      checkCreateFields({ tier: "team", auth }, "admin", "prod", D),
    ).toEqual({ field: "ownerEmail", code: "invalid_input" });
    expect(checkCreateFields({ testHooks: true }, "admin", "prod", D)).toEqual({
      field: "testHooks",
      code: "forbidden",
    });
  });

  it("every field has a rule for every principal and env", () => {
    for (const f of CREATE_FIELDS)
      for (const p of ["admin", "token", "oidc", "user"] as const)
        for (const e of ["staging", "prod"] as const)
          expect(typeof createFieldRule(f, p, e), `${f} ${p} ${e}`).toBe(
            "string",
          );
  });
});

describe("R11 field rules (3.4, 4.2)", () => {
  it("skipDirectoryRevoke is admin session only", () => {
    const body = { skipDirectoryRevoke: { reason: "directory gone" } };
    expect(PURGE_FIELD_RULES.skipDirectoryRevoke).toEqual({
      admin: "optional",
      token: "forbidden",
      oidc: "forbidden",
      user: "forbidden",
    });
    expect(checkPurgeFields(body, "admin")).toBeNull();
    for (const p of ["token", "oidc", "user"] as const)
      expect(checkPurgeFields(body, p), p).toEqual({
        field: "skipDirectoryRevoke",
        code: "forbidden",
      });
    expect(checkPurgeFields({}, "token")).toBeNull();
  });

  it("a token purging a deleting install gets details.needs admin_session", () => {
    expect(TOKEN_DELETING_PURGE.code).toBe("forbidden");
    expect(
      TOKEN_DELETING_PURGE.details("https://admin.example.com", "iabcdefgh234"),
    ).toEqual({
      needs: "admin_session",
      url: "https://admin.example.com/installs/iabcdefgh234",
    });
  });
});
