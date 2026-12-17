import { env } from "cloudflare:workers";
import { newId } from "@oa/shared";
import { describe, expect, it } from "vitest";
import { configuredOwnerEmail, contactIdSql } from "../src/billing/contact.js";
import {
  admitOriginalRefresh,
  finishOriginalRefresh,
  releaseQuiescentRefreshControls,
} from "../src/mcp/oauth-refresh-runtime.js";
import {
  refreshAdmissionStatements,
  refreshExistingSealGuard,
  refreshFinishConfirmation,
  refreshFinishStatements,
  refreshFirstSealStatements,
  refreshRecoveredFinishStatements,
} from "../src/mcp/oauth-refresh-sql.js";
import {
  parseRefreshGroup,
  parseRefreshMember,
  REFRESH_CHECKED_GENESIS,
  type RefreshGroup,
  refreshAdmissionCutoverCurrentSQL,
  refreshCutoverCurrentSQL,
  refreshFinishKey,
  refreshMemberKey,
} from "../src/mcp/oauth-refresh-state.js";
import { oauthStoreAuthority } from "../src/mcp/oauth-store.js";

// Actual D1 transaction/closed-state component coverage. Authenticated original
// lifetimes and parent/GC integration are covered in oauth-refresh-lifecycle.
// These fixtures do not certify SDK original-lifetime/actor/effect proof and
// are not substitutes for the unchanged oauth-store integration assertions.
const encode = JSON.stringify;
const read = (key: string) =>
  env.DB.prepare("select value from settings where key=?")
    .bind(key)
    .first<string>("value");
const put = (key: string, value: unknown) =>
  env.DB.prepare(
    "insert into settings(key,value) values (?,?) on conflict(key) do update set value=excluded.value",
  )
    .bind(key, encode(value))
    .run();
const snapshot = async () => {
  const names = {
    backfilled: "oauth_store_backfilled",
    off: "oauth_kv_writes_off_since",
    copy: "oauth_store_copy_gen",
    state: "oauth_store_authority_state",
  };
  return Object.fromEntries(
    await Promise.all(
      Object.entries(names).map(async ([name, key]) => [name, await read(key)]),
    ),
  );
};

async function groupFixture(count = 3) {
  const group = newId();
  const userId = newId();
  const clientId = newId();
  const g: RefreshGroup = {
    userId,
    clientId,
    grantId: newId(),
    userGeneration: newId(),
    clientGeneration: newId(),
    authority: "unit-authority",
    policyStamp: "unit-policy",
    clientDigest: "a".repeat(64),
    grantPolicyDigest: "b".repeat(64),
    v: 1,
    family: "refresh-group",
    id: group,
    userControl: `oauth:control:user:${userId}`,
    clientControl: `oauth:control:client:${clientId}`,
    predecessor: null,
    summary: {
      allocated: count,
      live: count,
      finished: 0,
      finishHead: null,
      checked: 0,
      checkedHash: REFRESH_CHECKED_GENESIS,
    },
    gcThrough: 0,
    gc: { phase: "members", after: "", removed: 0 },
    phase: "open",
    seal: null,
    drained: null,
    successor: null,
  };
  const controls = {
    user: {
      v: 1,
      generation: g.userGeneration,
      phase: "open",
      producer: group,
      producerKind: "refresh-group",
    },
    client: {
      v: 1,
      generation: g.clientGeneration,
      phase: "open",
      producer: group,
      producerKind: "refresh-group",
    },
  };
  await put(`oauth:refresh-group:${group}`, g);
  await put(g.userControl, controls.user);
  await put(g.clientControl, controls.client);
  const scope = Object.fromEntries(
    [
      "userId",
      "clientId",
      "grantId",
      "userGeneration",
      "clientGeneration",
      "authority",
      "policyStamp",
      "clientDigest",
      "grantPolicyDigest",
    ].map((k) => [k, g[k as keyof RefreshGroup]]),
  );
  const frames: Record<string, unknown>[] = [];
  for (let ordinal = 1; ordinal <= count; ordinal++) {
    const owner = newId();
    const root = {
      v: 1,
      owner,
      kind: "refresh",
      clientId,
      userId,
      grantId: g.grantId,
      authority: g.authority,
      userGeneration: g.userGeneration,
      clientGeneration: g.clientGeneration,
      digest: "d".repeat(64),
      phase: "writing",
      count: 2,
      refresh: {
        group,
        ordinal,
        parentId: newId(),
        successorId: newId(),
        clientDigest: g.clientDigest,
        grantPolicyDigest: g.grantPolicyDigest,
        finish: null,
      },
    };
    const member = {
      v: 1,
      family: "refresh-member",
      group,
      ordinal,
      owner,
      scope,
      admissionDigest: "d".repeat(64),
      parentId: root.refresh.parentId,
      successorId: root.refresh.successorId,
      root: `oauth:writer:${owner}`,
      requestRef: `oauth:writer-ref:${owner}:request`,
      groupRef: `oauth:writer-ref:${owner}:refresh:${group}`,
      finish: null,
      phase: "joined",
      proof: null,
    };
    const groupRefBase = { v: 1, family: "refresh-member-ref", group, owner };
    const requestRefValue = encode({ v: 1, owner, kind: "request" });
    await put(member.root, root);
    await put(refreshMemberKey(group, ordinal), member);
    await put(member.groupRef, { ...groupRefBase, ordinal });
    await env.DB.prepare("insert into settings(key,value) values (?,?)")
      .bind(member.requestRef, requestRefValue)
      .run();
    frames.push({
      ...g,
      groupId: group,
      groupKey: `oauth:refresh-group:${group}`,
      owner,
      ownRoot: member.root,
      ownMember: refreshMemberKey(group, ordinal),
      ownGroupRef: member.groupRef,
      ownRequestRef: member.requestRef,
      oldRoot: encode(root),
      oldMember: encode(member),
      terminalRootBase: encode({
        ...root,
        lifetimeSettled: true,
        phase: "committed",
      }),
      groupRefBase: encode(groupRefBase),
      requestRefValue,
      admissionDigest: member.admissionDigest,
      authorityRows: await snapshot(),
    });
  }
  return { g, controls, frames, scope };
}

