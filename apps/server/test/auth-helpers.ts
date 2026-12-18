import { env } from "cloudflare:workers";
import { newId } from "@oa/shared";
import type { Env } from "../src/env.js";

/** The Google client id the fake Google issuer and direct() agree on. */
export const CID = "cid.apps.googleusercontent.com";

/** A valid Ed25519 PKCS#8 private key (base64url), for broker-mode configs. */
export const TEST_BROKER_KEY =
  "MC4CAQAwBQYDK2VwBCIEIAABAgMEBQYHCAkKCwwNDg8QERITFBUWFxgZGhscHR4f";

/**
 * The test env with direct sign-in (Google direct transport and codes) on.
 * Codes need email sending (AuthConfig.emailCodes), so it carries a no-op
 * mailer; pass `EMAIL: undefined` for an install that can't send.
 */
export function direct(over: Partial<Env> = {}): Env {
  return {
    ...env,
    ...mailer().env,
    AUTH_PROVIDERS: "google,email",
    AUTH_DOMAINS: "a.com",
    AUTH_DOMAIN_JOIN: "member",
    GOOGLE_CLIENT_ID: CID,
    GOOGLE_CLIENT_SECRET: "s",
    INSTALL_ID: "inst-a",
    ...over,
  } as Env;
}

/** A code-only trial: domain codes on, Google off, Turnstile configured. */
export const trial = (over: Partial<Env> = {}): Env =>
  direct({
    AUTH_PROVIDERS: "email",
    EMAIL_CODE_DOMAIN: "on",
    TURNSTILE_SITE_KEY: "k",
    TURNSTILE_SECRET: "s",
    ...over,
  });

const tagged = () => crypto.randomUUID().slice(0, 8);

/** A unique address under `domain`, so tests sharing one D1 never collide. */
export const uniq = (local: string, domain = "a.com") =>
  `${local}-${tagged()}@${domain}`;

/** Inserts a user (optionally Google-linked, optionally not active). Returns its id. */
export async function seedUser(
  email: string,
  role: "owner" | "admin" | "member" | "guest",
  o: { googleSub?: string; tenant?: string; status?: string } = {},
): Promise<string> {
  const id = newId();
  await env.DB.prepare(
    "insert into users (id, email, name, role, created_at, status) values (?, ?, ?, ?, ?, ?)",
  )
    .bind(
      id,
      email,
      email.split("@")[0],
      role,
      Date.now(),
      o.status ?? "active",
    )
    .run();
  if (o.googleSub)
    await env.DB.prepare(
      "insert into identities (provider, subject, tenant, user_id, created_at) values ('google', ?, ?, ?, ?)",
    )
      .bind(o.googleSub, o.tenant ?? "a.com", id, Date.now())
      .run();
  return id;
}

/** A share to `email` on a fresh artifact owned by a fresh member. */
export async function seedShare(email: string): Promise<string> {
  const owner = await seedUser(uniq("sharer"), "member");
  const art = newId();
  const now = Date.now();
  await env.DB.prepare(
    "insert into artifacts (id, owner_id, title, format, created_at, updated_at) values (?, ?, 't', 'markdown', ?, ?)",
  )
    .bind(art, owner, now, now)
    .run();
  await env.DB.prepare(
    "insert into shares (artifact_id, email, role, created_by, created_at) values (?, ?, 'viewer', ?, ?)",
  )
    .bind(art, email, owner, now)
    .run();
  return art;
}

export type SentMail = {
  from?: unknown;
  to: string;
  subject: string;
  text: string;
  html: string;
  headers?: Record<string, string>;
};

/** A fake `send_email` binding plus EMAIL_FROM; `codeFor` reads the last code sent to an address. */
export function mailer(fail = false) {
  const sent: SentMail[] = [];
  return {
    sent,
    env: {
      EMAIL_FROM: "noreply@mail.example.com",
      EMAIL: {
        async send(m: SentMail) {
          if (fail) throw new Error("E_SEND_FAILED");
          sent.push(m);
          return { messageId: `m${sent.length}` };
        },
      } as unknown as SendEmail,
    },
    codeFor(to: string): string {
      const m = [...sent].reverse().find((x) => x.to === to);
      const digits = m?.text.match(/\b(\d{4}) (\d{4})\b/);
      if (!digits) throw new Error(`no code sent to ${to}`);
      return `${digits[1]}${digits[2]}`;
    },
  };
}

/**
 * Metadata fixtures need the committed cutoff, not a claim that asynchronous
 * grant cleanup finished. Accept only the real locally branded pending error
 * AND its durable row. Other storage/auth/permission failures still reject.
 */
