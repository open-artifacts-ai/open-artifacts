import { env } from "cloudflare:workers";
import { WAITING_PERMISSION_HEADER } from "@oa/bus-protocol";
import { newId } from "@oa/shared";
import { describe, expect, it } from "vitest";
import { OWNER_ORG_ID } from "../../src/bus/hub.js";
import {
  applyWaiting,
  dueWaitingNotifications,
  nextWaitingNotifyDue,
  WAITING_NOTIFY_MS,
} from "../../src/bus/status.js";
import type { Env } from "../../src/env.js";
import {
  DEFAULT_PERMISSION_BODY,
  deliverMemberPush,
  dropPermissionPush,
  PERMISSION_PUSH_PREFIX,
  permissionPushBody,
  pushPayload,
  queuePush,
} from "../../src/services/push.js";
import { login } from "../helpers.js";
import { daemon, hubOf, inOwnerHub, machine, ns, up } from "./helpers.js";

const E = env as unknown as Env;

function seedLiveAgent(
  sql: SqlStorage,
  opts: { name?: string; machineLabel?: string } = {},
): string {
  const mId = newId();
  const aId = newId();
  sql.exec(
    "insert into machines (id, org_id, label, created_at) values (?, ?, ?, 1)",
    mId,
    OWNER_ORG_ID,
    opts.machineLabel ?? "MacBook Pro",
  );
  sql.exec(
    `insert into agents (id, org_id, namespace, name, kind, machine_id, native_ref, global, live, updated_at)
     values (?, ?, ?, ?, 'claude-code', ?, ?, 0, 1, 1)`,
    aId,
    OWNER_ORG_ID,
    `org/${aId.slice(0, 6).toLowerCase()}`,
    opts.name ?? "Builder",
    mId,
    newId(),
  );
  return aId;
}

