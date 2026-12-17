import {
  createExecutionContext,
  waitOnExecutionContext,
} from "cloudflare:test";
import { env } from "cloudflare:workers";
import { newId } from "@oa/shared";
import { expect, it } from "vitest";
import type { Env } from "../src/env.js";
import { authServer, oauthApi } from "../src/mcp/oauth-api.js";
import {
  beginAuthorizationReceipt,
  claimAuthorizationProducer,
  collectTerminalOAuthWriter,
  finishOAuthWriterRequest,
  oauthWriterExecutionContext,
  prepareOAuthWriterEnv,
  recoverSettledOAuthWriter,
} from "../src/mcp/oauth-receipts.js";
import { parseRefreshPin } from "../src/mcp/oauth-refresh-fences.js";
import { refreshPinKey } from "../src/mcp/oauth-refresh-runtime.js";
import { resetOAuthStoreMarkers } from "../src/mcp/oauth-store.js";
import {
  type MaintenanceCensus,
  maintenanceBudget,
  withMaintenanceBudget,
} from "../src/services/maintenance-budget.js";
import { getUser } from "../src/services/users.js";
import {
  APP,
  authorizeUrl,
  callWorker,
  E,
  nextIp,
  oauthToken,
  pkce,
} from "./mcp-helpers.js";

const read = (key: string) =>
  env.DB.prepare("select value from settings where key=?")
    .bind(key)
    .first<string>("value");
async function position(cursor: string, key: string) {
  await env.DB.prepare(
    "insert into settings(key,value) values (?,?) on conflict(key) do update set value=excluded.value",
  )
    .bind(cursor, key.slice(0, -1))
    .run();
}
const form = (fields: Record<string, string>) =>
  new Request(`${APP}/oauth/token`, {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      "cf-connecting-ip": nextIp(),
    },
    body: new URLSearchParams(fields).toString(),
  });