async function finish(frame: Record<string, unknown>) {
  const value = encode(frame);
  await env.DB.batch(
    refreshFinishStatements().map((sql) => env.DB.prepare(sql).bind(value)),
  );
}

async function sealedFixture(drained: boolean, empty = false) {
  const f = await groupFixture(empty ? 0 : 3);
  for (const index of empty ? [] : [1, 0, 2])
    await finish(f.frames[index] as Record<string, unknown>);
  const current = parseRefreshGroup(
    (await read(`oauth:refresh-group:${f.g.id}`)) as string,
  );
  const seal = {
    id: newId(),
    through: current.summary.allocated,
    reason: "quiescent" as const,
    initialSummary: { ...current.summary },
  };
  const checkedHash = empty ? REFRESH_CHECKED_GENESIS : "e".repeat(64);
  const g: RefreshGroup = {
    ...current,
    phase: drained ? "drained" : "sealed",
    seal,
    summary: {
      ...current.summary,
      checked: drained ? current.summary.allocated : 0,
      checkedHash: drained ? checkedHash : REFRESH_CHECKED_GENESIS,
    },
    drained: drained
      ? { sealId: seal.id, through: seal.through, checkedHash }
      : null,
  };
  if (drained && !empty) {
    const key = refreshMemberKey(g.id, g.summary.checked);
    const m = JSON.parse((await read(key)) as string);
    const root = await read(m.root);
    const link = await read(m.finish.key);
    await put(key, {
      ...m,
      phase: "checked",
      proof: {
        terminal: { key: m.root, value: root },
        effects: 2,
        effectsHash: "f".repeat(64),
        finish: { key: m.finish.key, value: link },
        previousCheckedHash: REFRESH_CHECKED_GENESIS,
        checkedHash,
      },
    });
  }
  await put(`oauth:refresh-group:${g.id}`, g);
  await put(`oauth:refresh-seal:${g.id}`, seal);
  return { ...f, g };
}

const current = async (
  g: RefreshGroup,
  sql = refreshAdmissionCutoverCurrentSQL(),
) =>
  env.DB.prepare(sql)
    .bind(encode({ ...g, groupKey: `oauth:refresh-group:${g.id}` }))
    .first();