async function committedCutoffFixture(
  error: unknown,
  e: Env,
  userId: string,
  purpose: string,
) {
  const { isPendingPostCutoffGrantDemand } = await import(
    "../src/mcp/oauth-receipts.js"
  );
  if (!isPendingPostCutoffGrantDemand(error)) throw error;
  const demand = await e.DB.prepare(
    "select value from settings where key like 'oauth:cutoff-demand:%' and json_extract(value,'$.cutoff.id')=? and json_extract(value,'$.purpose')=? limit 1",
  )
    .bind(userId, purpose)
    .first<string>("value");
  if (!demand)
    throw new Error("expected_actual_committed_cutoff_demand", {
      cause: error,
    });
}

export async function establishStatusCutoff(
  ...args: Parameters<typeof import("../src/services/members.js").setUserStatus>
) {
  const { setUserStatus } = await import("../src/services/members.js");
  try {
    await setUserStatus(...args);
  } catch (error) {
    await committedCutoffFixture(error, args[0], args[1], "status");
  }
}
export async function establishRemovedCutoff(
  ...args: Parameters<typeof import("../src/services/members.js").removeMember>
) {
  const { removeMember } = await import("../src/services/members.js");
  try {
    await removeMember(...args);
  } catch (error) {
    await committedCutoffFixture(error, args[0], args[1], "status");
  }
}
export async function establishDeletedShareCutoff(
  ...args: Parameters<typeof import("../src/services/shares.js").deleteShare>
) {
  const userId = await args[0].DB.prepare(
    "select id from users where email=? and role='guest'",
  )
    .bind(args[3])
    .first<string>("id");
  const { deleteShare } = await import("../src/services/shares.js");
  try {
    await deleteShare(...args);
  } catch (error) {
    if (!userId) throw error;
    await committedCutoffFixture(error, args[0], userId, "guest-lapse");
  }
}

async function settlePostCutoffDemandKey(
  e: Env,
  key: string,
  opts: { sync?: boolean; pendingCount?: number } = {},
) {
  if (opts.sync !== false) {
    // A fresh invocation prepares the configured canonical mode before
    // entering its owned stage; no rollback override or raw binding changes.
    const { syncStoreMarkers } = await import("../src/mcp/oauth-store.js");
    await syncStoreMarkers(e, { fresh: true });
  }
  const api = await import("../src/mcp/oauth-receipts.js");
  const { maintenanceBudget, withMaintenanceBudget } = await import(
    "../src/services/maintenance-budget.js"
  );
  // The canonical stages have fair global selectors. A result for another
  // user is not this target's completion: drive bounded frames until this
  // exact demand has its own positive self-contained receipt.
  const pendingCount =
    opts.pendingCount ??
    Number(
      await e.DB.prepare(
        "select count(*) n from settings where (key>='oauth:cutoff-demand:' and key<'oauth:cutoff-demand;') or (key>='oauth:user-retirement:' and key<'oauth:user-retirement;')",
      ).first("n"),
    );
  const maxFrames = 64 + pendingCount * 32;
  const runStage = async (
    bound: number,
    fn: () => Promise<
      | { admitted: false }
      | { admitted: true; value: { outcome: string; error?: unknown } }
    >,
  ) => {
    const out = await withMaintenanceBudget(maintenanceBudget(e.DB, bound), fn);
    if (!out.admitted) throw new Error("cutoff_stage_not_admitted");
    if (out.value.error !== undefined) throw out.value.error;
    return out.value.outcome;
  };
  const stageDone: Record<string, Set<string>> = {
    retire: new Set(["empty", "pending", "writers-drained"]),
    effects: new Set(["empty", "pending", "cleanup-complete"]),
    terminal: new Set(["empty", "pending", "handoff-released"]),
  };
  let frames = 0;
  while (frames < maxFrames) {
    const admitted = await withMaintenanceBudget(
      maintenanceBudget(e.DB, 35),
      () => api.advanceOwnedUserGrantDemand(e, { demandKey: key }),
    );
    frames++;
    if (!admitted.admitted) throw new Error("cutoff_admission_failed");
    if (admitted.value.error !== undefined) throw admitted.value.error;
    if ("demandComplete" in admitted.value && admitted.value.demandComplete)
      return;
    for (const [name, bound, fn] of [
      ["retire", 40, () => api.advanceCutoffUserGrantRetirement(e)],
      ["effects", 43, () => api.advanceCutoffUserGrantEffects(e)],
      ["terminal", 33, () => api.advanceUserGrantTerminal(e)],
    ] as const) {
      const stop = stageDone[name] as Set<string>;
      while (frames < maxFrames) {
        const outcome = await runStage(bound, fn);
        frames++;
        if (stop.has(outcome)) break;
      }
    }
  }
  throw new Error("cutoff_never_reported_definitive_completion");
}