it.for(["kv", "dual", "d1"])(
  "%s retains an actual SDK original through immediate revocation, then drains and collects under its original cold ledgers",
  async (mode, context) => {
    const e = E({
      OAUTH_STORE: mode,
      ...(mode === "d1" ? { OAUTH_KV: undefined } : {}),
    }) as Env;
    const hist: Record<string, number[]> = {};
    const ledgers: Array<{ stage: string; census: MaintenanceCensus }> = [];
    const step = async (key: string, gc = false) => {
      await position(
        `oauth:receipt-maintenance:writer-${gc ? "gc" : "recovery"}-cursor`,
        key,
      );
      resetOAuthStoreMarkers();
      const budget = maintenanceBudget(e.DB, gc ? 35 : 47);
      const result = await withMaintenanceBudget(budget, () =>
        gc ? collectTerminalOAuthWriter(e) : recoverSettledOAuthWriter(e),
      );
      expect(result.admitted).toBe(true);
      if (!result.admitted)
        throw new Error("ordinary original ledger admission refused");
      expect(result.value.error).toBeUndefined();
      expect(result.value.checkpointed).toBe(true);
      expect(budget.census.rejected).toBe(0);
      expect(budget.census.statements).toBeLessThanOrEqual(gc ? 35 : 47);
      expect(budget.held).toBe(0);
      const name = `${gc ? "writer35" : "kernel47"}:${result.value.outcome}`;
      hist[name] ??= [];
      hist[name].push(budget.census.statements);
      ledgers.push({ stage: name, census: { ...budget.census } });
      return result.value.outcome;
    };
    const initial = await oauthToken(
      `refresh-life-${newId()}@example.test`.toLowerCase(),
      "Original lifetime",
      undefined,
      e,
    );
    const live = prepareOAuthWriterEnv(e, { tokenRequest: true }),
      ctx = createExecutionContext();
    const response = await authServer(live).fetch(
      form({
        grant_type: "refresh_token",
        client_id: initial.clientId,
        refresh_token: initial.refreshToken,
      }),
      live,
      oauthWriterExecutionContext(live, ctx),
    );
    expect(response.status).toBe(200);
    const tokens = (await response.json()) as {
      access_token: string;
      refresh_token: string;
    };
    const grantId = tokens.refresh_token.split(":")[1] as string;
    const control = JSON.parse(
      (await read(`oauth:control:user:${initial.member.userId}`)) as string,
    );
    const groupKey = `oauth:refresh-group:${control.producer}`;
    const before = JSON.parse((await read(groupKey)) as string);
    expect(before.summary).toMatchObject({
      allocated: 1,
      live: 1,
      finished: 0,
    });
    const memberKey = `oauth:refresh-member:${before.id}:0000000000000001`;
    const member = JSON.parse((await read(memberKey)) as string);
    const originalKey = member.root as string;
    const original = JSON.parse((await read(originalKey)) as string);
    expect(original.phase).toBe("writing");
    expect(original.lifetimeSettled).toBeUndefined();
    const user = await getUser(e, initial.member.userId);
    if (!user) throw new Error("missing actual member");
    const proof = await pkce();
    const authorization = await oauthApi(e).parseAuthRequest(
      new Request(authorizeUrl(initial.clientId, proof.challenge)),
    );
    // Ordinary approved-consent fixture: only the existing authenticated
    // receipt API creates its never-producing admission; no DB actor is forged.
    const replacement = await beginAuthorizationReceipt(e, user, {
      request: authorization,
      headers: new Headers(),
    });
    // This is the actual supported provider-response / original-finisher split,
    // not a fake crypto result, injected failure, sleep or capacity experiment.
    const revoke = await callWorker(
      form({
        token: tokens.refresh_token,
        token_type_hint: "refresh_token",
        client_id: initial.clientId,
      }),
      e,
    );
    expect(revoke.status).toBe(200);
    const pinKey = refreshPinKey(initial.member.userId, grantId);
    expect(
      parseRefreshPin((await read(pinKey)) as string, pinKey),
    ).toMatchObject({ revoked: true, releaseAfter: undefined });
    const ref = await env.DB.prepare(
      "select key,value from settings where key>=? and key<? order by key limit 1",
    )
      .bind(
        `oauth:refresh-group-ref:${before.id}:`,
        `oauth:refresh-group-ref:${before.id};`,
      )
      .first<{ key: string; value: string }>();
    expect(ref).not.toBeNull();
    const invalidation = JSON.parse(ref!.value).invalidation as string;
    const negativeKey = `oauth:writer:${invalidation}`;
    const negative = JSON.parse((await read(negativeKey)) as string);
    expect(negative).toMatchObject({
      phase: "committed",
      lifetimeSettled: true,
      negative: { invalidation },
    });
    expect(
      await read(`oauth:writer-ref:${invalidation}:negative-invalidation`),
    ).not.toBeNull();
    expect(JSON.parse((await read(groupKey)) as string).summary.live).toBe(1);
    expect(await step(groupKey)).toBe("sealed");
    const firstSeal = await read(`oauth:refresh-seal:${before.id}`);
    expect(JSON.parse(firstSeal as string)).toMatchObject({
      id: before.id,
      reason: "invalidation",
      through: 1,
    });
    const replacementBudget = maintenanceBudget(e.DB, 47);
    resetOAuthStoreMarkers();
    const claim = await withMaintenanceBudget(replacementBudget, () =>
      claimAuthorizationProducer(replacement),
    );
    expect(claim).toMatchObject({ claimed: false, outcome: "queued" });
    expect(replacementBudget.census.rejected).toBe(0);
    expect(replacementBudget.census.statements).toBeLessThanOrEqual(47);
    expect(replacementBudget.held).toBe(0);
    hist["replacement47:second-closer"] = [replacementBudget.census.statements];
    const secondControl = JSON.parse(
      (await read(before.clientControl)) as string,
    );
    const replacementOwner = secondControl.closer as string;
    expect(secondControl).toMatchObject({
      phase: "closing",
      closingPurpose: "replacement",
      producer: before.id,
    });
    expect(
      JSON.parse((await read(before.userControl)) as string),
    ).toMatchObject({
      closer: invalidation,
      closingPurpose: "refresh-invalidation",
    });
    expect(await read(`oauth:refresh-seal:${before.id}`)).toBe(firstSeal);
    const queued = JSON.parse(
      (await read(`oauth:receipt:${replacementOwner}`)) as string,
    );
    expect(queued).toMatchObject({ phase: "admitted", queued: true });
    expect(queued.producer).toBeUndefined();
    expect(queued.operation).toBeUndefined();
    await waitOnExecutionContext(ctx);
    expect(await finishOAuthWriterRequest(live)).toMatchObject({
      complete: true,
    });
    expect(JSON.parse((await read(groupKey)) as string).summary).toMatchObject({
      live: 0,
      finished: 1,
    });
    // Finite ordinary state-machine driving; each call is a separate unchanged
    // production stage and original reservation, with standard physical census.
    for (let n = 0; n < 40 && (await read(groupKey)); n++) {
      const outcome = await step(groupKey);
      if (outcome === "invalidation-released") {
        expect(
          JSON.parse((await read(before.userControl)) as string),
        ).toMatchObject({ phase: "open" });
        expect(
          JSON.parse((await read(before.clientControl)) as string),
        ).toMatchObject({
          phase: "closing",
          closer: replacementOwner,
          closingPurpose: "replacement",
        });
      }
      const currentMember = await read(memberKey);
      if (
        currentMember &&
        JSON.parse(currentMember).phase === "collecting" &&
        (await read(originalKey))
      )
        await step(originalKey, true);
      if (
        (await read(negativeKey)) &&
        !(await read(`oauth:writer-ref:${invalidation}:negative-invalidation`))
      )
        await step(negativeKey, true);
    }
    const pendingApproval = JSON.parse(
      (await read(`oauth:receipt:${replacementOwner}`)) as string,
    );
    expect(pendingApproval).toMatchObject({ phase: "admitted", queued: true });
    expect(pendingApproval.producer).toBeUndefined();
    expect(pendingApproval.operation).toBeUndefined();
    // A queued approval is intentionally durable until that SAME approval is
    // authenticated and resumed; draining the old group never mints it.
    expect(
      await read(
        `oauth:receipt-ref:${replacementOwner}:refresh-close:${before.id}`,
      ),
    ).toBeNull();
    for (const key of [before.userControl, before.clientControl]) {
      const control = JSON.parse((await read(key)) as string);
      expect(control.phase).toBe("open");
      expect(control.producer).toBeUndefined();
      expect(control.closer).toBeUndefined();
    }
    Object.assign(context.task.meta, {
      originalRefreshPhysicalCensus: hist,
      originalRefreshPhysicalLedgers: ledgers,
    });
    await context.annotate(JSON.stringify(hist), "physical-sql-census");
    console.info("refresh_original_census", mode, JSON.stringify(hist));
    expect(await read(groupKey)).toBeNull();
    expect(await read(originalKey)).toBeNull();
    expect(await read(memberKey)).toBeNull();
    expect(await read(`oauth:refresh-invalidation:${invalidation}`)).toBeNull();
    expect(
      await read(`oauth:writer-ref:${invalidation}:negative-invalidation`),
    ).toBeNull();
    const retained = parseRefreshPin((await read(pinKey)) as string, pinKey);
    expect(retained.revoked).toBe(true);
    expect(retained.releaseAfter).toBeGreaterThan(
      Math.floor(Date.now() / 1000),
    );
    // Positive original completion is not rollback of the earlier200 response;
    // the subsequent real revocation makes that credential unusable.
    const access = await callWorker(
      new Request(`${APP}/mcp`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          authorization: `Bearer ${tokens.access_token}`,
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      }),
      e,
    );
    expect(access.status).toBe(401);
  },
);