describe("#3363 Slice 2: 5-minute permission wait push notification", () => {
  it.each([
    { moved: false, global: 0, expected: "Product" },
    { moved: true, global: 0, expected: "Builder" },
    { moved: true, global: 1, expected: "Product" },
  ])(
    "resolves waiting roles after a namespace change (moved=$moved, global=$global)",
    ({ moved, global, expected }) =>
      inOwnerHub((state) => {
        const sql = state.storage.sql;
        const agent = seedLiveAgent(sql);
        sql.exec(
          "insert into roles (id, org_id, namespace, name, lname, agent_id, set_at, held_since) select ?, org_id, namespace, 'Product', 'product', id, 1, 1 from agents where id = ?",
          newId(),
          agent,
        );
        if (moved)
          sql.exec(
            "update agents set namespace = ?, global = ? where id = ?",
            ns("reopened"),
            global,
            agent,
          );
        applyWaiting(sql, agent, { kind: "permission" }, 1000);
        expect(
          dueWaitingNotifications(sql, 1000 + WAITING_NOTIFY_MS, 50).find(
            (r) => r.id === agent,
          )?.name,
        ).toBe(expected);
      }),
  );

  it("notifies once at 5 minutes, does not repeat, and resets on a new wait", () =>
    inOwnerHub((state) => {
      const sql = state.storage.sql;
      const a = seedLiveAgent(sql, {
        name: "Builder",
        machineLabel: "MacBook Pro",
      });
      const t0 = 1_700_000_000_000;

      expect(
        applyWaiting(
          sql,
          a,
          { kind: "permission", label: "run a command" },
          t0,
        ),
      ).toBe(true);
      expect(nextWaitingNotifyDue(sql)).toBe(t0 + WAITING_NOTIFY_MS);

      // 1 ms before 5 minutes: not due yet.
      expect(
        dueWaitingNotifications(sql, t0 + WAITING_NOTIFY_MS - 1, 50).filter(
          (r) => r.id === a,
        ),
      ).toEqual([]);

      // At exactly 5 minutes: due once.
      const due = dueWaitingNotifications(
        sql,
        t0 + WAITING_NOTIFY_MS,
        50,
      ).filter((r) => r.id === a);
      expect(due).toEqual([
        {
          id: a,
          name: "Builder",
          machineLabel: "MacBook Pro",
          waitingLabel: "run a command",
          waitingSince: t0,
        },
      ]);

      // Already notified: not repeated later, even if label changes mid-wait.
      expect(
        dueWaitingNotifications(sql, t0 + 2 * WAITING_NOTIFY_MS, 50).filter(
          (r) => r.id === a,
        ),
      ).toEqual([]);
      applyWaiting(
        sql,
        a,
        { kind: "permission", label: "use a tool" },
        t0 + 2 * WAITING_NOTIFY_MS,
      );
      expect(
        dueWaitingNotifications(sql, t0 + 3 * WAITING_NOTIFY_MS, 50).filter(
          (r) => r.id === a,
        ),
      ).toEqual([]);

      // Clearing and starting a new wait notifies once after another 5 minutes.
      expect(applyWaiting(sql, a, null, t0 + 3 * WAITING_NOTIFY_MS)).toBe(true);
      const t1 = t0 + 4 * WAITING_NOTIFY_MS;
      expect(
        applyWaiting(sql, a, { kind: "permission", label: "edit a file" }, t1),
      ).toBe(true);
      expect(
        dueWaitingNotifications(sql, t1 + WAITING_NOTIFY_MS, 50).filter(
          (r) => r.id === a,
        ),
      ).toEqual([
        {
          id: a,
          name: "Builder",
          machineLabel: "MacBook Pro",
          waitingLabel: "edit a file",
          waitingSince: t1,
        },
      ]);
    }));

  it("clearing before 5 minutes cancels the notification", () =>
    inOwnerHub((state) => {
      const sql = state.storage.sql;
      const a = seedLiveAgent(sql);
      const t0 = 1_700_000_000_000;

      applyWaiting(sql, a, { kind: "permission", label: "run a command" }, t0);
      applyWaiting(sql, a, null, t0 + 2 * 60_000);
      expect(
        dueWaitingNotifications(sql, t0 + 6 * 60_000, 50).filter(
          (r) => r.id === a,
        ),
      ).toEqual([]);
    }));

  it("formats exact wording and strips any non-enum label (no prompt contents)", () => {
    expect(permissionPushBody("Builder", "MacBook Pro", "run a command")).toBe(
      "Builder is waiting for your OK on MacBook Pro (run a command)",
    );
    expect(permissionPushBody("Builder", "MacBook Pro", null)).toBe(
      "Builder is waiting for your OK on MacBook Pro",
    );
    // Defense in depth: arbitrary prompt text or command arguments never pass through.
    expect(
      permissionPushBody("Builder", "MacBook Pro", "rm -rf /secret/path"),
    ).toBe("Builder is waiting for your OK on MacBook Pro");

    const item = {
      kind: "ask" as const,
      key: `${PERMISSION_PUSH_PREFIX}agent-1:1000`,
      artifact_id: "",
      thread_id: "",
      asker_name: "Builder",
      excerpt: permissionPushBody("Builder", "MacBook Pro", "run a command"),
    };

    // Hide details (lockScreenDetail = false): generic line, no agent/machine/action.
    const hidden = pushPayload([item], false, "Open Artifacts");
    expect(hidden.body).toBe(DEFAULT_PERMISSION_BODY);
    expect(hidden.body).not.toContain("Builder");
    expect(hidden.body).not.toContain("MacBook Pro");
    expect(hidden.body).not.toContain("run a command");
    expect(hidden.href).toBe("/agents");
    expect(hidden.tag).toBe("needs-you");

    // Show details (lockScreenDetail = true): full wording.
    const shown = pushPayload([item], true, "Open Artifacts");
    expect(shown.body).toBe(
      "Builder is waiting for your OK on MacBook Pro (run a command)",
    );
    expect(shown.href).toBe("/agents");
    expect(shown.tag).toBe("needs-you");
  });

  it("respects Needs-you switch, quiet hours, and drops pending push when wait clears", async () => {
    const tag = newId().slice(0, 6).toLowerCase();
    const member = await login(`wait-push-${tag}@x.com`, "member");
    const agentId = newId();
    const since = Date.UTC(2026, 10, 28, 23, 0, 0); // 23:00 UTC
    const now = since + WAITING_NOTIFY_MS;

    // Enroll a push subscription for this member.
    await E.DB.prepare(
      "insert into push_subscriptions (id, user_id, endpoint, p256dh, auth, label, created_at) values (?1, ?2, ?3, 'k', 'a', 'phone', ?4)",
    )
      .bind(newId(), member.userId, `https://push.example/${tag}`, now)
      .run();

    // Turn Needs-you browser push OFF -> nothing queued.
    await E.DB.prepare(
      `insert into notification_prefs (user_id, needs_you_browser, browser_all_asks, quiet_start, quiet_end, time_zone, lock_detail, updated_at)
       values (?1, 0, 1, null, null, 'UTC', 0, ?2)`,
    )
      .bind(member.userId, now)
      .run();

    await queuePush(
      E,
      [member.userId],
      {
        key: `${PERMISSION_PUSH_PREFIX}${agentId}:${since}`,
        kind: "ask",
        artifactId: "",
        threadId: "",
        askerName: "Builder",
        excerpt: permissionPushBody("Builder", "MacBook Pro", "run a command"),
        askerRef: null,
        agentKey: null,
      },
      now,
    );
    const whenOff = await E.DB.prepare(
      "select key, send_after from push_pending where user_id = ?1 and key = ?2",
    )
      .bind(member.userId, `${PERMISSION_PUSH_PREFIX}${agentId}:${since}`)
      .first<{ key: string; send_after: number }>();
    expect(whenOff).toBeNull();

    // Turn Needs-you ON with quiet hours 22:00-08:00 UTC -> queued, held until 08:00 UTC.
    await E.DB.prepare(
      `update notification_prefs set needs_you_browser = 1, quiet_start = '22:00', quiet_end = '08:00' where user_id = ?1`,
    )
      .bind(member.userId)
      .run();

    await queuePush(
      E,
      [member.userId],
      {
        key: `${PERMISSION_PUSH_PREFIX}${agentId}:${since}`,
        kind: "ask",
        artifactId: "",
        threadId: "",
        askerName: "Builder",
        excerpt: permissionPushBody("Builder", "MacBook Pro", "run a command"),
        askerRef: null,
        agentKey: null,
      },
      now,
    );
    const held = await E.DB.prepare(
      "select key, excerpt, send_after from push_pending where user_id = ?1 and key = ?2",
    )
      .bind(member.userId, `${PERMISSION_PUSH_PREFIX}${agentId}:${since}`)
      .first<{ key: string; excerpt: string; send_after: number }>();
    expect(held?.excerpt).toBe(
      "Builder is waiting for your OK on MacBook Pro (run a command)",
    );
    expect(held?.send_after).toBe(Date.UTC(2026, 10, 29, 8, 0, 0));

    // Clearing the wait during quiet hours drops the pending push.
    await dropPermissionPush(E, member.userId, agentId, since);
    const afterDrop = await E.DB.prepare(
      "select key from push_pending where user_id = ?1 and key = ?2",
    )
      .bind(member.userId, `${PERMISSION_PUSH_PREFIX}${agentId}:${since}`)
      .first<{ key: string }>();
    expect(afterDrop).toBeNull();
  });

  it("handles real WebSocket agent_waiting set/clear, enforces cap, and arms 5m timer", async () => {
    const namespace = ns();
    const { token } = await machine("Laptop");

    // 1. Without negotiated capability, agent_waiting is refused with bad_frame.
    const legacy = await daemon(token);
    legacy.send({
      v: 1,
      id: "h1",
      type: "hello",
      machine_label: "Laptop",
      client_version: "0.1.0",
    });
    await legacy.next();
    legacy.send(up("u1", "legacy-ref", "Legacy", namespace));
    await legacy.next();
    legacy.send({
      v: 1,
      id: "w-legacy",
      type: "agent_waiting",
      from_ref: "legacy-ref",
      waiting: { kind: "permission", label: "run a command" },
    });
    expect(await legacy.next()).toMatchObject({
      id: "w-legacy",
      type: "error",
      code: "bad_frame",
    });
    legacy.close();
    await legacy.closed;

    // 2. With WAITING_PERMISSION_HEADER, agent_waiting sets waiting on roster + snapshot,
    //    preserves label on follow-up Notification(permission_prompt), arms the 5m timer,
    //    and clears cleanly on waiting: null.
    const d = await daemon(token, { [WAITING_PERMISSION_HEADER]: "1" });
    d.send({
      v: 1,
      id: "h2",
      type: "hello",
      machine_label: "Laptop",
      client_version: "0.1.0",
    });
    const helloOk = await d.next();
    expect(helloOk).toMatchObject({ type: "hello_ok" });

    const ref = `claude-${newId().slice(0, 8)}`;
    d.send(up("u2", ref, "LiveBuilder", namespace));
    await d.next();

    // PermissionRequest (Bash -> "run a command")
    d.send({
      v: 1,
      id: "w1",
      type: "agent_waiting",
      from_ref: ref,
      waiting: { kind: "permission", label: "run a command" },
    });
    d.send({ v: 1, id: "l1", type: "list", from_ref: ref });
    const roster1 = await d.next();
    expect(roster1.type).toBe("roster");
    if (roster1.type === "roster") {
      const me = roster1.agents.find((a) => a.bus_name === "LiveBuilder");
      expect(me?.waiting_permission).toMatchObject({
        kind: "permission",
        label: "run a command",
      });
    }

    // Follow-up Notification(permission_prompt) with no label keeps "run a command".
    d.send({
      v: 1,
      id: "w2",
      type: "agent_waiting",
      from_ref: ref,
      waiting: { kind: "permission" },
    });
    d.send({ v: 1, id: "l2", type: "list", from_ref: ref });
    const roster2 = await d.next();
    expect(roster2.type).toBe("roster");
    if (roster2.type === "roster") {
      const me = roster2.agents.find((a) => a.bus_name === "LiveBuilder");
      expect(me?.waiting_permission).toMatchObject({
        kind: "permission",
        label: "run a command",
      });
    }

    // REST snapshot (Agents page) shows waiting, and 5-minute timer is armed.
    const snap = await (await hubOf()).snapshot();
    const agent = snap.agents.find((a) => a.name === "LiveBuilder");
    expect(agent?.waiting).toMatchObject({
      kind: "permission",
      label: "run a command",
    });
    const armed = await inOwnerHub((s) => nextWaitingNotifyDue(s.storage.sql));
    expect(armed).not.toBeNull();

    // Clear on PostToolUse / answer (waiting: null) removes waiting everywhere.
    d.send({
      v: 1,
      id: "w3",
      type: "agent_waiting",
      from_ref: ref,
      waiting: null,
    });
    d.send({ v: 1, id: "l3", type: "list", from_ref: ref });
    const roster3 = await d.next();
    expect(roster3.type).toBe("roster");
    if (roster3.type === "roster") {
      const me = roster3.agents.find((a) => a.bus_name === "LiveBuilder");
      expect(me?.waiting_permission).toBeUndefined();
    }
    const snapAfter = await (await hubOf()).snapshot();
    expect(
      snapAfter.agents.find((a) => a.name === "LiveBuilder")?.waiting,
    ).toBeUndefined();
    d.close();
    await d.closed;
  });

  it("drops and revalidates quiet-hours permission push when session closes or starts a new wait", async () => {
    const namespace = ns();
    const { token, userId } = await machine("Laptop");
    const hub = await hubOf();
    const d = await daemon(token, { [WAITING_PERMISSION_HEADER]: "1" });
    d.send({
      v: 1,
      id: "h-q",
      type: "hello",
      machine_label: "Laptop",
      client_version: "0.1.0",
    });
    await d.next();

    const ref = `claude-qh-${newId().slice(0, 8)}`;
    d.send(up("u-q", ref, "QuietBuilder", namespace));
    await d.next();

    // Enroll a push subscription and enable quiet hours (22:00-08:00 UTC).
    const t0 = Date.UTC(2026, 10, 28, 23, 0, 0);
    await E.DB.prepare(
      "insert into push_subscriptions (id, user_id, endpoint, p256dh, auth, label, created_at) values (?1, ?2, ?3, 'k', 'a', 'phone', ?4)",
    )
      .bind(newId(), userId, `https://push.example/qh-${ref}`, t0)
      .run();
    await E.DB.prepare(
      `insert or replace into notification_prefs (user_id, needs_you_browser, browser_all_asks, quiet_start, quiet_end, time_zone, lock_detail, updated_at)
       values (?1, 1, 1, '22:00', '08:00', 'UTC', 1, ?2)`,
    )
      .bind(userId, t0)
      .run();

    // Start a permission wait and queue its quiet-hours-held push.
    d.send({
      v: 1,
      id: "w-q1",
      type: "agent_waiting",
      from_ref: ref,
      waiting: { kind: "permission", label: "run a command" },
    });
    d.send({ v: 1, id: "l-q1", type: "list", from_ref: ref });
    await d.next();

    const snap = await hub.snapshot();
    const agent = snap.agents.find((a) => a.name === "QuietBuilder");
    expect(agent?.waiting).toBeDefined();
    const firstSince = Date.parse(agent?.waiting?.since as string);
    const firstKey = `${PERMISSION_PUSH_PREFIX}${agent?.id}:${firstSince}`;

    // Verify activeWaitingKeys recognizes the exact live wait key, not a different since.
    expect(
      await hub.activeWaitingKeys([
        firstKey,
        `${PERMISSION_PUSH_PREFIX}${agent?.id}:${firstSince - 1000}`,
      ]),
    ).toEqual([firstKey]);

    await queuePush(
      E,
      [userId],
      {
        key: firstKey,
        kind: "ask",
        artifactId: "",
        threadId: "",
        askerName: "QuietBuilder",
        excerpt: permissionPushBody("QuietBuilder", "Laptop", "run a command"),
        askerRef: null,
        agentKey: null,
      },
      t0 + WAITING_NOTIFY_MS,
    );

    // Close the session via agent_down during quiet hours -> held row is dropped.
    d.send({ v: 1, id: "down-q", type: "agent_down", agent_ref: ref });
    d.send({ v: 1, id: "l-q2", type: "list", from_ref: ref });
    await d.next();

    // activeWaitingKeys no longer includes the closed session's wait.
    expect(await hub.activeWaitingKeys([firstKey])).toEqual([]);

    // Even if a stale row survived in D1 (e.g. eviction), delivery after quiet
    // hours revalidates against BusHub and sends 0 notifications.
    const afterQuiet = Date.UTC(2026, 10, 29, 8, 1, 0);
    await E.DB.prepare(
      `insert or replace into push_pending
         (id, user_id, key, kind, artifact_id, thread_id, asker_name, excerpt, asker_ref, agent_key, send_after, created_at)
       values (?1, ?2, ?3, 'ask', '', '', 'QuietBuilder', 'QuietBuilder is waiting for your OK on Laptop (run a command)', null, null, ?4, ?5)`,
    )
      .bind(
        newId(),
        userId,
        firstKey,
        afterQuiet - 1000,
        t0 + WAITING_NOTIFY_MS,
      )
      .run();

    const res = await deliverMemberPush(E, userId, afterQuiet);
    expect(res.sent).toBe(0);

    // Reopening the session with a new wait (new since) does not revive firstKey.
    d.send(up("u-q2", ref, "QuietBuilder", namespace));
    await d.next();
    d.send({
      v: 1,
      id: "w-q2",
      type: "agent_waiting",
      from_ref: ref,
      waiting: { kind: "permission", label: "edit a file" },
    });
    d.send({ v: 1, id: "l-q3", type: "list", from_ref: ref });
    await d.next();
    expect(await hub.activeWaitingKeys([firstKey])).toEqual([]);

    d.close();
    await d.closed;
  });
});