describe("full refresh admission SQL compilation", () => {
  it("materializes all AR20 members and rolls back a refused original without an ordinal hole", async () => {
    const userId = newId(),
      clientId = newId(),
      grantId = newId();
    const userGeneration = newId(),
      clientGeneration = newId();
    const userKey = `oauth:control:user:${userId}`,
      clientKey = `oauth:control:client:${clientId}`;
    await put(userKey, { v: 1, generation: userGeneration, phase: "open" });
    await put(clientKey, { v: 1, generation: clientGeneration, phase: "open" });
    // This is SQL transaction coverage, not an authenticated SDK proof: this
    // random user has no row and its exact policy tuple is bound accordingly.
    const policyStamp = await env.DB.prepare(`select json_array(null,
      (select value from directory_state where key='sync.state'),0,
      (select value from settings where key='billing.plan'),
      (select value from settings where key='billing.check'),${contactIdSql("?1")}) as stamp`)
      .bind(configuredOwnerEmail(env))
      .first<string>("stamp");
    const scope = {
      userId,
      clientId,
      grantId,
      userGeneration,
      clientGeneration,
      authority: (await oauthStoreAuthority(env)).authority,
      policyStamp: policyStamp as string,
      clientDigest: "a".repeat(64),
      grantPolicyDigest: "b".repeat(64),
    };
    const input = {
      owner: newId(),
      digest: "d".repeat(64),
      parentId: newId(),
      successorId: newId(),
      preparedInitialCurrentId: "",
    };
    input.preparedInitialCurrentId = input.parentId;
    const request = {},
      store = {};
    const admitted = await admitOriginalRefresh(
      env,
      request,
      store,
      scope,
      input,
    );
    const control = JSON.parse((await read(userKey)) as string);
    const g = parseRefreshGroup(
      (await read(`oauth:refresh-group:${control.producer}`)) as string,
    );
    expect(g.summary).toMatchObject({ allocated: 1, live: 1, finished: 0 });
    const member = parseRefreshMember(
      (await read(refreshMemberKey(g.id, 1))) as string,
    );
    expect(member).toMatchObject({
      owner: input.owner,
      ordinal: 1,
      group: g.id,
      phase: "joined",
    });
    expect(await read(member.root)).not.toBeNull();
    expect(await read(member.requestRef)).not.toBeNull();
    expect(await read(member.groupRef)).not.toBeNull();
    await expect(
      admitOriginalRefresh(
        env,
        {},
        {},
        { ...scope, policyStamp: "refused-policy" },
        { ...input, owner: newId() },
      ),
    ).rejects.toThrow();
    expect(
      parseRefreshGroup((await read(`oauth:refresh-group:${g.id}`)) as string)
        .summary,
    ).toEqual(g.summary);
    expect(await read(refreshMemberKey(g.id, 2))).toBeNull();
    expect(await read(`oauth:refresh-route:${input.owner}`)).toBeNull();
    const live = JSON.parse(admitted.value);
    const terminal = JSON.stringify({
      ...live,
      lifetimeSettled: true,
      phase: "committed",
    });
    const result = await finishOriginalRefresh(
      env,
      admitted.cap,
      request,
      store,
      admitted.value,
      terminal,
    );
    expect(result.complete).toBe(true);
    expect(
      parseRefreshGroup((await read(`oauth:refresh-group:${g.id}`)) as string)
        .summary,
    ).toMatchObject({ allocated: 1, live: 0, finished: 1 });
    const secondRequest = {},
      secondStore = {};
    const following = await admitOriginalRefresh(
      env,
      secondRequest,
      secondStore,
      scope,
      {
        ...input,
        owner: newId(),
        parentId: input.successorId,
        preparedInitialCurrentId: input.successorId,
        successorId: newId(),
      },
    );
    expect(following.root.refresh.group).toBe(g.id);
    expect(
      parseRefreshGroup((await read(`oauth:refresh-group:${g.id}`)) as string)
        .summary,
    ).toMatchObject({ allocated: 2, live: 1, finished: 1 });
    await finishOriginalRefresh(
      env,
      following.cap,
      secondRequest,
      secondStore,
      following.value,
      JSON.stringify({
        ...JSON.parse(following.value),
        lifetimeSettled: true,
        phase: "committed",
      }),
    );
    await releaseQuiescentRefreshControls(env, { userId, clientId });
    const nextScope = { ...scope, grantPolicyDigest: "c".repeat(64) };
    const third = await admitOriginalRefresh(env, {}, {}, nextScope, {
      ...input,
      owner: newId(),
    });
    expect(third.root.refresh.group).not.toBe(g.id);
    expect(
      parseRefreshGroup(
        (await read(
          `oauth:refresh-group:${third.root.refresh.group}`,
        )) as string,
      ).summary,
    ).toMatchObject({ allocated: 1, live: 1 });
    expect(
      parseRefreshGroup((await read(`oauth:refresh-group:${g.id}`)) as string)
        .phase,
    ).toBe("sealed");
  });
  it("compiles all twenty transactional members at the actual D1 expression limit", async () => {
    const statements = refreshAdmissionStatements();
    expect(statements).toHaveLength(20);
    for (const sql of statements) {
      const result = await env.DB.prepare("explain " + sql)
        .bind("{}")
        .all();
      expect(result.success).toBe(true);
    }
  });
});

