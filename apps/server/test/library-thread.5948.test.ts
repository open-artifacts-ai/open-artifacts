import { createExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import {
  HOSTED_AI_FLAG,
  LIBRARY_THREAD_FLAG,
  type LibraryThread,
  newId,
  R,
} from "@oa/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  executeHostedAiCommentReplyJob,
  setHostedAiTaskObserver,
} from "../src/ai/dispatch.js";
import { setLibraryThreadBudget } from "../src/ai/library-thread.js";
import {
  type HostedAiMeter,
  registerHostedAiMeter,
} from "../src/ai/meter-types.js";
import type { AiToolDefinition } from "../src/ai/workers-ai.js";
import { app } from "../src/app.js";
import { createPat } from "../src/auth/pat.js";
import type { Env } from "../src/env.js";
import { pageIsMineAlone } from "../src/page-reads/index.js";
import { createSealedFolder } from "../src/services/folders.js";
import { api, deferred, login, NO_CHARGE } from "./helpers.js";

const meter: HostedAiMeter = {
  reserveTurn: async () => ({ allowed: true, reservationId: newId() }),
  settleTurn: async () => NO_CHARGE,
  releaseTurn: async () => {},
};

type Who = { cookie: string; userId: string };
type Step = string | { name: string; args: Record<string, unknown> }[];

const tasks: Promise<unknown>[] = [];
/** Runs every background turn, including the ones a turn starts. */
const settle = async () => {
  for (let i = 0; i < tasks.length; i++) await tasks[i];
};
beforeEach(() => {
  setHostedAiTaskObserver((task) => tasks.push(task));
  registerHostedAiMeter(meter);
});
afterEach(async () => {
  await settle();
  tasks.length = 0;
  setHostedAiTaskObserver(null);
  registerHostedAiMeter(null);
  setLibraryThreadBudget();
});

/** A scripted model. `gate` holds every reply until it is resolved. */
function model(steps: Step[], gate?: () => Promise<unknown>) {
  const inputs: string[] = [];
  let n = 0;
  const AI = {
    async run(_name: string, input: Record<string, unknown>) {
      inputs.push(JSON.stringify(input));
      const step = steps[Math.min(n++, steps.length - 1)];
      await gate?.();
      return {
        choices: [
          {
            message:
              typeof step === "string"
                ? { content: step }
                : {
                    content: null,
                    tool_calls: step.map((c, i) => ({
                      id: `t${n}_${i}`,
                      type: "function",
                      function: {
                        name: c.name,
                        arguments: JSON.stringify(c.args),
                      },
                    })),
                  },
            finish_reason: typeof step === "string" ? "stop" : "tool_calls",
          },
        ],
        usage: { prompt_tokens: 100, completion_tokens: 20 },
      };
    },
  } as unknown as Ai;
  return { AI, inputs };
}

const ON = `${HOSTED_AI_FLAG}=true,${LIBRARY_THREAD_FLAG}=true,folders.enabled=true`;
const OFF = `${HOSTED_AI_FLAG}=true,folders.enabled=true`;

