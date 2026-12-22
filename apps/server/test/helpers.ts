import {
  createExecutionContext,
  runDurableObjectAlarm,
  runInDurableObject,
  waitOnExecutionContext,
} from "cloudflare:test";
import { env } from "cloudflare:workers";
import { normalizeEmail } from "@oa/auth-core";
import { newId, type Role } from "@oa/shared";
import { type Caller, callerOf } from "../src/auth/authz.js";
import { sessionCookieName, signSession } from "../src/auth/session.js";
import { getDb } from "../src/db/client.js";
import { users } from "../src/db/schema.js";
import type { Env } from "../src/env.js";
import {
  mintRequestCaller,
  type RequestCaller,
} from "../src/page-reads/caller.js";
import { authorizePage } from "../src/page-reads/index.js";
import { type ArtifactRuntime, runtimeStub } from "../src/runtime/do.js";
import { getUser } from "../src/services/users.js";

/** Inserts the user and mints a session cookie for them. */
export async function login(
  email: string,
  role: Role = "member",
): Promise<{ cookie: string; userId: string }> {
  const userId = newId();
  const e = normalizeEmail(email);
  if (!e) throw new Error(`invalid test email: ${email}`);
  await getDb(env)
    .insert(users)
    .values({
      id: userId,
      email: e,
      name: e.split("@")[0] ?? e,
      role,
      createdAt: Date.now(),
    });
  // The real epoch, like a real sign-in: a hand-signed e:0 cookie would hide
  // epoch bugs (the #369 Access regression).
  const row = await env.DB.prepare(
    "select session_epoch e from users where id = ?",
  )
    .bind(userId)
    .first<{ e: number }>();
  return {
    cookie: `${sessionCookieName(env)}=${await signSession(
      env,
      userId,
      Date.now(),
      {
        provider: "access",
        epoch: row?.e ?? 0,
      },
    )}`,
    userId,
  };
}

type Fetcher = {
  fetch: (r: Request, e: typeof env, c: never) => Response | Promise<Response>;
};

const pendingWaitUntil = new Set<Promise<unknown>>();

/**
 * Creates a real ExecutionContext whose `waitUntil` promises are tracked so
 * test files can drain background work registered *after* `fetch` returns
 * (e.g. MCP Streamable HTTP tool handlers that call `ctx.waitUntil` while
 * streaming SSE responses).
 */
export function createTrackedExecutionContext(
  props?: Record<string, unknown>,
  writableProps = false,
): ExecutionContext {
  const ctx = createExecutionContext();
  if (props)
    Object.defineProperty(ctx, "props", {
      value: props,
      writable: writableProps,
    });
  const orig = ctx.waitUntil.bind(ctx);
  ctx.waitUntil = (promise: Promise<unknown>) => {
    const done = () => {
      pendingWaitUntil.delete(tracked);
    };
    const tracked = Promise.resolve(promise).then(done, done);
    pendingWaitUntil.add(tracked);
    orig(promise);
  };
  return ctx;
}

/**
 * Awaits all tracked `ctx.waitUntil` promises until none remain pending,
 * looping in case a background task enqueues another `waitUntil`.
 * Fails fast if the round cap or deadline is exceeded, clearing the module-level
 * set so a stuck promise cannot leak across tests.
 */
export async function drainPendingWaitUntil(
  deadlineMs = 15_000,
): Promise<void> {
  if (pendingWaitUntil.size === 0) return;

  const MAX_ROUNDS = 32;
  await new Promise<void>((resolve, reject) => {
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      const pending = pendingWaitUntil.size;
      pendingWaitUntil.clear();
      reject(
        new Error(
          `drainPendingWaitUntil timed out after ${deadlineMs}ms with ${pending} pending promise(s)`,
        ),
      );
    }, deadlineMs);

    void (async () => {
      try {
        let rounds = 0;
        while (pendingWaitUntil.size > 0) {
          if (++rounds > MAX_ROUNDS) {
            throw new Error(
              `drainPendingWaitUntil exceeded ${MAX_ROUNDS} rounds with ${pendingWaitUntil.size} pending promise(s)`,
            );
          }
          await Promise.all([...pendingWaitUntil]);
        }
        resolve();
      } catch (err) {
        reject(err);
      } finally {
        clearTimeout(timer);
        if (!timedOut) pendingWaitUntil.clear();
      }
    })();
  });
}

/**
 * Calls `app` with a real ExecutionContext and awaits its waitUntil work
 * (e.g. search indexing after publish) before returning, so tests never race
 * background tasks.
 */
