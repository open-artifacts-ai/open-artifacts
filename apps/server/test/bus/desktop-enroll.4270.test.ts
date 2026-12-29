// #4270 (P09): a desktop sign-in can enroll this machine on the bus. The token
// exchange (POST /auth/desktop/token) takes an optional `bus_machine_label`
// and, for the Desktop client, answers with `bus_machine`: the config the bus
// daemon reads from machine.json (hub, machine_id, label, machine_token). The
// machine is tied to the desktop token, so revoking that token (the app's
// sign-out) revokes the machine. Gated with the rest of /auth/desktop/* behind
// Quonfig `desktop.app`.
import { env } from "cloudflare:workers";
import { newMachineToken, ProvisionedMachineSchema } from "@oa/bus-protocol";
import { DESKTOP_APP_FLAG, newId, R } from "@oa/shared";
import { describe, expect, it } from "vitest";
import { createApp } from "../../src/app.js";
import { createPat } from "../../src/auth/pat.js";
import { appOrigin } from "../../src/http/errors.js";
import { MAX_ACTIVE_MACHINES } from "../../src/services/bus.js";
import { b64urlEncode, sha256Hex } from "../../src/util/crypto.js";
import { api } from "../helpers.js";
import {
  daemon,
  e,
  hello,
  type Member,
  machine,
  member,
  trackSocket,
  upgrade,
  waitFor,
  workerFetch,
} from "./helpers.js";

const app = createApp();
const APP_ORIGIN = "http://app.localhost";
const REDIRECT = "open-artifacts://auth/callback";
const FLAG_ON = { FLAG_OVERRIDES: `${DESKTOP_APP_FLAG}=true` };
const FLAG_OFF = { FLAG_OVERRIDES: "" };

type BusMachine = {
  hub: string;
  machine_id: string;
  label: string;
  machine_token: string;
};
type TokenBody = {
  session_token?: string;
  token_id?: string;
  bus_machine?: BusMachine;
  bus_machine_error?: string;
  error?: string;
};

const req = (
  path: string,
  init: RequestInit,
  over: Record<string, unknown>,
): Promise<Response> =>
  workerFetch(new Request(`${APP_ORIGIN}${path}`, init), { ...env, ...over });

function hidden(html: string, name: string): string {
  const m = new RegExp(`name="${name}"\\s+value="([^"]+)"`, "i").exec(html);
  if (!m?.[1]) throw new Error(`Missing hidden input ${name}`);
  return m[1];
}

/**
 * The whole desktop sign-in as the app drives it: authorize, approve in the
 * browser session, exchange the code. `tokenParams` are extra form fields of
 * the exchange; `tokenEnv` is the env of the exchange alone.
 */
async function desktopSignIn(
  who: Member,
  o: {
    client?: "desktop" | "ios";
    tokenParams?: Record<string, string>;
    tokenEnv?: Record<string, unknown>;
  } = {},
): Promise<{ status: number; body: TokenBody }> {
  const verifier = b64urlEncode(crypto.getRandomValues(new Uint8Array(32)));
  const challenge = b64urlEncode(
    new Uint8Array(
      await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)),
    ),
  );
  const q = new URLSearchParams({
    response_type: "code",
    code_challenge: challenge,
    code_challenge_method: "S256",
    state: b64urlEncode(crypto.getRandomValues(new Uint8Array(24))),
    redirect_uri: REDIRECT,
  });
  if (o.client) q.set("client", o.client);
  const consent = await req(
    `/auth/desktop/authorize?${q}`,
    { headers: { cookie: who.cookie } },
    FLAG_ON,
  );
  expect(consent.status).toBe(200);
  const html = await consent.text();
  const approve = await req(
    "/auth/desktop/authorize",
    {
      method: "POST",
      headers: {
        cookie: who.cookie,
        "content-type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({
        csrf: hidden(html, "csrf"),
        request: hidden(html, "request"),
        decision: "approve",
      }).toString(),
    },
    FLAG_ON,
  );
  let callbackHref: string;
  if (o.client === "ios") {
    expect(approve.status).toBe(302);
    callbackHref = approve.headers.get("location") ?? "";
  } else {
    expect(approve.status).toBe(200);
    const page = await approve.text();
    callbackHref =
      /id="oa-open"[^>]*href="([^"]+)"/
        .exec(page)?.[1]
        ?.replaceAll("&amp;", "&") ?? "";
  }
  const code = new URL(callbackHref).searchParams.get("code") ?? "";
  const res = await req(
    "/auth/desktop/token",
    {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        code_verifier: verifier,
        redirect_uri: REDIRECT,
        ...o.tokenParams,
      }).toString(),
    },
    o.tokenEnv ?? FLAG_ON,
  );
  const text = await res.text();
  let body: TokenBody = {};
  try {
    body = JSON.parse(text) as TokenBody;
  } catch {
    // The flag-off 404 is not JSON the test reads.
  }
  return { status: res.status, body };
}