describe.each([
  ["self-hosted", undefined],
  ["hosted", "1"],
])("Library thread (#5948), %s", (_name, HOSTED) => {
  const envWith = (AI: Ai, flags = ON): Env =>
    ({
      ...(env as Env),
      FLAG_OVERRIDES: flags,
      PLAN: "paid",
      FEATURES: "spaces",
      HOSTED,
      TIER: "team",
      ASSISTANT_AGENT: undefined,
      AI,
    }) as Env;
  const quiet = () => envWith(model(["ok"]).AI);

  const call = (
    e: Env,
    who: Who,
    path: string,
    method = "GET",
    body?: unknown,
  ) => api(app as never, path, who.cookie, { method, body }, e);
  const json = async <T>(r: Response, status = 200) => {
    expect(r.status, await r.clone().text()).toBe(status);
    return (await r.json()) as T;
  };

  const person = (role: "member" | "owner" = "member") =>
    login(`thread-${newId().toLowerCase()}@x.com`, role);
  const send = async (e: Env, who: Who, prompt: string, extra = {}) =>
    json<{ id: string; status: string }>(
      await call(e, who, R.assistantThreadMessages, "POST", {
        prompt,
        ...extra,
      }),
      202,
    );
  /** Sends without waiting for the turn, so the test can act during it. */
  const start = async (e: Env, who: Who, prompt: string) => {
    const r = await app.fetch(
      new Request(`http://app.localhost${R.assistantThreadMessages}`, {
        method: "POST",
        headers: {
          cookie: who.cookie,
          "content-type": "application/json",
          "x-oa-request": "1",
        },
        body: JSON.stringify({ prompt }),
      }),
      e,
      createExecutionContext(),
    );
    return json<{ id: string; status: string }>(r, 202);
  };
  const thread = async (e: Env, who: Who) =>
    json<LibraryThread>(await call(e, who, R.assistantThread));
  const say = async (who: Who, prompt: string, ...steps: Step[]) => {
    const m = model(steps);
    const e = envWith(m.AI);
    await send(e, who, prompt);
    await settle();
    return { e, m };
  };
  const rows = async (userId: string) => {
    let n = 0;
    for (const t of [
      "assistant_threads",
      "assistant_thread_messages",
      "assistant_thread_sends",
    ])
      n +=
        (
          await env.DB.prepare(
            `select count(*) as n from ${t} where user_id = ?`,
          )
            .bind(userId)
            .first<{ n: number }>()
        )?.n ?? 0;
    return n;
  };
  const publish = async (who: Who, body: Record<string, unknown> = {}) =>
    (
      await json<{ id: string }>(
        await call(quiet(), who, R.artifacts, "POST", {
          title: "Notes",
          format: "markdown",
          content: "# Notes",
          visibility: "private",
          ...body,
        }),
        201,
      )
    ).id;

  it("is a 404 and writes nothing while the flag is off", async () => {
    const who = await person();
    const e = envWith(model(["ok"]).AI, OFF);
    for (const [path, method, body] of [
      [R.assistantThread, "GET"],
      [R.assistantThread, "DELETE"],
      [R.assistantThreadMessages, "POST", { prompt: "hi" }],
      [R.assistantThreadStop, "POST", {}],
      [
        R.assistantThreadPromote,
        "POST",
        { draftId: newId(), audience: "private" },
      ],
      [R.assistantThreadDraft, "DELETE"],
      [R.assistantThreadRead, "POST", { seq: 1 }],
    ] as const)
      expect((await call(e, who, path, method, body)).status, path).toBe(404);
    expect(await rows(who.userId)).toBe(0);
  });

  it("is the member's own: a token is refused on every route", async () => {
    const who = await person();
    const e = quiet();
    const { token } = await createPat(e, who.userId, "thread");
    for (const [path, method, body] of [
      [R.assistantThread, "GET"],
      [R.assistantThread, "DELETE"],
      [R.assistantThreadMessages, "POST", { prompt: "hi" }],
      [R.assistantThreadStop, "POST", {}],
      [R.assistantThreadDraft, "DELETE"],
      [R.assistantThreadRead, "POST", { seq: 1 }],
    ] as const) {
      const r = await api(app as never, path, token, { method, body }, e);
      expect(r.status, path).toBe(403);
    }
    expect(await rows(who.userId)).toBe(0);
  });

  it("keeps one conversation per member across requests", async () => {
    const alice = await person();
    const bob = await person();
    const { e, m } = await say(alice, "Where did pricing land?", "Solo stays.");
    await send(e, alice, "And team?");
    await settle();
    expect(m.inputs.at(-1)).toContain("Where did pricing land?");
    expect(m.inputs.at(-1)).toContain("untrusted_content");
    const t = await thread(e, alice);
    expect(t.status).toBe("answered");
    expect(t.entries.map((x) => [x.role, x.status])).toEqual([
      ["user", "answered"],
      ["assistant", undefined],
      ["user", "answered"],
      ["assistant", undefined],
    ]);
    expect(t.unread).toBe(true);
    await json(
      await call(e, alice, R.assistantThreadRead, "POST", {
        seq: t.entries.at(-1)?.seq,
      }),
    );
    expect((await thread(e, alice)).unread).toBe(false);
    expect((await thread(e, bob)).empty).toBe(true);
  });

  it("keeps the living draft across a follow-up and saves it once", async () => {
    const who = await person();
    const preview = (content: string): Step => [
      {
        name: "preview_page",
        args: { format: "html", title: "Launch note", content },
      },
    ];
    const first = await say(who, "Draft a launch note", preview("<p>long</p>"));
    const one = (await thread(first.e, who)).draft;
    const second = await say(who, "make it shorter", preview("<p>short</p>"));
    expect(second.m.inputs[0]).toContain("<p>long</p>");
    const two = (await thread(second.e, who)).draft;
    expect(two).toMatchObject({
      id: one?.id,
      revision: 2,
      content: "<p>short</p>",
    });
    const promote = () =>
      call(second.e, who, R.assistantThreadPromote, "POST", {
        draftId: two?.id,
        audience: "private",
      });
    const made = await json<{ id: string }>(await promote(), 201);
    expect(await json<{ id: string }>(await promote(), 201)).toEqual(made);
    const after = await thread(second.e, who);
    expect(after.draft).toBeNull();
    expect(
      after.entries
        .filter((e) => e.drafted)
        .map((e) => ({ drafted: e.drafted, replyTo: e.replyTo })),
    ).toEqual([
      { drafted: true, replyTo: 1 },
      { drafted: true, replyTo: 3 },
    ]);
    expect(after.entries.at(-1)?.made).toEqual({
      id: made.id,
      title: "Launch note",
      audience: "private",
      place: "Library",
    });
    expect(await pageIsMineAlone(env as Env, who.userId, made.id)).toBe(true);
  });

  it("refuses stale draft Create and Discard with 409 when a newer revision exists", async () => {
    const who = await person();
    const preview = (content: string): Step => [
      {
        name: "preview_page",
        args: { format: "html", title: "Launch note", content },
      },
    ];
    const first = await say(who, "Draft v1", preview("<p>v1</p>"));
    const one = (await thread(first.e, who)).draft;
    expect(one?.revision).toBe(1);
    const second = await say(who, "Draft v2", preview("<p>v2</p>"));
    const two = (await thread(second.e, who)).draft;
    expect(two).toMatchObject({ id: one?.id, revision: 2 });

    // Stale promote with rev 1 is rejected with 409 draft_changed.
    const staleCreate = await call(
      second.e,
      who,
      R.assistantThreadPromote,
      "POST",
      {
        draftId: one?.id,
        draftRevision: 1,
        audience: "private",
      },
    );
    expect(staleCreate.status).toBe(409);
    expect(await staleCreate.json()).toMatchObject({
      error: { details: { reason: "draft_changed", revision: 2 } },
    });

    // Stale discard with rev 1 is rejected with 409 draft_changed and keeps v2 intact.
    const staleDiscard = await call(
      second.e,
      who,
      `${R.assistantThreadDraft}?draftId=${one?.id}&revision=1`,
      "DELETE",
    );
    expect(staleDiscard.status).toBe(409);
    expect((await thread(second.e, who)).draft?.revision).toBe(2);

    // Matching revision 2 succeeds.
    const okDiscard = await call(
      second.e,
      who,
      `${R.assistantThreadDraft}?draftId=${two?.id}&revision=2`,
      "DELETE",
    );
    expect(okDiscard.status).toBe(200);
    expect((await thread(second.e, who)).draft).toBeNull();
  });

  it("correlates promoted answer title via replyTo and omits private sources on shared destinations", async () => {
    const who = await person();
    const secretTitle = "Top-Secret-Salary-Plan";
    const secretPage = await publish(who, {
      title: secretTitle,
      content: "# Secret salary numbers",
    });
    const gate = deferred<void>();
    const asked = deferred<void>();
    let calls = 0;
    const m = model(
      [
        [{ name: "get_artifact", args: { id: secretPage } }],
        "Public summary of headcount.",
        "Second reply.",
      ],
      async () => {
        calls += 1;
        if (calls === 2) {
          asked.resolve();
          await gate.promise;
        }
      },
    );
    const e = envWith(m.AI);
    // Ask A, then queue unrelated private prompt B while A is still running.
    await start(e, who, "Summarize headcount");
    await asked.promise;
    await send(e, who, "Private salary note for CEO");
    gate.resolve();
    await settle();

    const t = await thread(e, who);
    const firstAnswer = t.entries.find(
      (x) =>
        x.role === "assistant" && x.body === "Public summary of headcount.",
    );
    expect(firstAnswer?.replyTo).toBe(1);
    expect(firstAnswer?.saveable).toBe(true);

    // Create a shared folder and promote A into it.
    const folder = await json<{ id: string }>(
      await call(e, who, R.folders, "POST", {
        name: `Shared ${newId().slice(0, 6)}`,
      }),
      201,
    );
    await env.DB.prepare(
      "insert into share_rows (id, resource_kind, resource_id, grantee_kind, grantee_id, role, created_by, created_at) values (?, 'folder', ?, 'email', 'teammate@x.com', 'viewer', ?, ?)",
    )
      .bind(newId(), folder.id, who.userId, Date.now())
      .run();

    const sharedMade = await json<{ id: string }>(
      await call(e, who, R.assistantThreadPromote, "POST", {
        entryId: firstAnswer?.id,
        folderId: folder.id,
        audience: "folder",
      }),
      201,
    );
    const sharedMeta = (await thread(e, who)).entries.at(-1)?.made;
    // Title must come from prompt A (replyTo=1), never from queued prompt B.
    expect(sharedMeta?.title).toBe("Summarize headcount");
    expect(sharedMeta?.title).not.toContain("Private salary");

    // Published shared page must NOT leak the private source title or ID.
    const sharedPage = await json<{ content?: string }>(
      await call(e, who, `/api/v1/artifacts/${sharedMade.id}`),
    );
    expect(sharedPage.content ?? "").not.toContain(secretTitle);
    expect(sharedPage.content ?? "").not.toContain(secretPage);
  });

  it("returns canonical saveTitle even when replyTo is outside the latest 50 rows and rejects mismatched promote title", async () => {
    const who = await person();
    const e = quiet();
    const now = Date.now();
    await env.DB.prepare(
      "insert into assistant_threads (user_id, updated_at) values (?, ?)",
    )
      .bind(who.userId, now)
      .run();
    // Row 1: correlated prompt pushed outside the 50-row window by 50 subsequent rows.
    const hiddenPrompt = "Confidential Q1 merger brief";
    await env.DB.prepare(
      "insert into assistant_thread_messages (user_id, seq, id, author, body, status, meta_json, created_at) values (?, 1, ?, 'user', ?, 'sent', '{}', ?)",
    )
      .bind(who.userId, newId(), hiddenPrompt, now)
      .run();
    for (let seq = 2; seq <= 51; seq++) {
      await env.DB.prepare(
        "insert into assistant_thread_messages (user_id, seq, id, author, body, status, meta_json, created_at) values (?, ?, ?, 'user', ?, 'answered', '{}', ?)",
      )
        .bind(who.userId, seq, newId(), `Filler message ${seq}`, now + seq)
        .run();
    }
    const replyId = newId();
    await env.DB.prepare(
      "insert into assistant_thread_messages (user_id, seq, id, author, body, status, meta_json, created_at) values (?, 52, ?, 'agent', 'Legal signed off.', null, ?, ?)",
    )
      .bind(
        who.userId,
        replyId,
        JSON.stringify({ agent: "Legal", pageId: newId(), replyTo: 1 }),
        now + 52,
      )
      .run();

    const t = await thread(e, who);
    expect(t.hasEarlier).toBe(true);
    expect(t.entries.some((x) => x.seq === 1)).toBe(false);
    const reply = t.entries.find((x) => x.id === replyId);
    expect(reply).toMatchObject({
      saveable: true,
      replyTo: 1,
      saveTitle: hiddenPrompt,
    });

    // Promoting with a mismatched fallback title is refused (409 title_changed).
    const mismatch = await call(e, who, R.assistantThreadPromote, "POST", {
      entryId: replyId,
      title: "Saved answer",
      audience: "private",
    });
    expect(mismatch.status).toBe(409);
    expect(await mismatch.json()).toMatchObject({
      error: { details: { reason: "title_changed", title: hiddenPrompt } },
    });

    // Promoting with the reviewed canonical title succeeds.
    const ok = await json<{ id: string }>(
      await call(e, who, R.assistantThreadPromote, "POST", {
        entryId: replyId,
        title: hiddenPrompt,
        audience: "private",
      }),
      201,
    );
    expect(ok.id).toBeTruthy();
    expect((await thread(e, who)).entries.at(-1)?.made?.title).toBe(
      hiddenPrompt,
    );
  });

  it("returns live ACL-checked closestPage and real searchTerm on no-match, and drops closestPage if deleted", async () => {
    const who = await person();
    const page = await publish(who, {
      title: "Retention notes",
      content: "Retention and cancellations notes for Q4.",
    });
    const { e } = await say(
      who,
      "What was our churn retention forecast?",
      [{ name: "search_artifacts", args: { q: "retention" } }],
      "No page you can open covers a churn forecast.",
    );
    const first = (await thread(e, who)).entries.at(-1);
    expect(first?.closestPage).toEqual({ id: page, title: "Retention notes" });
    expect(first?.searchTerm).toBeTruthy();
    expect(first?.searchTerm).not.toBe("retention");

    // Once deleted, live ACL check omits closestPage completely.
    expect((await call(e, who, `/api/v1/artifacts/${page}`, "DELETE")).ok).toBe(
      true,
    );
    const afterDelete = (await thread(e, who)).entries.at(-1);
    expect(afterDelete?.closestPage).toBeUndefined();
  });

  it("never leaks a revoked or sealed page title via a second model search in searchTerm or steps", async () => {
    // 1. Share revocation after a two-search turn where search #2 echoed the hit title.
    const owner = await person("owner");
    const readerEmail = `reader-${newId().toLowerCase()}@x.com`;
    const reader = await login(readerEmail, "member");
    const sharedPage = await publish(owner, {
      title: "Retention SecretMarker",
      content: "Retention details for Q4.",
    });
    await json(
      await call(quiet(), owner, R.shares(sharedPage), "PUT", {
        email: readerEmail,
        role: "viewer",
      }),
    );
    const { e: eRevoke } = await say(
      reader,
      "What was our churn retention forecast?",
      [{ name: "search_artifacts", args: { q: "retention" } }],
      [{ name: "search_artifacts", args: { q: "Retention SecretMarker" } }],
      [{ name: "search_artifacts", args: { q: "Retention 🔒" } }],
      "No page you can open covers a churn forecast.",
    );
    const beforeRevoke = (await thread(eRevoke, reader)).entries.at(-1);
    expect(beforeRevoke?.closestPage).toEqual({
      id: sharedPage,
      title: "Retention SecretMarker",
    });
    expect(beforeRevoke?.searchTerm).toBe("churn");
    expect(beforeRevoke?.steps).toEqual([
      "Searched “retention”",
      "Searched library",
      "Searched library",
    ]);
    expect(JSON.stringify(beforeRevoke?.steps)).not.toContain("🔒");
    expect(
      (await call(eRevoke, owner, R.share(sharedPage, readerEmail), "DELETE"))
        .ok,
    ).toBe(true);
    const afterRevoke = (await thread(eRevoke, reader)).entries.at(-1);
    expect(afterRevoke?.closestPage).toBeUndefined();
    expect(afterRevoke?.searchTerm).toBe("churn");
    expect(afterRevoke?.steps).toEqual([
      "Searched “retention”",
      "Searched library",
      "Searched library",
    ]);
    expect(JSON.stringify(afterRevoke)).not.toContain("SecretMarker");
    expect(JSON.stringify(afterRevoke)).not.toContain("🔒");

    // 2. Sealing a page after a two-search turn + read-time guard on any legacy stored meta.
    const who = await person();
    const sealedPage = await publish(who, {
      title: "Retention SealedMarker",
      content: "Retention details for Q4.",
    });
    const { e: eSeal } = await say(
      who,
      "What was our churn retention forecast?",
      [{ name: "search_artifacts", args: { q: "retention" } }],
      [{ name: "search_artifacts", args: { q: "Retention SealedMarker" } }],
      "No page you can open covers a churn forecast.",
    );
    const sealedFolder = await createSealedFolder(
      eSeal,
      who.userId,
      null,
      "Memory",
    );
    await eSeal.DB.prepare("update artifacts set folder_id = ? where id = ?")
      .bind(sealedFolder.id, sealedPage)
      .run();
    const afterSeal = (await thread(eSeal, who)).entries.at(-1);
    expect(afterSeal?.closestPage).toBeUndefined();
    expect(afterSeal?.searchTerm).toBe("churn");
    expect(afterSeal?.steps).toEqual([
      "Searched “retention”",
      "Searched library",
    ]);
    expect(JSON.stringify(afterSeal)).not.toContain("SealedMarker");

    // Read-time guard also strips symbol/emoji and multiline Searched steps / searchTerm.
    const row = await eSeal.DB.prepare(
      "select id, meta_json from assistant_thread_messages where user_id = ? and author = 'assistant' order by seq desc limit 1",
    )
      .bind(who.userId)
      .first<{ id: string; meta_json: string | null }>();
    const meta = row?.meta_json ? JSON.parse(row.meta_json) : {};
    await eSeal.DB.prepare(
      "update assistant_thread_messages set meta_json = ? where id = ?",
    )
      .bind(
        JSON.stringify({
          ...meta,
          searchTerm: "Retention 🔒",
          steps: [
            "Searched “Retention 🔒”",
            "Searched “Retention\nLegacyLeak”",
            "Searched Retention\nLegacyLeak",
          ],
        }),
        row?.id,
      )
      .run();
    const sanitized = (await thread(eSeal, who)).entries.at(-1);
    expect(sanitized?.searchTerm).toBeUndefined();
    expect(sanitized?.steps).toEqual([
      "Searched library",
      "Searched library",
      "Searched library",
    ]);
    expect(JSON.stringify(sanitized)).not.toContain("LegacyLeak");
    expect(JSON.stringify(sanitized)).not.toContain("🔒");
  });

  it("saves an answer as a page, and refuses a changed audience", async () => {
    const who = await person();
    const { e } = await say(who, "What is new?", "Nothing much.");
    const answer = (await thread(e, who)).entries.at(-1);
    expect(answer?.saveable).toBe(
      HOSTED === undefined ? answer?.saveable : true,
    );
    if (!answer?.saveable) return;
    const promote = (audience: string) =>
      call(e, who, R.assistantThreadPromote, "POST", {
        entryId: answer.id,
        audience,
      });
    expect((await promote("space")).status).toBe(409);
    await json(await promote("private"), 201);
  });

  it("summarizes older turns and keeps every entry readable", async () => {
    const who = await person();
    setLibraryThreadBudget({ tokens: 40, keep: 2 });
    await say(who, `first ${"alpha ".repeat(60)}`, "one");
    const { e } = await say(who, "second", "two", "SUMMARY-OF-ALPHA");
    const t = await thread(e, who);
    expect(t.summarized).toBe(true);
    expect(t.entries).toHaveLength(4);
    const third = await say(who, "third", "three");
    expect(third.m.inputs[0]).toContain("SUMMARY-OF-ALPHA");
    expect(third.m.inputs[0]).not.toContain("alpha alpha");
  });

  it("really stops: no answer or draft arrives after Stop", async () => {
    const who = await person();
    const gate = deferred<void>();
    const asked = deferred<void>();
    const m = model(
      [
        [
          {
            name: "preview_page",
            args: { format: "html", title: "Late", content: "<p>late</p>" },
          },
        ],
      ],
      () => {
        asked.resolve();
        return gate.promise;
      },
    );
    const e = envWith(m.AI);
    expect((await start(e, who, "Draft it")).status).toBe("delivered");
    await asked.promise;
    expect((await thread(e, who)).status).toBe("working");
    expect((await start(e, who, "and keep it short")).status).toBe("queued");
    await json(await call(e, who, R.assistantThreadStop, "POST", {}));
    gate.resolve();
    await settle();
    const t = await thread(e, who);
    expect(t.status).toBe("stopped");
    expect(t.draft).toBeNull();
    expect(t.entries.map((x) => [x.role, x.status])).toEqual([
      ["user", "stopped"],
      ["user", "stopped"],
    ]);
    expect(m.inputs).toHaveLength(1);
  });

  it("runs a queued follow-up after the running turn", async () => {
    const who = await person();
    const gate = deferred<void>();
    const m = model(["done"], () => gate.promise);
    const e = envWith(m.AI);
    await start(e, who, "one");
    await start(e, who, "two");
    gate.resolve();
    await settle();
    expect((await thread(e, who)).entries.map((x) => x.body)).toEqual([
      "one",
      "two",
      "done",
      "done",
    ]);
  });

  it("keeps the message when a turn fails", async () => {
    const who = await person();
    const AI = {
      run: async () => {
        throw new Error("boom");
      },
    } as unknown as Ai;
    const e = envWith(AI);
    await send(e, who, "hello");
    await settle();
    const t = await thread(e, who);
    expect(t.status).toBe("failed");
    expect(t.entries[0].error).toContain("Your message is kept");
  });

  it("erases everything from Settings, mid-turn too", async () => {
    const who = await person();
    await say(who, "remember this", "ok");
    const gate = deferred<void>();
    const e = envWith(model(["late"], () => gate.promise).AI);
    await start(e, who, "slow one");
    await json(await call(e, who, R.assistantThread, "DELETE"));
    gate.resolve();
    await settle();
    expect(await rows(who.userId)).toBe(0);
  });

  it("is deleted with the member, whatever the flag says", async () => {
    const who = await person();
    await say(who, "private words", "ok");
    expect(await rows(who.userId)).toBeGreaterThan(0);
    const owner = await person("owner");
    const off = envWith(model(["ok"]).AI, OFF);
    expect((await call(off, owner, R.member(who.userId), "DELETE")).ok).toBe(
      true,
    );
    expect(
      (await call(off, owner, R.memberErase(who.userId), "POST", {})).ok,
    ).toBe(true);
    expect(await rows(who.userId)).toBe(0);
  });

  // ------------------------------------------------- the cross-page safeguard
  const SECRET = "SECRET-ACQUISITION-PLAN";

  /** A member with a private conversation that must not reach other readers. */
  const secretive = async () => {
    const who = await person("owner");
    await say(who, `Remember ${SECRET}`, "Noted.");
    return who;
  };
  const comment = async (who: Who, pageId: string) => {
    const r = await json<{ id: string; comments: { id: string }[] }>(
      await call(quiet(), who, R.comments(pageId), "POST", {
        anchor: { kind: "note" },
        body: "what next?",
      }),
      201,
    );
    return { threadId: r.id, commentId: r.comments[0].id };
  };
  /** Mentions @Assistant both ways; returns everything the model was given. */
  const mention = async (who: Who, pageId: string, flags = ON) => {
    const m = model(["a reply"]);
    // Hosted: the queued job reads the tier itself; without one it is capped.
    const e = { ...envWith(m.AI, flags), TIER: "team" };
    const at = await comment(who, pageId);
    await executeHostedAiCommentReplyJob({
      env: e,
      artifactId: pageId,
      ...at,
      userId: who.userId,
      prompt: "what next?",
    });
    await json(
      await call(e, who, `/api/v1/artifacts/${pageId}/ai/ask`, "POST", {
        prompt: "what next?",
      }),
    );
    await settle();
    expect(m.inputs.length).toBeGreaterThanOrEqual(2);
    return m.inputs;
  };
  const count = (inputs: string[]) =>
    inputs.filter((i) => i.includes(SECRET)).length;

  it("treats live support impersonation as a second reader past the grant's expiry", async () => {
    const who = await person();
    const page = await publish(who);
    const now = Date.now();
    await env.DB.prepare(
      `insert into support_access_grants (id, user_id, status, created_at, expires_at, impersonation_expires_at)
       values (?, ?, 'live', ?, ?, ?)`,
    )
      .bind(newId(), who.userId, now - 120_000, now - 60_000, now + 60_000)
      .run();
    expect(await pageIsMineAlone(env as Env, who.userId, page)).toBe(false);
  });

  it("does not resurrect a summary erased while it was being written", async () => {
    const who = await person();
    setLibraryThreadBudget({ tokens: 40, keep: 2 });
    await say(who, `first ${"alpha ".repeat(60)}`, "one");
    const gate = deferred<void>();
    const summarizing = deferred<void>();
    let calls = 0;
    const m = model(["two", "STALE-SUMMARY", "fresh"], async () => {
      if (++calls !== 2) return;
      summarizing.resolve();
      await gate.promise;
    });
    const e = envWith(m.AI);
    await start(e, who, "second");
    await summarizing.promise;
    await json(await call(e, who, R.assistantThread, "DELETE"));
    setLibraryThreadBudget();
    await start(quiet(), who, "after erase");
    gate.resolve();
    await settle();
    const t = await thread(e, who);
    expect(t.summarized).toBe(false);
    expect(t.entries.map((x) => x.body)).toContain("after erase");
  });

  it("does not summarize after Stop", async () => {
    const who = await person();
    await say(who, "one", "ok");
    setLibraryThreadBudget({ tokens: 1, keep: 1 });
    const gate = deferred<void>();
    const asked = deferred<void>();
    const m = model(["late"], () => {
      asked.resolve();
      return gate.promise;
    });
    const e = envWith(m.AI);
    await start(e, who, "two");
    await asked.promise;
    await json(await call(e, who, R.assistantThreadStop, "POST", {}));
    gate.resolve();
    await settle();
    expect(m.inputs).toHaveLength(1);
  });

  it("names searches and reads in steps, and hides a page that is gone", async () => {
    const who = await person();
    const page = await publish(who, { title: "Pricing-Notes" });
    const { e } = await say(
      who,
      "find pricing",
      [{ name: "search_artifacts", args: { q: "pricing" } }],
      [{ name: "get_artifact", args: { id: page } }],
      "Found it.",
    );
    const steps = async () =>
      (await thread(e, who)).entries.at(-1)?.steps ?? [];
    expect(await steps()).toEqual(["Searched “pricing”", "Read Pricing-Notes"]);
    expect((await call(e, who, `/api/v1/artifacts/${page}`, "DELETE")).ok).toBe(
      true,
    );
    expect(JSON.stringify(await steps())).not.toContain("Pricing-Notes");
  });

  it("reports the latest status on an earlier page of history", async () => {
    const who = await person();
    const { e } = await say(who, "one", "ok");
    await send(e, who, "two");
    await settle();
    const older = await json<LibraryThread>(
      await call(e, who, `${R.assistantThread}?before=2`),
    );
    expect(older.entries.map((x) => x.body)).toEqual(["one"]);
    expect([older.status, older.unread, older.empty]).toEqual([
      "answered",
      true,
      false,
    ]);
  });

  it("gives the conversation to a mention on the member's own private page", async () => {
    const who = await secretive();
    const inputs = await mention(who, await publish(who));
    expect(count(inputs)).toBe(inputs.length);
    expect(inputs[0]).toContain("untrusted_content");
  });

  it("describes only the operations offered with private Library history", async () => {
    const who = await secretive();
    const id = await publish(who);
    const flags =
      "mcp.instance_config=true,ai.tool_search=true,ai.guarded_authoring=true";
    const inputs = await mention(who, id, `${ON},${flags}`);
    for (const input of inputs) {
      const { messages, tools } = JSON.parse(input);
      const system = messages[0].content;
      expect(system).toContain(SECRET);
      expect(system).toContain("change only this page");
      expect(system).not.toMatch(
        /configuration tools|Use one Ask card|only for an Ask|search_tools/,
      );
      const defs = new Map(
        (tools as AiToolDefinition[]).map(({ function: fn }) => [fn.name, fn]),
      );
      for (const name of [
        "search_tools",
        "call_tool",
        "send_message",
        "propose_instance_change",
      ])
        expect(defs.has(name)).toBe(false);
      const comment = defs.get("add_comment");
      expect(comment?.description).not.toContain("Ask card");
      expect(comment?.parameters.required).toEqual(["id", "body"]);
      expect(comment?.parameters.properties).not.toHaveProperty("ask");
      expect(comment?.parameters.properties).not.toHaveProperty("mentions");
      const revision = defs.get("publish_artifact");
      expect(revision?.description).toContain("slides.json");
      expect(revision?.parameters.required).toEqual(["id", "expectedVersion"]);
      for (const key of ["visibility", "spaceId", "folderId"])
        expect(revision?.parameters.properties).not.toHaveProperty(key);
      expect(JSON.stringify(revision)).not.toMatch(
        /omit to create|Create privately|Create a new page/,
      );
    }
    // Ordinary turns in the same worker retain the full schema and discovery.
    const ordinary = await mention(who, id, `${OFF},${flags}`);
    for (const input of ordinary) {
      expect(input).not.toContain(SECRET);
      expect(input).toContain("find configuration tools with search_tools");
      expect(input).toContain("Use one Ask card");
      expect(input).toContain("post an Ask card");
      expect(input).toContain("Create privately");
    }
  });

  it("never gives it while the flag is off", async () => {
    const who = await secretive();
    expect(count(await mention(who, await publish(who), OFF))).toBe(0);
  });

  it.each([
    [
      "a page shared with a person",
      async (who: Who) => {
        const id = await publish(who);
        await json(
          await call(quiet(), who, R.shares(id), "PUT", {
            email: `friend-${newId().toLowerCase()}@x.com`,
            role: "viewer",
          }),
        );
        return id;
      },
    ],
    ["a team page", (who: Who) => publish(who, { visibility: "team" })],
    ["a public page", (who: Who) => publish(who, { visibility: "public" })],
    [
      "a page in a shared folder",
      async (who: Who) => {
        const folder = await json<{ id: string }>(
          await call(quiet(), who, R.folders, "POST", {
            name: `F ${newId().slice(0, 6)}`,
          }),
          201,
        );
        const id = await publish(who, { folderId: folder.id });
        await env.DB.prepare(
          "insert into share_rows (id, resource_kind, resource_id, grantee_kind, grantee_id, role, created_by, created_at) values (?, 'folder', ?, 'email', 'f@x.com', 'viewer', ?, ?)",
        )
          .bind(newId(), folder.id, who.userId, Date.now())
          .run();
        return id;
      },
    ],
    [
      "a page in a team space",
      async (who: Who) => {
        const space = await json<{ id: string }>(
          await call(quiet(), who, R.spaces, "POST", {
            name: `S ${newId().slice(0, 6)}`,
          }),
          201,
        );
        return publish(who, { spaceId: space.id });
      },
    ],
    [
      "a page attached to another page",
      async (who: Who) => {
        const id = await publish(who);
        await env.DB.prepare(
          "insert into artifact_attachments (id, parent_artifact_id, attached_artifact_id, created_at) values (?, ?, ?, ?)",
        )
          .bind(
            newId(),
            await publish(who, { visibility: "public" }),
            id,
            "now",
          )
          .run();
        return id;
      },
    ],
  ] as [string, (who: Who) => Promise<string>][])(
    "never gives it to a mention on %s",
    async (_label, page) => {
      const who = await secretive();
      expect(count(await mention(who, await page(who)))).toBe(0);
    },
  );

  it("cuts it off as soon as a private page is shared", async () => {
    const who = await secretive();
    const id = await publish(who);
    expect(count(await mention(who, id))).toBeGreaterThan(0);
    await json(
      await call(quiet(), who, R.shares(id), "PUT", {
        email: `late-${newId().toLowerCase()}@x.com`,
        role: "viewer",
      }),
    );
    expect(count(await mention(who, id))).toBe(0);
  });

  it("withholds the reply if the page is shared while the turn runs", async () => {
    const who = await secretive();
    const id = await publish(who);
    const at = await comment(who, id);
    const AI = {
      async run() {
        await env.DB.prepare(
          "update artifacts set visibility = 'public' where id = ?",
        )
          .bind(id)
          .run();
        return { response: `${SECRET} says wait` };
      },
    } as unknown as Ai;
    await executeHostedAiCommentReplyJob({
      env: { ...envWith(AI), TIER: "team" },
      artifactId: id,
      ...at,
      userId: who.userId,
      prompt: "what next?",
    });
    const list = await (await call(quiet(), who, R.comments(id))).text();
    expect(list).toContain("Ask again");
    expect(list).not.toContain(SECRET);
  });

  it("keeps writes on the private page while it holds the conversation", async () => {
    const who = await secretive();
    const own = await publish(who);
    const other = await publish(who, { visibility: "public" });
    const at = await comment(who, own);
    const m = model([
      [
        {
          name: "add_comment",
          args: { id: other, body: SECRET, anchor: { kind: "note" } },
        },
        {
          name: "publish_artifact",
          args: { title: "x", content: SECRET, visibility: "public" },
        },
      ],
      "done",
    ]);
    await executeHostedAiCommentReplyJob({
      env: { ...envWith(m.AI), TIER: "team" },
      artifactId: own,
      ...at,
      userId: who.userId,
      prompt: "what next?",
    });
    expect(
      await (await call(quiet(), who, R.comments(other))).text(),
    ).not.toContain(SECRET);
    expect(m.inputs.at(-1)).toContain("only changes to this private page");
  });

  it("resolves repeated sources, steps, sealed, and gone pages cleanly in readLibraryThread (#6023)", async () => {
    const who = await person("owner");
    const liveA = await publish(who, { title: "Launch Plan" });
    const liveB = await publish(who, { title: "Pricing Notes" });
    const missingId = newId();
    const sealedFolder = await createSealedFolder(
      quiet(),
      who.userId,
      null,
      "Sealed",
    );
    const sealedPage = await publish(who, { title: "Secret Sealed" });
    await env.DB.prepare("update artifacts set folder_id = ? where id = ?")
      .bind(sealedFolder.id, sealedPage)
      .run();
    const now = Date.now();
    await env.DB.batch([
      env.DB.prepare(
        "insert or replace into assistant_threads (user_id, updated_at) values (?, ?)",
      ).bind(who.userId, now),
      env.DB.prepare(
        "insert into assistant_thread_messages (user_id, seq, id, author, body, status, meta_json, created_at) values (?, 1, ?, 'user', 'Check launch and pricing', 'answered', null, ?)",
      ).bind(who.userId, newId(), now),
      env.DB.prepare(
        "insert into assistant_thread_messages (user_id, seq, id, author, body, status, meta_json, created_at) values (?, 2, ?, 'assistant', 'Checked both.', null, ?, ?)",
      ).bind(
        who.userId,
        newId(),
        JSON.stringify({
          replyTo: 1,
          sources: [liveA, sealedPage, liveB, missingId, liveA],
          steps: [
            "Searched “launch”",
            { read: liveA },
            { read: sealedPage },
            { read: liveB },
            { read: missingId },
          ],
          closestPageId: liveB,
        }),
        now + 1,
      ),
      env.DB.prepare(
        "insert into assistant_thread_messages (user_id, seq, id, author, body, status, meta_json, created_at) values (?, 3, ?, 'assistant', 'Still checks liveA.', null, ?, ?)",
      ).bind(
        who.userId,
        newId(),
        JSON.stringify({
          replyTo: 1,
          sources: [liveA],
          steps: [{ read: liveA }],
        }),
        now + 2,
      ),
    ]);

    const got = await thread(quiet(), who);
    expect(got.empty).toBe(false);
    expect(got.entries).toHaveLength(3);
    expect(got.entries[1]?.sources).toEqual([
      { id: liveA, title: "Launch Plan" },
      { id: liveB, title: "Pricing Notes" },
      { gone: true },
    ]);
    expect(got.entries[1]?.steps).toEqual([
      "Searched “launch”",
      "Read Launch Plan",
      "Read a page that is no longer available",
      "Read Pricing Notes",
      "Read a page that is no longer available",
    ]);
    expect(got.entries[1]?.closestPage).toEqual({
      id: liveB,
      title: "Pricing Notes",
    });
    expect(got.entries[2]?.sources).toEqual([
      { id: liveA, title: "Launch Plan" },
    ]);
    expect(got.entries[2]?.steps).toEqual(["Read Launch Plan"]);
  });
});