describe("disconnected refresh transaction core", () => {
  it("materializes root/member association for admission1,2,3 finishing2,1,3", async () => {
    const { g, frames } = await groupFixture();
    for (const index of [1, 0, 2])
      await finish(frames[index] as Record<string, unknown>);
    for (const [index, sequence] of [
      [0, 2],
      [1, 1],
      [2, 3],
    ]) {
      const frame = frames[index as number] as Record<string, unknown>;
      const root = JSON.parse((await read(frame.ownRoot as string)) as string);
      const member = parseRefreshMember(
        (await read(frame.ownMember as string)) as string,
      );
      expect(member.finish).toEqual({
        key: refreshFinishKey(g.id, sequence as number),
        sequence,
      });
      expect(root.refresh.finish).toEqual(member.finish);
      expect(
        await env.DB.prepare(`select ${refreshFinishConfirmation} as ok`)
          .bind(encode(frame))
          .first("ok"),
      ).toBe(1);
    }
    expect(
      parseRefreshGroup((await read(`oauth:refresh-group:${g.id}`)) as string)
        .summary.live,
    ).toBe(0);
  });

  it("rolls back BOTH associated rows and group when a strict link insert collides", async () => {
    const { g, frames } = await groupFixture(1);
    const frame = frames[0] as Record<string, unknown>;
    await put(refreshFinishKey(g.id, 1), { collision: true });
    await expect(finish(frame)).rejects.toThrow();
    expect(await read(frame.ownRoot as string)).toBe(frame.oldRoot);
    expect(await read(frame.ownMember as string)).toBe(frame.oldMember);
    expect(
      parseRefreshGroup((await read(`oauth:refresh-group:${g.id}`)) as string)
        .summary,
    ).toEqual(g.summary);
  });

  it("duplicate finish refuses and exact own confirmation survives a later head", async () => {
    const { g, frames } = await groupFixture(2);
    const first = frames[0] as Record<string, unknown>;
    await finish(first);
    await finish(frames[1] as Record<string, unknown>);
    await expect(finish(first)).rejects.toThrow();
    expect(
      await env.DB.prepare(`select ${refreshFinishConfirmation} as ok`)
        .bind(encode(first))
        .first("ok"),
    ).toBe(1);
    expect(
      parseRefreshGroup((await read(`oauth:refresh-group:${g.id}`)) as string)
        .summary.finished,
    ).toBe(2);
  });

  it("executes all four first-seal members for an exact quiescent empty group", async () => {
    const { g } = await groupFixture(0);
    const seal = {
      id: g.id,
      through: 0,
      reason: "quiescent",
      initialSummary: { ...g.summary },
    };
    const next = { ...g, phase: "sealed", seal };
    const frame = {
      ...g,
      groupId: g.id,
      groupKey: "oauth:refresh-group:" + g.id,
      oldGroup: encode(g),
      newGroup: encode(next),
      sealReason: "quiescent",
      sealKey: "oauth:refresh-seal:" + g.id,
      sealValue: encode(seal),
      authorityRows: await snapshot(),
    };
    await env.DB.batch(
      refreshFirstSealStatements().map((sql) =>
        env.DB.prepare(sql).bind(encode(frame)),
      ),
    );
    expect(await read(frame.groupKey)).toBe(frame.newGroup);
    expect(await read(frame.sealKey)).toBe(frame.sealValue);
    await expect(
      env.DB.batch(
        refreshFirstSealStatements().map((sql) =>
          env.DB.prepare(sql).bind(encode(frame)),
        ),
      ),
    ).rejects.toThrow();
    expect(await read(frame.groupKey)).toBe(frame.newGroup);
  });

  it("executes recovered6 association SQL from a seeded exact original checkpoint", async () => {
    const { g, frames } = await groupFixture(1);
    const first = frames[0] as Record<string, unknown>,
      root = JSON.parse(first.oldRoot as string);
    const old = {
      ...root,
      phase: "unknown",
      lifetimeSettled: true,
      recovery: { v: 1, count: 2, checked: 2, hash: "f".repeat(64) },
    };
    const terminal = {
      ...old,
      phase: "interrupted",
      recovery: { ...old.recovery, complete: true },
    };
    const frame = {
      ...first,
      oldRoot: encode(old),
      terminalRootBase: encode(terminal),
    };
    await env.DB.prepare("update settings set value=? where key=?")
      .bind(frame.oldRoot, first.ownRoot)
      .run();
    await env.DB.batch(
      refreshRecoveredFinishStatements().map((sql) =>
        env.DB.prepare(sql).bind(encode(frame)),
      ),
    );
    const member = parseRefreshMember(
      (await read(first.ownMember as string)) as string,
    );
    expect(member.finish).toEqual({
      key: refreshFinishKey(g.id, 1),
      sequence: 1,
    });
    expect(
      JSON.parse((await read(first.ownRoot as string)) as string).refresh
        .finish,
    ).toEqual(member.finish);
    // Recovery defers original request-ref deletion; the runtime validates the
    // actual original's numbered effect evidence before constructing this frame.
    expect(await read(first.ownRequestRef as string)).toBe(
      first.requestRefValue,
    );
  });

  it("materializes S4 and the atomic two-marker C orphan handoff, retaining every original witness", async () => {
    const f = await groupFixture();
    for (const index of [1, 0, 2])
      await finish(f.frames[index] as Record<string, unknown>);
    await releaseQuiescentRefreshControls(env, {
      userId: f.g.userId,
      clientId: f.g.clientId,
    });
    for (const key of [f.g.userControl, f.g.clientControl]) {
      const control = JSON.parse((await read(key)) as string);
      expect(control.phase).toBe("open");
      expect(control.producer).toBeUndefined();
      expect(control.producerKind).toBeUndefined();
    }
    const sealed = parseRefreshGroup(
      (await read(`oauth:refresh-group:${f.g.id}`)) as string,
    );
    expect(sealed.phase).toBe("sealed");
    expect(sealed.seal).toMatchObject({ reason: "quiescent", through: 3 });
    expect(await read(`oauth:refresh-seal:${f.g.id}`)).toBe(
      JSON.stringify(sealed.seal),
    );
    for (const frame of f.frames) {
      expect(await read(frame.ownRoot as string)).not.toBeNull();
      expect(await read(frame.ownMember as string)).not.toBeNull();
      expect(await read(frame.ownGroupRef as string)).not.toBeNull();
    }
  });
  it("the same C handoff cannot release a live original or an unknown lifetime", async () => {
    const f = await groupFixture(1),
      frame = f.frames[0] as Record<string, unknown>;
    await releaseQuiescentRefreshControls(env, {
      userId: f.g.userId,
      clientId: f.g.clientId,
    });
    expect(JSON.parse((await read(f.g.userControl)) as string).producer).toBe(
      f.g.id,
    );
    const root = JSON.parse((await read(frame.ownRoot as string)) as string);
    await put(frame.ownRoot as string, {
      ...root,
      phase: "unknown",
      lifetimeSettled: true,
    });
    await releaseQuiescentRefreshControls(env, {
      userId: f.g.userId,
      clientId: f.g.clientId,
    });
    expect(JSON.parse((await read(f.g.clientControl)) as string).producer).toBe(
      f.g.id,
    );
    expect(
      parseRefreshGroup((await read(`oauth:refresh-group:${f.g.id}`)) as string)
        .summary.live,
    ).toBe(1);
  });

  it("both C and AR accept exact drained-before-cutover with no successor", async () => {
    const { g } = await sealedFixture(true);
    expect(await current(g)).not.toBeNull();
    expect(await current(g, refreshCutoverCurrentSQL())).not.toBeNull();
  });

  it("accepts a sealed quiescent current group and the canonical empty drained case", async () => {
    expect(await current((await sealedFixture(false)).g)).not.toBeNull();
    expect(await current((await sealedFixture(true, true)).g)).not.toBeNull();
  });

  it("rejects malformed checked/head/seal/hash/successor rather than making a cutover", async () => {
    const { g } = await sealedFixture(true);
    const cases = [
      { ...g, summary: { ...g.summary, checked: "3" } },
      { ...g, summary: { ...g.summary, finishHead: null } },
      { ...g, seal: { ...g.seal, through: 2 } },
      { ...g, drained: { ...g.drained, checkedHash: "0".repeat(64) } },
      { ...g, successor: { group: newId(), cutover: "unrelated" } },
      { ...g, txn: { kind: "join", owner: newId(), ordinal: 4 } },
      { ...g, unrecognized: true },
    ];
    for (const candidate of cases) {
      await put(`oauth:refresh-group:${g.id}`, candidate);
      expect(await current(g)).toBeNull();
    }
  });

  it("refuses an unrelated control generation even for an otherwise valid drained group", async () => {
    const { g, controls } = await sealedFixture(true);
    await put(g.clientControl, { ...controls.client, generation: newId() });
    expect(await current(g)).toBeNull();
  });

  it("uses the same closed predicate in AR and does not hide extra transaction members", () => {
    const ar = refreshAdmissionStatements();
    expect(ar).toHaveLength(20);
    expect(ar.some((sql) => sql.includes("__OA_QUIESCENT_CURRENT__"))).toBe(
      false,
    );
    expect(refreshFinishStatements()).toHaveLength(8);
    expect(refreshRecoveredFinishStatements()).toHaveLength(6);
    expect(refreshFirstSealStatements()).toHaveLength(4);
    expect(ar[1]).toContain("with decision as materialized");
    expect(
      ar.every((sql) => new TextEncoder().encode(sql).length <= 100_000),
    ).toBe(true);
  });

  it("does not demand an all-open pair for a second authorized client closer", async () => {
    const { g, controls } = await sealedFixture(true, true);
    const userOwner = newId();
    const clientOwner = newId();
    const userRoot = {
      owner: userOwner,
      authority: g.authority,
      phase: "closing",
      userId: g.userId,
    };
    const clientRoot = {
      owner: clientOwner,
      authority: g.authority,
      phase: "closing",
      clientId: g.clientId,
    };
    const userControl = {
      ...controls.user,
      phase: "closing",
      closer: userOwner,
      closingPurpose: "user-retirement",
    };
    await put(`oauth:user-retirement:${userOwner}`, userRoot);
    await put(`oauth:retirement:${clientOwner}`, clientRoot);
    await put(g.userControl, userControl);
    const frame = {
      ...g,
      groupId: g.id,
      groupKey: `oauth:refresh-group:${g.id}`,
      authorityRows: await snapshot(),
      parentFamily: "client-retirement",
      parentPurpose: "retirement",
      parentOwner: clientOwner,
      parentKey: `oauth:retirement:${clientOwner}`,
      parentValue: encode(clientRoot),
      parentControl: g.clientControl,
      parentGeneration: g.clientGeneration,
      userControlValue: encode(userControl),
      userCloseOwner: userOwner,
      userClosePurpose: "user-retirement",
      userCloseFamily: "user-retirement",
      userCloseKey: `oauth:user-retirement:${userOwner}`,
      userCloseValue: encode(userRoot),
      sealKey: `oauth:refresh-seal:${g.id}`,
      sealValue: encode(g.seal),
    };
    expect(
      await env.DB.prepare(`select (${refreshExistingSealGuard}) as ok`)
        .bind(encode(frame))
        .first("ok"),
    ).toBe(1);
    expect(
      await env.DB.prepare(`select (${refreshExistingSealGuard}) as ok`)
        .bind(encode({ ...frame, parentOwner: userOwner }))
        .first("ok"),
    ).toBe(0);
  });
});