type MachineRow = {
  id: string;
  label: string;
  tokenHash: string;
  desktopTokenId: string | null;
  revokedAt: number | null;
};
const machinesOf = async (userId: string): Promise<MachineRow[]> =>
  (
    await e.DB.prepare(
      `select id, label, token_hash as tokenHash, desktop_token_id as desktopTokenId,
        revoked_at as revokedAt from bus_machines where user_id = ?1 order by created_at`,
    )
      .bind(userId)
      .all<MachineRow>()
  ).results;

const audits = async (action: string, targetId: string) =>
  (
    await e.DB.prepare(
      "select actor_kind as actorKind, actor_id as actorId, detail from audit_events where action = ?1 and target_id = ?2",
    )
      .bind(action, targetId)
      .all<{ actorKind: string; actorId: string; detail: string }>()
  ).results;

describe("desktop sign-in enrolls the machine on the bus (#4270 P09)", () => {
  it("flag on: the exchange issues the daemon's config, and that machine token connects", async () => {
    const u = await member();
    const r = await desktopSignIn(u, {
      tokenParams: { bus_machine_label: "Ada's MacBook" },
    });
    expect(r.status).toBe(200);
    expect(r.body.bus_machine_error).toBeUndefined();
    const bm = r.body.bus_machine;
    if (!bm) throw new Error("no bus_machine in the token response");
    // The four fields packages/bus-daemon readConfig takes from machine.json.
    expect(Object.keys(bm).sort()).toEqual([
      "hub",
      "label",
      "machine_id",
      "machine_token",
    ]);
    expect(bm.hub).toBe(appOrigin(e));
    expect(bm.label).toBe("Ada's MacBook");
    ProvisionedMachineSchema.parse({
      machine_id: bm.machine_id,
      label: bm.label,
      machine_token: bm.machine_token,
    });

    // One machine row, tied to the desktop token, holding only the hash.
    const rows = await machinesOf(u.userId);
    expect(rows).toEqual([
      {
        id: bm.machine_id,
        label: "Ada's MacBook",
        tokenHash: await sha256Hex(bm.machine_token),
        desktopTokenId: r.body.token_id,
        revokedAt: null,
      },
    ]);
    const approved = await audits("machine.approve", bm.machine_id);
    expect(approved).toHaveLength(1);
    expect(approved[0]).toMatchObject({ actorKind: "user", actorId: u.userId });
    expect(approved[0]?.detail).not.toContain(bm.machine_token);
    expect(JSON.parse(approved[0]?.detail ?? "{}")).toMatchObject({
      label: "Ada's MacBook",
      via: "desktop_sign_in",
    });

    // No `oa-bus install`, no approval page: the issued token is a live machine.
    const d = await daemon(bm.machine_token);
    d.send(hello());
    await waitFor(d, "hello_ok");
    const list = await api(app, R.busMachines, r.body.session_token ?? "");
    expect(list.status).toBe(200);
    const { machines } = (await list.json()) as {
      machines: { id: string; connected: boolean | null }[];
    };
    expect(machines).toEqual([
      expect.objectContaining({ id: bm.machine_id, connected: true }),
    ]);
  });

  it("sign-out (the desktop token revoked with itself) revokes the machine and closes its socket", async () => {
    const u = await member();
    const cli = await machine("cli-box", u.userId);
    const independent = await daemon(cli.token);
    independent.send(hello());
    await waitFor(independent, "hello_ok");
    const r = await desktopSignIn(u, {
      tokenParams: { bus_machine_label: "desk" },
    });
    const bm = r.body.bus_machine;
    const pat = r.body.session_token ?? "";
    if (!bm) throw new Error("no bus_machine in the token response");
    const d = await daemon(bm.machine_token);
    d.send(hello());
    await waitFor(d, "hello_ok");

    const del = await api(app, `/api/v1/tokens/${r.body.token_id}`, pat, {
      method: "DELETE",
    });
    expect(del.status).toBe(204);
    expect((await d.closed).code).toBe(4403);
    // The independent CLI reauthorizes after an access change (#4833).
    expect((await independent.closed).code).toBe(1012);
    expect((await upgrade(bm.machine_token)).status).toBe(401);

    const rows = await machinesOf(u.userId);
    expect(rows.find((m) => m.id === bm.machine_id)?.revokedAt).not.toBeNull();
    // A machine the CLI enrolled is not this sign-in's to revoke.
    expect(rows.find((m) => m.id === cli.id)?.revokedAt).toBeNull();
    // Its token still passes the Worker's check: never the revoked answer
    // (401). Any token revoke closes the member's sockets, so a reconnect
    // this soon may be told to wait (429) by the hub.
    const again = await upgrade(cli.token);
    expect([101, 429]).toContain(again.status);
    if (again.webSocket) {
      again.webSocket.accept();
      trackSocket(again.webSocket);
    }

    const revoked = await audits("machine.revoke", bm.machine_id);
    expect(revoked).toHaveLength(1);
    expect(revoked[0]).toMatchObject({ actorKind: "user", actorId: u.userId });
  });

  it("sign-out revokes a machine that never connected", async () => {
    const u = await member();
    const r = await desktopSignIn(u, {
      tokenParams: { bus_machine_label: "desk" },
    });
    const bm = r.body.bus_machine;
    if (!bm) throw new Error("no bus_machine in the token response");
    const del = await api(app, `/api/v1/tokens/${r.body.token_id}`, u.cookie, {
      method: "DELETE",
    });
    expect(del.status).toBe(204);
    expect((await machinesOf(u.userId))[0]?.revokedAt).not.toBeNull();
    expect((await upgrade(bm.machine_token)).status).toBe(401);
  });

  it("revoking another token leaves the desktop machine alone", async () => {
    const u = await member();
    const first = await desktopSignIn(u, {
      tokenParams: { bus_machine_label: "desk" },
    });
    const second = await desktopSignIn(u);
    expect(second.body.bus_machine).toBeUndefined();
    const del = await api(
      app,
      `/api/v1/tokens/${second.body.token_id}`,
      u.cookie,
      { method: "DELETE" },
    );
    expect(del.status).toBe(204);
    const rows = await machinesOf(u.userId);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.desktopTokenId).toBe(first.body.token_id);
    expect(rows[0]?.revokedAt).toBeNull();
  });

  it("flag off: the exchange is 404 and no machine is made", async () => {
    const u = await member();
    const r = await desktopSignIn(u, {
      tokenParams: { bus_machine_label: "desk" },
      tokenEnv: FLAG_OFF,
    });
    expect(r.status).toBe(404);
    expect(r.body.bus_machine).toBeUndefined();
    expect(r.body.session_token).toBeUndefined();
    expect(await machinesOf(u.userId)).toEqual([]);
  });

  it("without bus_machine_label the exchange is unchanged: no machine, no bus fields", async () => {
    const u = await member();
    const r = await desktopSignIn(u);
    expect(r.status).toBe(200);
    expect(Object.keys(r.body).sort()).toEqual([
      "access_token",
      "session_token",
      "token_id",
      "token_type",
    ]);
    expect(await machinesOf(u.userId)).toEqual([]);
  });

  it("the iPhone client gets no machine", async () => {
    const u = await member();
    const r = await desktopSignIn(u, {
      client: "ios",
      tokenParams: { bus_machine_label: "phone" },
    });
    expect(r.status).toBe(200);
    expect(r.body.session_token).toBeTruthy();
    expect(r.body.bus_machine).toBeUndefined();
    expect(r.body.bus_machine_error).toBe("unsupported_client");
    expect(await machinesOf(u.userId)).toEqual([]);
  });

  it("bus off on the instance: sign-in still succeeds, with bus_off", async () => {
    const u = await member();
    const r = await desktopSignIn(u, {
      tokenParams: { bus_machine_label: "desk" },
      tokenEnv: { ...FLAG_ON, BUS_HUB: undefined },
    });
    expect(r.status).toBe(200);
    expect(r.body.session_token).toBeTruthy();
    expect(r.body.bus_machine).toBeUndefined();
    expect(r.body.bus_machine_error).toBe("bus_off");
    expect(await machinesOf(u.userId)).toEqual([]);
  });

  it("at the machine limit: sign-in still succeeds, with machine_limit", async () => {
    const u = await member();
    const now = Date.now();
    const rows = await Promise.all(
      Array.from({ length: MAX_ACTIVE_MACHINES }, async (_, i) => ({
        id: newId(),
        hash: await sha256Hex(newMachineToken()),
        label: `m${i}`,
      })),
    );
    await e.DB.batch(
      rows.map((m) =>
        e.DB.prepare(
          "insert into bus_machines (id, user_id, label, token_hash, created_at) values (?, ?, ?, ?, ?)",
        ).bind(m.id, u.userId, m.label, m.hash, now),
      ),
    );
    const r = await desktopSignIn(u, {
      tokenParams: { bus_machine_label: "desk" },
    });
    expect(r.status).toBe(200);
    expect(r.body.session_token).toBeTruthy();
    expect(r.body.bus_machine).toBeUndefined();
    expect(r.body.bus_machine_error).toBe("machine_limit");
    const capped = await req(
      R.desktopEnrollMachine,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${r.body.session_token}`,
          "content-type": "application/json",
        },
        body: "{}",
      },
      FLAG_ON,
    );
    expect(capped.status).toBe(409);
    expect(await capped.json()).toEqual({ error: "machine_limit" });
    expect(await machinesOf(u.userId)).toHaveLength(MAX_ACTIVE_MACHINES);
  });

  it("the label is cleaned as the device flow cleans it", async () => {
    const u = await member();
    const r = await desktopSignIn(u, {
      tokenParams: {
        bus_machine_label: `  desk\n\u0000top  ${"x".repeat(400)}`,
      },
    });
    expect(r.status).toBe(200);
    const label = r.body.bus_machine?.label ?? "";
    expect(label.startsWith("desktop ")).toBe(true);
    expect(label.length).toBeLessThanOrEqual(128);
    expect((await machinesOf(u.userId))[0]?.label).toBe(label);

    const blank = await desktopSignIn(u, {
      tokenParams: { bus_machine_label: " \n " },
    });
    expect(blank.body.bus_machine?.label).toBe("machine");
  });
});

describe("on-demand Desktop enrollment (#4847)", () => {
  const enroll = (
    token?: string,
    body: unknown = {},
    over: Record<string, unknown> = FLAG_ON,
    cookie?: string,
  ) =>
    req(
      R.desktopEnrollMachine,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(token ? { authorization: `Bearer ${token}` } : {}),
          ...(cookie ? { cookie } : {}),
        },
        body: JSON.stringify(body),
      },
      over,
    );
  it("enrolls, checks, rotates in the same slot and revokes with the interactive PAT", async () => {
    const u = await member();
    const { body } = await desktopSignIn(u);
    const pat = body.session_token;
    const created = await enroll(pat, { bus_machine_label: "  Desk\ntop  " });
    expect(created.status).toBe(200);
    expect(created.headers.get("cache-control")).toBe("no-store");
    const { bus_machine: m } = (await created.json()) as {
      bus_machine: BusMachine;
    };
    expect(m.hub).toBe(appOrigin(e));
    expect(m.label).toBe("Desktop");
    const hash = await sha256Hex(m.machine_token);
    expect(
      await (await enroll(pat, { credential_sha256: hash })).json(),
    ).toEqual({
      hub: m.hub,
      current: true,
      machine_id: m.machine_id,
      owned: true,
    });
    const approved = await audits("machine.approve", m.machine_id);
    expect(approved).toHaveLength(1);
    expect(JSON.stringify(approved)).not.toContain(m.machine_token);
    expect(await machinesOf(u.userId)).toMatchObject([
      { id: m.machine_id, desktopTokenId: body.token_id, tokenHash: hash },
    ]);
    const d = await daemon(m.machine_token);
    d.send(hello());
    await waitFor(d, "hello_ok");
    const replacement = await enroll(pat);
    expect(replacement.status).toBe(200);
    const second = ((await replacement.json()) as { bus_machine: BusMachine })
      .bus_machine;
    expect(second.machine_id).not.toBe(m.machine_id);
    expect((await d.closed).code).toBe(4403);
    expect((await upgrade(m.machine_token)).status).toBe(401);
    expect(await audits("machine.revoke", m.machine_id)).toHaveLength(1);
    expect(
      (await machinesOf(u.userId)).filter((m) => !m.revokedAt),
    ).toMatchObject([{ id: second.machine_id }]);
    const revoked = await api(
      app,
      `/api/v1/tokens/${body.token_id}`,
      pat ?? "",
      { method: "DELETE" },
    );
    expect(revoked.status).toBe(204);
    expect((await enroll(pat)).status).toBe(401);
    expect((await upgrade(second.machine_token)).status).toBe(401);
  });
  it("reuses a CLI enrollment without adopting it, recovers a revoked token and refuses another account", async () => {
    const u = await member();
    const cli = await machine("cli", u.userId);
    const { body } = await desktopSignIn(u);
    const pat = body.session_token;
    const check = { credential_sha256: await sha256Hex(cli.token) };
    expect(await (await enroll(pat, check)).json()).toMatchObject({
      current: true,
      owned: false,
      machine_id: cli.id,
    });
    expect(await machinesOf(u.userId)).toHaveLength(1);
    const other = await desktopSignIn(await member());
    expect((await enroll(other.body.session_token, check)).status).toBe(409);
    await e.DB.prepare("update bus_machines set revoked_at=? where id=?")
      .bind(Date.now(), cli.id)
      .run();
    const replacement = await enroll(pat, check);
    expect(replacement.status).toBe(200);
    expect(await replacement.json()).toMatchObject({
      bus_machine: { hub: appOrigin(e) },
    });
  });
  it("requires a real Desktop PKCE token, not a cookie, a renamed PAT, a read token or iOS", async () => {
    const u = await member();
    const ios = await desktopSignIn(u, { client: "ios" });
    const spoof = await createPat(e, u.userId, "Open Artifacts Desktop");
    const read = await createPat(e, u.userId, "Open Artifacts Desktop", "read");
    expect((await enroll()).status).toBe(401);
    expect((await enroll(undefined, {}, FLAG_ON, u.cookie)).status).toBe(403);
    for (const token of [spoof.token, read.token, ios.body.session_token])
      expect((await enroll(token)).status).toBe(403);
    expect(await machinesOf(u.userId)).toHaveLength(0);
  });
  it("recognizes pre-upgrade PKCE consent after a rename, but refuses a matching personal token", async () => {
    const u = await member();
    const { body } = await desktopSignIn(u);
    // Simulate the unmarked token left by a sign-in before migration 0111,
    // with no prior machine to identify it by.
    await e.DB.prepare(
      "update tokens set desktop_client=null, label='My laptop' where id=?",
    )
      .bind(body.token_id)
      .run();
    const personal = await api(app, R.tokens, u.cookie, {
      method: "POST",
      body: { label: "Open Artifacts Desktop" },
    });
    expect(personal.status).toBe(201);
    const { token } = (await personal.json()) as { token: string };
    expect((await enroll(token)).status).toBe(403);
    expect((await enroll(body.session_token)).status).toBe(200);
    expect(await machinesOf(u.userId)).toHaveLength(1);
  });
  it("can replace a revoked pre-upgrade machine even after its sign-in audit expired", async () => {
    const u = await member();
    const { body } = await desktopSignIn(u, {
      tokenParams: { bus_machine_label: "Old laptop" },
    });
    await e.DB.batch([
      e.DB.prepare("update tokens set desktop_client=null where id=?").bind(
        body.token_id,
      ),
      e.DB.prepare(
        "delete from audit_events where target_type='token' and target_id=?",
      ).bind(body.token_id),
      e.DB.prepare(
        "update bus_machines set revoked_at=? where desktop_token_id=?",
      ).bind(Date.now(), body.token_id),
    ]);
    expect((await enroll(body.session_token)).status).toBe(200);
    expect(await machinesOf(u.userId)).toHaveLength(2);
  });
  it("fails closed when Desktop or bus is off and refuses arbitrary origins", async () => {
    const u = await member();
    const {
      body: { session_token: pat },
    } = await desktopSignIn(u);
    expect((await enroll(pat, {}, FLAG_OFF)).status).toBe(404);
    expect(
      (await enroll(pat, {}, { ...FLAG_ON, BUS_HUB: undefined })).status,
    ).toBe(409);
    expect((await enroll(pat, { hub: "https://another.example" })).status).toBe(
      400,
    );
    expect(await machinesOf(u.userId)).toHaveLength(0);
  });
});
