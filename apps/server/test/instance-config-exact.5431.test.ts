// #5431: what an approval covers. The card's before/after is exact, the
// passkey signs that one proposal, and nothing applies once it is out of date.
import { env } from "cloudflare:workers";
import {
  type ConnectorSummary,
  HOSTED_AI_DEFAULT_MODEL,
  type InstanceConfigDiff,
  newId,
  R,
} from "@oa/shared";
import { afterEach, describe, expect, it } from "vitest";
import { runHostedAiTurn } from "../src/ai/loop.js";
import type { HostedAiMeter } from "../src/ai/meter-types.js";
import { createApp } from "../src/app.js";
import { callerOf } from "../src/auth/authz.js";
import { withBrokerProps } from "../src/auth/broker-transport.js";
import { sessionCookieName, signSession } from "../src/auth/session.js";
import { stmt } from "../src/db/stmt.js";
import { systemRows } from "../src/db/system-asks.js";
import type { Env } from "../src/env.js";
import { ApiError } from "../src/http/errors.js";
import { mintHostedAiJobCaller } from "../src/page-reads/index.js";
import {
  manageConnectors,
  proposeInstanceChange,
} from "../src/services/instance-config.js";
import {
  getAssistantPrefs,
  putAssistantPrefs,
} from "../src/services/instance-config-apply.js";
import { patchMember, SYSTEM_ACTOR } from "../src/services/members.js";
import { registerBegin, registerFinish } from "../src/services/passkeys.js";
import { createSpace, putSpaceMember } from "../src/services/spaces.js";
import { getProfile, getUser } from "../src/services/users.js";
import { TEST_BROKER_KEY } from "./auth-helpers.js";
import { api, fetchAndWait, login } from "./helpers.js";
import { FakeAuthenticator } from "./passkey-helper.js";

const app = createApp();
const FLAGS =
  "mcp.instance_config=true,asks.system=true,ai.connectors=true,agents.hosted_ai=true";
const envFor = (hosted: boolean, more: Partial<Env> = {}) =>
  ({
    ...env,
    FEATURES: "spaces",
    HOSTED: hosted ? "1" : undefined,
    TIER: "team",
    FLAG_OVERRIDES: FLAGS,
    ...more,
  }) as unknown as Env;

async function person(role: "owner" | "admin" | "member", domain = "x.com") {
  const session = await login(`exact-${role}-${newId()}@${domain}`, role);
  const user = await getUser(env as Env, session.userId);
  if (!user) throw new Error("Missing user");
  return { cookie: session.cookie, user };
}
type Person = Awaited<ReturnType<typeof person>>;

async function passkey(e: Env, user: Person["user"]) {
  const auth = await FakeAuthenticator.create();
  const { options } = await registerBegin(e, user, undefined);
  const { id } = await registerFinish(
    e,
    user,
    await auth.attest({
      challenge: options.challenge as string,
      origin: `http://${e.APP_HOST}`,
      rpId: e.APP_HOST.split(":")[0] as string,
    }),
    "Test Key",
    undefined,
  );
  await stmt(e.DB, "update passkeys set created_at = ?1 where id = ?2")
    .bind(Date.now() - 48 * 60 * 60_000, id)
    .run();
  return auth;
}