/** Real separate bounded normal stages for tests that require definitive deletion. */
export async function settlePostCutoffDemand(
  e: Env,
  userId: string,
  purpose:
    | "status"
    | "role-guest"
    | "erase"
    | "guest-lapse"
    | "directory"
    | "outbox"
    | "identity-reset",
) {
  const key = await e.DB.prepare(
    "select key from settings where key like 'oauth:cutoff-demand:%' and json_extract(value,'$.cutoff.id')=? and json_extract(value,'$.purpose')=? limit 1",
  )
    .bind(userId, purpose)
    .first<string>("key");
  if (!key) throw new Error("expected_pending_cutoff_before_real_stage_driver");
  await settlePostCutoffDemandKey(e, key);
}

/** Settle all currently recorded OAuth cutoff demands in real bounded stages. */
export async function settlePendingPostCutoffDemands(e: Env): Promise<number> {
  const rows = (
    await e.DB.prepare(
      "select key from settings where key>='oauth:cutoff-demand:' and key<'oauth:cutoff-demand;' order by key",
    ).all<{ key: string }>()
  ).results;
  if (!rows.length) return 0;
  const { syncStoreMarkers } = await import("../src/mcp/oauth-store.js");
  await syncStoreMarkers(e, { fresh: true });
  let remaining = rows.length;
  for (const row of rows) {
    await settlePostCutoffDemandKey(e, row.key, {
      sync: false,
      pendingCount: remaining,
    });
    remaining--;
  }
  return rows.length;
}

/** Explicit directory fixture workflow, never installed on the raw API helper.
 * A sync page can commit its cutoff and return pending. Advance the actual
 * captured demands through the canonical stages before retrying that page.
 */
export async function completeDirectoryApplyFixture<T>(
  e: Env,
  run: () => Promise<T>,
  afterPending?: () => Promise<unknown>,
): Promise<T> {
  const { isPendingPostCutoffGrantDemand } = await import(
    "../src/mcp/oauth-receipts.js"
  );
  for (let frame = 0; frame < 128; frame++) {
    let value: T | undefined;
    let error: unknown;
    try {
      value = await run();
    } catch (e) {
      error = e;
    }
    if (error !== undefined && !isPendingPostCutoffGrantDemand(error))
      throw error;
    const settled = await settlePendingPostCutoffDemands(e);
    if (!settled) {
      if (error !== undefined) throw error;
      return value as T;
    }
    await afterPending?.();
  }
  throw new Error("directory_fixture_did_not_reach_positive_completion");
}

/** Explicit multi-invocation fixture workflow; raw api/fetch helpers never retry. */
export async function completeCutoffRequestFixture(
  e: Env,
  userId: string,
  purpose: Parameters<typeof settlePostCutoffDemand>[2],
  request: () => Response | Promise<Response>,
): Promise<Response> {
  const first = await request();
  if (first.status !== 503) return first;
  const error = (await first.clone().json()) as {
    error?: { code?: string };
    code?: string;
  };
  if ((error.error?.code ?? error.code) !== "storage_unavailable") return first;
  const demand = await e.DB.prepare(
    "select 1 from settings where key>='oauth:cutoff-demand:' and key<'oauth:cutoff-demand;' and json_valid(value) and json_extract(value,'$.cutoff.id')=? and json_extract(value,'$.purpose')=? limit 1",
  )
    .bind(userId, purpose)
    .first();
  if (!demand) return first;
  await settlePostCutoffDemand(e, userId, purpose);
  return request(); // Fresh actor/target checks; never synthesize a success.
}

/** A completed status fixture uses actual cleanup; authorization errors stay errors. */
export async function completeStatusCutoffFixture(
  ...args: Parameters<typeof import("../src/services/members.js").setUserStatus>
) {
  const { setUserStatus } = await import("../src/services/members.js");
  const { syncStoreMarkers } = await import("../src/mcp/oauth-store.js");
  await syncStoreMarkers(args[0], { fresh: true });
  try {
    await setUserStatus(...args);
  } catch (error) {
    await committedCutoffFixture(error, args[0], args[1], "status");
    await settlePostCutoffDemand(args[0], args[1], "status");
    await setUserStatus(...args);
  }
}

