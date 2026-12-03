import { DurableObject } from "cloudflare:workers";
import type { DirectoryMode, SyncStatus } from "@oa/shared";
import { withoutBrokerProps } from "../auth/broker-transport.js";
import { withoutCred } from "../auth/cred.js";
import { withRetries } from "../db/retry.js";
import type { Env } from "../env.js";
import type { AuditActor } from "../services/audit.js";
import {
  type MaintenanceJob,
  type MaintenanceOptions,
  runMaintenance,
  validateMaintenance,
} from "../services/maintenance.js";
import * as otpWaitImpl from "../test-hooks/otp-wait.js";
import {
  type KickReason,
  type MintFault,
  SyncEngine,
  type SyncJob,
  TokenBox,
} from "./sync.js";

export type { KickReason, SyncJob } from "./sync.js";

/**
 * One per install (idFromName(SYNC_DO_NAME)): Google polling, reconcile,
 * health and the queued access jobs (P3 T13). The engine (sync.ts) holds the
 * logic; this class is its alarm and RPC surface. The directory access token
 * lives in `box`, in memory only (sync.ts TokenBox).
 *
 * Every entry point runs withoutCred (#803): an RPC from a request never lends
 * this DO that request's credential. A row written here for a user's action
 * gets it explicitly on the actor (confirmHeld's and the snoozes' `by`, via
 * withRequestCred); alarm work records `system`.
 */
// `false` in release builds (build-flags.d.ts): no reference to test-hooks/.
const otpWait =
  typeof __OA_TEST_HOOKS_ALLOWED__ !== "undefined" &&
  __OA_TEST_HOOKS_ALLOWED__ === true &&
  otpWaitImpl;

export class DirectorySync extends DurableObject<Env> {
  private engine: SyncEngine;
  private box = new TokenBox();
  private readonly maintenanceEnv: Env;
  private maintenanceTail: Promise<unknown> = Promise.resolve();

  constructor(ctx: DurableObjectState, env: Env) {
    // D1 reads retry on a storage failure (db/retry.ts), one wrapper per env.
    super(ctx, withRetries(env));
    this.maintenanceEnv = env;
    this.engine = new SyncEngine(this.env, ctx.storage, ctx, this.box);
  }

  // `mode` on every call: the caller's directory mode (services/directory.ts
  // syncModeFor: hosted, the billing tier's), which the alarms then follow.

  kick(
    reason: KickReason,
    mode?: DirectoryMode,
    paused?: boolean,
  ): Promise<SyncStatus> {
    return withoutCred(() => this.engine.kick(reason, undefined, mode, paused));
  }

  status(): Promise<SyncStatus> {
    return withoutCred(() => this.engine.status());
  }

  /** A run is due and no token is in hand (services/directory.ts feedSync). */
  wantsToken(mode?: DirectoryMode, paused?: boolean): Promise<boolean> {
    return withoutCred(() => this.engine.wantsToken(undefined, mode, paused));
  }

  /** The caller's freshly minted token (never its capability), or why it failed. */
  handToken(
    forKey: string,
    h: { token: string } | { error: MintFault },
    mode?: DirectoryMode,
    paused?: boolean,
  ): Promise<void> {
    return withoutCred(() =>
      this.engine.handToken(forKey, h, undefined, mode, paused),
    );
  }

  /** Null: nothing confirmable (no hold, or an unreadable group). */
  confirmHeld(
    groupId: string,
    by?: AuditActor,
    mode?: DirectoryMode,
    paused?: boolean,
  ): Promise<SyncStatus | null> {
    return withoutCred(() =>
      this.engine.confirmHeld(groupId, by, undefined, mode, paused),
    );
  }

  /** Null: nothing snoozable (no sweep hold, or not yet re-read since #412). */
  snoozeHeld(
    groupId: string,
    by: AuditActor,
    reason: string | null,
  ): Promise<SyncStatus | null> {
    return withoutCred(() => this.engine.snoozeHeld(groupId, by, reason));
  }

  unsnoozeHeld(groupId: string, by: AuditActor): Promise<SyncStatus> {
    return withoutCred(() => this.engine.unsnoozeHeld(groupId, by));
  }

  /**
   * Test builds only (the otp/latest hook's `wait`, test-hooks/otp-wait.ts):
   * the row for `ek` changed. Release builds carry no reference to test-hooks/.
   */
  async testOtpChanged(ek: string): Promise<void> {
    if (otpWait) otpWait.otpChanged(ek);
  }

  /** Test builds only: the change count to read the row after; 0 in release builds. */
  async testOtpVersion(ek: string): Promise<number> {
    return otpWait ? otpWait.otpVersion(ek) : 0;
  }

  /** Test builds only: resolves when the row changed after `since`, or at the bound. */
  async testOtpWait(ek: string, since: number, ms: number): Promise<void> {
    if (otpWait) await otpWait.otpWaitAfter(ek, since, ms);
  }

  /** Test builds only (the directory-held hook); null in release builds. */
  testHold(
    groupId: string,
    email: string,
    on: boolean,
  ): Promise<boolean | null> {
    return withoutCred(() => this.engine.testHold(groupId, email, on));
  }

  reset(): Promise<void> {
    return withoutCred(() => this.engine.reset());
  }

  enqueue(job: SyncJob): Promise<void> {
    return withoutCred(() => this.engine.enqueue(job));
  }

  async maintenance(job: MaintenanceJob, options: MaintenanceOptions) {
    try {
      validateMaintenance(job, options);
    } catch {
      return {
        boundary: "invalid" as const,
        error: "invalid_maintenance_request" as const,
        invocation: crypto.randomUUID(),
        complete: false,
        census: { statements: 0, d1Calls: 0, failedCalls: 0, rejected: 1 },
        r2Failures: 0,
        progress: 0,
      };
    }
    const work = this.maintenanceTail
      .catch(() => {})
      .then(() =>
        withoutCred(() =>
          withoutBrokerProps(() =>
            runMaintenance(this.maintenanceEnv, job, options),
          ),
        ),
      );
    this.maintenanceTail = work.then(
      () => {},
      () => {},
    );
    return work;
  }

  async alarm(): Promise<void> {
    await withoutCred(() => this.engine.alarm());
  }
}