type Props = Record<string, unknown>;
const post = (
  e: Env,
  path: string,
  cookie: string,
  body: unknown,
  props?: Props,
) =>
  fetchAndWait(
    app,
    new Request(`http://app.localhost${path}`, {
      method: "POST",
      headers: {
        cookie,
        "x-oa-request": "1",
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
    }),
    e,
    props,
  );
const challenge = (e: Env, id: string, cookie: string, props?: Props) =>
  post(e, R.systemAskChallenge(id), cookie, { optionId: "approve" }, props);
const approve = (
  e: Env,
  id: string,
  cookie: string,
  assertion: unknown,
  props?: Props,
) =>
  post(
    e,
    R.systemAskAnswer(id),
    cookie,
    { optionId: "approve", assertion },
    props,
  );
async function sign(
  auth: Awaited<ReturnType<typeof passkey>>,
  e: Env,
  res: Response,
) {
  expect(res.status, await res.clone().text()).toBe(200);
  const { options } = (await res.json()) as {
    options: { challenge: string; rpId: string };
  };
  return auth.assert({
    challenge: options.challenge,
    origin: `http://${e.APP_HOST}`,
    rpId: options.rpId,
  });
}
const codeOf = async (res: Response) =>
  ((await res.json()) as { error?: { code?: string } }).error?.code;
const status = async (e: Env, user: Person["user"], id: string) =>
  (await systemRows(e, user.id, [id])).get(id)?.status;
const roleOf = async (id: string) => (await getUser(env as Env, id))?.role;
async function refused(p: Promise<unknown>, code: string) {
  const err = await p.then(
    () => null,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(ApiError);
  expect((err as ApiError).code).toBe(code);
}

/** One connector held by a fake Assistant object, recording what it is told. */
function connectors(e: Env, policy: ConnectorSummary["writePolicy"]) {
  const c = {
    id: "conn_1",
    slug: "tasks",
    name: "Tasks",
    authType: "bearer",
    serverUrl: "https://tasks.example.org/mcp",
    status: "connected",
    writePolicy: policy,
    attachedAssistants: [] as string[],
  };
  const calls: Record<string, unknown>[] = [];
  const stub = {
    async manage(a: Record<string, unknown>) {
      if (a.op === "list") return { data: { connectors: [c], catalog: [] } };
      calls.push(a);
      return { data: { connector: c } };
    },
  };
  return {
    c,
    calls,
    e: {
      ...e,
      ASSISTANT_AGENT: { idFromName: () => ({}), get: () => stub },
    } as unknown as Env,
  };
}

describe.each([false, true])("exact approvals (hosted %s)", (hosted) => {
  const e = envFor(hosted);
  const setRole = (by: Person, target: Person, role: "admin" | "member") =>
    proposeInstanceChange(e, by.user, {
      section: "members",
      operation: "members.set_role",
      targetId: target.user.id,
      patch: { role },
      reason: "Let them manage membership.",
      requestId: `req_${newId()}`,
    });

  it("refuses a proposal whose settings changed, before and after the prompt", async () => {
    const owner = await person("owner");
    const auth = await passkey(e, owner.user);
    const target = await person("member");
    const id = String((await setRole(owner, target, "admin")).systemAskId);

    // Moved between the prompt and the answer: verified, and still refused.
    const signed = await sign(auth, e, await challenge(e, id, owner.cookie));
    await patchMember(e, target.user.id, { role: "admin" }, SYSTEM_ACTOR);
    const late = await approve(e, id, owner.cookie, signed);
    expect(await codeOf(late)).toBe("preview_stale");
    expect(await status(e, owner.user, id)).toBe("pending");

    // Moved before the prompt: the passkey is never asked for.
    expect(await codeOf(await challenge(e, id, owner.cookie))).toBe(
      "preview_stale",
    );

    // Back to what the card shows: the same approval works again.
    await patchMember(e, target.user.id, { role: "member" }, SYSTEM_ACTOR);
    const again = await sign(auth, e, await challenge(e, id, owner.cookie));
    const done = await approve(e, id, owner.cookie, again);
    expect(done.status, await done.clone().text()).toBe(200);
    expect(await roleOf(target.user.id)).toBe("admin");
  });

  it("binds the signature to the stored diff", async () => {
    const owner = await person("owner");
    const auth = await passkey(e, owner.user);
    const target = await person("member");
    const id = String((await setRole(owner, target, "admin")).systemAskId);
    const signed = await sign(auth, e, await challenge(e, id, owner.cookie));
    await stmt(
      e.DB,
      `update ask_effects set payload_json =
         json_set(payload_json, '$.diff.reason', 'Something else') where id = ?1`,
    )
      .bind(id)
      .run();
    const res = await approve(e, id, owner.cookie, signed);
    expect(await codeOf(res)).toBe("passkey_failed");
    expect(await roleOf(target.user.id)).toBe("member");
  });

  it("shows every value a space change sets", async () => {
    const owner = await person("owner");
    const target = await person("member");
    const propose = async (
      operation: string,
      patch: Parameters<typeof proposeInstanceChange>[2]["patch"],
      targetId?: string,
    ) =>
      (
        await proposeInstanceChange(e, owner.user, {
          section: "spaces",
          operation,
          ...(targetId ? { targetId } : {}),
          patch,
          reason: "Research notes",
          requestId: `req_${newId()}`,
        })
      ).diff as InstanceConfigDiff;

    const name = `Research ${newId()}`;
    // The default is on the card even when the request leaves it out.
    expect((await propose("spaces.create", { name })).after).toEqual({
      name,
      publicLinks: true,
    });

    const space = await createSpace(e, callerOf(owner.user), {
      name,
      allMembersRole: null,
      publicLinks: true,
      addMe: true,
    });
    const userId = target.user.id;
    const label = { targetLabel: name, subject: target.user.email };
    expect(
      await propose(
        "spaces.set_member",
        { userId, spaceRole: "editor" },
        space.id,
      ),
    ).toMatchObject({
      ...label,
      before: { spaceRole: null },
      after: { spaceRole: "editor" },
    });
    await putSpaceMember(
      e,
      callerOf(owner.user),
      space.id,
      target.user.id,
      "viewer",
    );
    expect(
      await propose("spaces.remove_member", { userId }, space.id),
    ).toMatchObject({
      ...label,
      before: { spaceRole: "viewer" },
      after: { spaceRole: null },
    });
  });

  it("asks before a connector may write more or is disconnected", async () => {
    const me = await person("member");
    const auth = await passkey(e, me.user);
    const f = connectors(e, "ask_to_write");
    const connectorId = f.c.id;

    // Narrowing is reversible, so it applies.
    expect(
      await manageConnectors(f.e, me.user, {
        action: "toggle",
        connectorId,
        writePolicy: "read_only",
      }),
    ).toMatchObject({ status: "applied" });
    expect(f.calls.splice(0)).toHaveLength(1);

    const widen = await manageConnectors(f.e, me.user, {
      action: "toggle",
      connectorId,
      writePolicy: "allow_writes",
    });
    expect(widen).toMatchObject({
      status: "confirmation_required",
      confirm: "passkey",
      diff: {
        targetLabel: "Tasks",
        before: { writePolicy: "ask_to_write" },
        after: { writePolicy: "allow_writes" },
      },
    });
    const gone = await manageConnectors(f.e, me.user, {
      action: "disconnect",
      connectorId,
    });
    expect(gone.status).toBe("confirmation_required");
    expect(f.calls).toEqual([]);

    const id = String(gone.systemAskId);
    const plain = await post(f.e, R.systemAskAnswer(id), me.cookie, {
      optionId: "approve",
    });
    expect(await codeOf(plain)).toBe("passkey_required");
    expect(f.calls).toEqual([]);
    const signed = await sign(auth, f.e, await challenge(f.e, id, me.cookie));
    expect((await approve(f.e, id, me.cookie, signed)).status).toBe(200);
    expect(f.calls).toEqual([{ op: "delete", id: connectorId }]);
  });

  it("hands an API key to the browser under one named header", async () => {
    const me = await person("member");
    const f = connectors(e, "read_only");
    const stage = {
      action: "stage_custom",
      name: "Research tools",
      serverUrl: "https://tools.example.com/mcp",
      authType: "header",
    } as const;
    await refused(manageConnectors(f.e, me.user, stage), "bad_request");
    await refused(
      manageConnectors(f.e, me.user, {
        ...stage,
        authType: "bearer",
        headerName: "X-API-Key",
      }),
      "bad_request",
    );
    const staged = await manageConnectors(f.e, me.user, {
      ...stage,
      headerName: "X-API-Key",
      writePolicy: "allow_writes",
    });
    expect(staged.writePolicy).toBe("read_only");
    const token =
      new URL(String(staged.handoffUrl)).searchParams.get("handoff") ?? "";
    const view = await api(
      app,
      R.aiConnectorHandoff(token),
      me.cookie,
      {},
      f.e,
    );
    expect(await view.json()).toMatchObject({
      authType: "header",
      headerName: "X-API-Key",
      writePolicy: "read_only",
    });
    const complete = (customHeaders?: Record<string, string>) =>
      post(f.e, R.aiConnectorHandoffComplete(token), me.cookie, {
        ...(customHeaders ? { customHeaders } : {}),
      });
    const wrong: (Record<string, string> | undefined)[] = [
      undefined,
      { "X-Other": "sample" },
      { "X-API-Key": "sample", Cookie: "a=b" },
      { "X-API-Key": " " },
    ];
    for (const bad of wrong)
      expect(await codeOf(await complete(bad))).toBe("validation_error");
    expect(f.calls).toEqual([]);

    expect((await complete({ "X-API-Key": "sample-key" })).status).toBe(201);
    expect(f.calls).toMatchObject([
      {
        op: "create",
        input: {
          authType: "none",
          customHeaders: { "X-API-Key": "sample-key" },
          writePolicy: "read_only",
        },
      },
    ]);
    const rows = await stmt(
      e.DB,
      "select * from connector_handoffs where user_id = ?1",
    )
      .bind(me.user.id)
      .all();
    expect(JSON.stringify(rows.results)).not.toContain("sample-key");
  });
});

describe("sign-in domains", () => {
  // An accepted change holds the next one until the redeploy shows it.
  afterEach(() =>
    stmt(
      (env as Env).DB,
      "delete from settings where key = 'login_apply'",
    ).run(),
  );
  const HOSTED = envFor(true, {
    AUTH_DOMAINS: "",
    AUTH_DOMAIN_JOIN: "invite",
    AUTH_BROKER_URL: "https://auth.h.test",
    BROKER_SIGNING_KEY: TEST_BROKER_KEY,
    GOOGLE_CLIENT_SECRET: "",
  });
  const propose = (e: Env, by: Person, domains = ["acme.io"]) =>
    proposeInstanceChange(e, by.user, {
      section: "sharing",
      operation: "sharing.update_login_domains",
      patch: { allowedDomains: domains },
      reason: "Include the research division.",
      requestId: `req_${newId()}`,
    });
  async function freshLogin(by: Person, hd: string) {
    const row = await stmt(
      HOSTED.DB,
      "select session_epoch e from users where id = ?1",
    )
      .bind(by.user.id)
      .first<{ e: number }>();
    const now = Date.now();
    return `${sessionCookieName(HOSTED)}=${await signSession(HOSTED, by.user.id, now, { provider: "google", epoch: row?.e ?? 0, hd, authAt: now })}`;
  }

  it("is the owner's alone, and off where the server config decides", async () => {
    await refused(propose(HOSTED, await person("admin")), "forbidden");
    await refused(propose(envFor(false), await person("owner")), "bad_request");
  });

  it("applies through the platform after a fresh login proves the domain", async () => {
    const owner = await person("owner", "acme.io");
    const auth = await passkey(HOSTED, owner.user);
    const sent: string[] = [];
    const props = {
      LOGIN: {
        async fetch(req: Request) {
          sent.push(await req.text());
          return Response.json({ ok: true, applying: true }, { status: 202 });
        },
      },
      LOGIN_EDITABLE: true,
    };
    // No gate in scope, as in an Assistant turn: it can still be proposed.
    const staged = await withBrokerProps(null, () => propose(HOSTED, owner));
    expect(staged).toMatchObject({
      status: "confirmation_required",
      diff: {
        before: { allowedDomains: [], autoJoin: false },
        after: { allowedDomains: ["acme.io"], autoJoin: false },
      },
    });
    const id = String(staged.systemAskId);

    const other = await freshLogin(owner, "other.io");
    expect(await codeOf(await challenge(HOSTED, id, other, props))).toBe(
      "domain_unproven",
    );
    const cookie = await freshLogin(owner, "acme.io");
    expect(await codeOf(await challenge(HOSTED, id, cookie))).toBe(
      "apply_pending",
    );
    const signed = await sign(
      auth,
      HOSTED,
      await challenge(HOSTED, id, cookie, props),
    );
    expect(await codeOf(await approve(HOSTED, id, other, signed, props))).toBe(
      "domain_unproven",
    );
    expect(sent).toEqual([]);
    const done = await approve(HOSTED, id, cookie, signed, props);
    expect(done.status, await done.clone().text()).toBe(200);
    expect(sent).toHaveLength(1);
    expect(JSON.parse(sent[0] as string)).toMatchObject({
      hd: "acme.io",
      domains: ["acme.io"],
      autoJoin: false,
    });
  });

  it("asks for a fresh login first, but never to decline", async () => {
    const owner = await person("owner", "acme.io");
    const id = String((await propose(HOSTED, owner)).systemAskId);
    const now = Date.now();
    const old = `${sessionCookieName(HOSTED)}=${await signSession(HOSTED, owner.user.id, now - 3 * 60 * 60_000, { provider: "google", epoch: 0, hd: "acme.io", authAt: now - 3 * 60 * 60_000 })}`;
    expect(await codeOf(await challenge(HOSTED, id, old))).toBe(
      "reauth_required",
    );
    const no = await post(HOSTED, R.systemAskAnswer(id), old, {
      optionId: "reject",
    });
    expect(no.status, await no.clone().text()).toBe(200);
  });
});

describe("Assistant turns", () => {
  type Step = {
    model?: string;
    messages: { role: string; content?: string | null }[];
  };
  type Call = { name: string; arguments: Record<string, unknown> };
  const usage = { inputTokens: 10, cachedInputTokens: 0, outputTokens: 5 };
  const meter = {
    reserveTurn: async () => ({ allowed: true, reservationId: newId() }),
    settleTurn: async () => {},
    releaseTurn: async () => {},
  } as unknown as HostedAiMeter;

  /** Runs one turn that makes `calls` in order, one a step. */
  async function turn(
    user: Person["user"],
    calls: Call[],
    opts: { flags?: string; untrustedContext?: boolean; model?: string } = {},
  ) {
    const steps: Step[] = [];
    const stub = {
      servers: async () => [],
      report: async () => {},
      step: async (input: Step) => {
        const next = calls[steps.length];
        steps.push({ ...input, messages: [...input.messages] });
        return {
          content: next ? "" : "Done.",
          finishReason: next ? "tool_calls" : "stop",
          usage,
          toolCalls: next ? [{ id: `c${steps.length}`, ...next }] : [],
        };
      },
    };
    const e = envFor(true, {
      FLAG_OVERRIDES: opts.flags ?? FLAGS,
      AI: { run: async () => ({}) } as unknown as Ai,
      ASSISTANT_AGENT: {
        idFromName: () => ({}),
        get: () => stub,
      } as unknown as Env["ASSISTANT_AGENT"],
    });
    const auth = await mintHostedAiJobCaller(e, user.id);
    if (!auth) throw new Error("Missing caller");
    const result = await runHostedAiTurn({
      env: e,
      user: auth.user,
      caller: auth.caller,
      prompt: "Update my settings",
      entryPoint: "comment_mention",
      untrustedContext: opts.untrustedContext,
      model: opts.model,
      meter,
    });
    return { result, steps, system: steps[0]?.messages[0]?.content ?? "" };
  }
  const rename = (displayName: string): Call => ({
    name: "propose_instance_change",
    arguments: {
      section: "profile",
      operation: "profile.update",
      patch: { displayName },
      reason: "Asked for in this chat",
      requestId: `req_${newId()}`,
    },
  });

  it("uses the member's saved model and instructions, only with the flag on", async () => {
    const { user } = await person("member");
    const e = env as Env;
    await putAssistantPrefs(e, user.id, {
      model: "gpt-6-luna",
      customInstructions: "Answer in haiku.",
    });
    const on = await turn(user, []);
    expect(on.steps[0]?.model).toBe("gpt-6-luna");
    expect(on.result.model).toBe("gpt-6-luna");
    expect(on.system).toContain("Answer in haiku.");
    expect(on.system).toContain("configuration tools");

    // A model picked for this request wins over the saved one.
    const picked = await turn(user, [], { model: HOSTED_AI_DEFAULT_MODEL });
    expect(picked.steps[0]?.model).toBe(HOSTED_AI_DEFAULT_MODEL);

    const off = await turn(user, [], {
      flags: FLAGS.replace("config=true", "config=false"),
    });
    expect(off.steps[0]?.model).toBe(HOSTED_AI_DEFAULT_MODEL);
    expect(off.system).not.toContain("haiku");
    expect(off.system).not.toContain("configuration tools");
    // Another member is unaffected.
    expect((await getAssistantPrefs(e, newId())).customInstructions).toBe("");
  });

  it("applies a personal change directly until other people's text is read", async () => {
    const { user } = await person("member");
    const name = async () =>
      (await getProfile(env as Env, user.id)).displayName;
    await turn(user, [rename("Direct")]);
    expect(await name()).toBe("Direct");

    // A page search, and a thread that quotes someone else, both hold it.
    const read = { name: "search_artifacts", arguments: { query: "notes" } };
    const after = await turn(user, [read, rename("Injected")]);
    expect(await name()).toBe("Direct");
    expect(JSON.stringify(after.steps.at(-1)?.messages)).toContain(
      "confirmation_required",
    );
    await turn(user, [rename("Injected")], { untrustedContext: true });
    expect(await name()).toBe("Direct");
  });
});