export async function fetchAndWait(
  app: Fetcher,
  req: Request,
  e: unknown = env,
  /** The invocation's ctx.props (the platform's broker capabilities). */
  props?: Record<string, unknown>,
): Promise<Response> {
  const ctx = createTrackedExecutionContext(props);
  const r = await app.fetch(req, e as typeof env, ctx as never);
  await waitOnExecutionContext(ctx);
  return r;
}

/** Calls the app with a session cookie (and the CSRF header) or anonymously. */
export function api(
  app: Fetcher,
  path: string,
  auth: string | null,
  init: {
    method?: string;
    body?: unknown;
    headers?: Record<string, string>;
  } = {},
  /** The Worker env for the call (default: the pool's). */
  e: unknown = env,
): Promise<Response> {
  const headers: Record<string, string> = {
    "x-oa-request": "1",
    ...init.headers,
  };
  if (auth?.startsWith("oa_pat_")) headers.authorization = `Bearer ${auth}`;
  else if (auth) headers.cookie = auth;
  if (init.body !== undefined) headers["content-type"] = "application/json";
  return fetchAndWait(
    app,
    new Request(`http://app.localhost${path}`, {
      method: init.method ?? "GET",
      headers,
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
    }),
    e,
  );
}

/** What a stub AI credit meter returns when a test does not look at charges. */
export const NO_CHARGE = {
  chargedMicroUsd: 0,
  shortfallMicroUsd: 0,
  duplicate: false,
};

export const errOf = async (r: Response) =>
  (
    (await r.json()) as {
      error: { code: string; message: string; details?: unknown };
    }
  ).error;

/** Fire the first index attempt at its debounce deadline. Retry tests
 * advance the clock themselves to exercise the backoff. */
export async function runIndex(
  id: string,
  e: { ARTIFACT_RUNTIME: unknown } = env,
) {
  const stub = runtimeStub(
    e as never,
    id,
  ) as unknown as DurableObjectStub<ArtifactRuntime>;
  let original: ArtifactRuntime["now"] | undefined;
  await runInDurableObject(stub, (i) => {
    const job = i.pendingIndex();
    if (job?.attempts === 0 && i.now() < job.due) {
      original = i.now;
      i.now = () => job.due;
    }
  });
  try {
    return await runDurableObjectAlarm(stub);
  } finally {
    const restore = original;
    if (restore)
      await runInDurableObject(stub, (i) => {
        i.now = restore;
      });
  }
}

/** env with PLAN "paid": the 1 MB data-doc limit and the Paid /mcp body cap. */
export const PAID_ENV = { ...(env as object), PLAN: "paid" } as typeof env;

/**
 * Puts the artifact's runtime DO on the Paid plan (the DO reads PLAN from its
 * own env, which tests can't pass per call).
 */
export const doAsPaid = (stub: unknown) =>
  runInDurableObject(stub as DurableObjectStub, (i) => {
    (i as unknown as { env: object }).env = PAID_ENV;
  });
export function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

/**
 * `c` as the request's auth step would mint it (the session middleware or the
 * MCP session): tests stand in for that step (docs/design/page-reads.md).
 */
export const requestCallerFor = (c: Caller): RequestCaller =>
  mintRequestCaller(c);

/**
 * A comments proof minted for the page's owner, for tests whose viewer is a
 * display persona with no access of its own (a guest mask, another member's
 * faces): the viewer only shapes what is masked, the proof is who may read.
 */
export async function ownerProof<A extends "comments.read" | "comments.write">(
  id: string,
  action: A,
) {
  const E = env as unknown as Env;
  const row = await E.DB.prepare(
    "select owner_id as o from artifacts where id = ?",
  )
    .bind(id)
    .first<{ o: string }>();
  const owner = row ? await getUser(E, row.o) : null;
  if (!owner) throw new Error(`no owner for ${id}`);
  return authorizePage(E, mintRequestCaller(callerOf(owner)), id, action);
}

/**
 * The comments proof a route would mint for `viewer`'s request: its own
 * caller, else the user as loaded, else signed out. The service functions take
 * only a proof (no page-id form), so a test that calls them directly mints it
 * here, as the route does.
 */
export async function viewerProof<A extends "comments.read" | "comments.write">(
  e: Env,
  viewer: { userId: string | null; caller?: Caller },
  id: string,
  action: A,
) {
  const c: Caller =
    viewer.caller ??
    (viewer.userId === null
      ? { kind: "anonymous" }
      : callerOf(await getUser(e, viewer.userId)));
  return authorizePage(e, mintRequestCaller(c), id, action);
}