/** Completed reset fixture; preserves failures and the real identity-owner batch. */
export async function completeIdentityResetFixture(
  ...args: Parameters<
    typeof import("../src/services/identity.js").resetIdentity
  >
) {
  const { resetIdentity } = await import("../src/services/identity.js");
  const { syncStoreMarkers } = await import("../src/mcp/oauth-store.js");
  await syncStoreMarkers(args[0], { fresh: true });
  try {
    await resetIdentity(...args);
  } catch (error) {
    await committedCutoffFixture(error, args[0], args[2], "identity-reset");
    await settlePostCutoffDemand(args[0], args[2], "identity-reset");
    await resetIdentity(...args);
  }
}

export async function completeErasedCutoffFixture(
  ...args: Parameters<typeof import("../src/services/members.js").eraseMember>
) {
  const { eraseMember } = await import("../src/services/members.js");
  const { syncStoreMarkers } = await import("../src/mcp/oauth-store.js");
  await syncStoreMarkers(args[0], { fresh: true });
  try {
    await eraseMember(...args);
  } catch (error) {
    await committedCutoffFixture(error, args[0], args[1], "erase");
    await settlePostCutoffDemand(args[0], args[1], "erase");
    await eraseMember(...args);
  }
}

export async function completeDirectoryDeletionFixture(
  ...args: Parameters<typeof import("../src/directory/apply.js").deleteUser>
) {
  const { deleteUser } = await import("../src/directory/apply.js");
  try {
    await deleteUser(...args);
  } catch (error) {
    await committedCutoffFixture(error, args[0], args[1], "status");
    await settlePostCutoffDemand(args[0], args[1], "status");
    await deleteUser(...args);
  }
}

export async function completeRemovedCutoffFixture(
  ...args: Parameters<typeof import("../src/services/members.js").removeMember>
) {
  const { removeMember } = await import("../src/services/members.js");
  const { syncStoreMarkers } = await import("../src/mcp/oauth-store.js");
  await syncStoreMarkers(args[0], { fresh: true });
  try {
    await removeMember(...args);
  } catch (error) {
    await committedCutoffFixture(error, args[0], args[1], "status");
    await settlePostCutoffDemand(args[0], args[1], "status");
    await removeMember(...args);
  }
}

export async function completeGuestRoleFixture(
  ...args: Parameters<typeof import("../src/services/members.js").patchMember>
) {
  const { patchMember } = await import("../src/services/members.js");
  try {
    await patchMember(...args);
  } catch (error) {
    await committedCutoffFixture(error, args[0], args[1], "role-guest");
    await settlePostCutoffDemand(args[0], args[1], "role-guest");
    await patchMember(...args);
  }
}

/** Explicit completed unshare workflow; never treats another failure as pending. */
export async function completeGuestLapseFixture(
  ...args: Parameters<
    typeof import("../src/services/shares.js").removeGuestIfUnshared
  >
) {
  const { removeGuestIfUnshared } = await import("../src/services/shares.js");
  try {
    return await removeGuestIfUnshared(...args);
  } catch (error) {
    const user = await args[0].DB.prepare("select id from users where email=?")
      .bind(args[1])
      .first<{ id: string }>();
    if (!user) throw error;
    await committedCutoffFixture(error, args[0], user.id, "guest-lapse");
    await settlePostCutoffDemand(args[0], user.id, "guest-lapse");
    return removeGuestIfUnshared(...args);
  }
}

/** Explicit fresh scheduled invocations for a positive completed-disconnect fixture. */
export async function completeDirectoryDisconnectFixture(
  e: Env,
  ctx: ExecutionContext,
) {
  const { scheduled, DIRECTORY_DISCONNECT_CRON } = await import(
    "../src/cron.js"
  );
  const { DirectoryMaintenancePending } = await import(
    "../src/directory/connect.js"
  );
  let limit = 2;
  for (let frame = 0; frame < limit; frame++) {
    try {
      await scheduled({ cron: DIRECTORY_DISCONNECT_CRON }, e, ctx);
      return;
    } catch (error) {
      if (!(error instanceof DirectoryMaintenancePending)) throw error;
      const raw = await e.DB.prepare(
        "select value from directory_state where key='disconnect.notice'",
      ).first<string>("value");
      if (raw === null) throw error;
      const root = JSON.parse(raw) as { count?: number };
      if (!Number.isSafeInteger(root.count) || (root.count ?? -1) < 0)
        throw error;
      limit = Math.max(limit, (root.count ?? 0) + 3);
    }
  }
  throw new Error("disconnect_fixture_has_unresolved_owned_work");
}
