import { env } from "cloudflare:workers";
import { newId, R } from "@oa/shared";
import { describe, expect, it } from "vitest";
import manifest from "../bindings.manifest.json";
import { createApp } from "../src/app.js";
import { callerOf } from "../src/auth/authz.js";
import type { Env } from "../src/env.js";
import { indexVersionOrThrow, search } from "../src/services/search.js";
import {
  embedUserWords,
  recallBound,
  recallMode,
} from "../src/services/user-word-recall.js";
import { listUserDecisions } from "../src/services/user-words.js";
import { getUser } from "../src/services/users.js";
import { api, fetchAndWait, login } from "./helpers.js";

const app = createApp();
const APP = "http://app.localhost";

/** Build a minimal env with ALL optional_* and test_only bindings omitted. */
function buildMinimalEnv(): Env {
  const base: Record<string, unknown> = {
    ...(env as unknown as Record<string, unknown>),
  };
  for (const [name, entry] of Object.entries(manifest.bindings)) {
    if (
      entry.category === "optional_zero_cost" ||
      entry.category === "optional_provisioned" ||
      entry.category === "test_only"
    ) {
      delete base[name];
    }
  }
  // OAUTH_KV is optional_provisioned (omitted above), so select OAUTH_STORE=d1
  // to exercise the KV-free minimal server configuration.
  base.OAUTH_STORE = "d1";
  return base as unknown as Env;
}

describe("minimal-env boot without optional_* bindings", () => {
  const minimalEnv = buildMinimalEnv();

  it("omits every optional_* and test_only binding from the test env", () => {
    const rec = minimalEnv as unknown as Record<string, unknown>;
    for (const [name, entry] of Object.entries(manifest.bindings)) {
      if (
        entry.category === "optional_zero_cost" ||
        entry.category === "optional_provisioned" ||
        entry.category === "test_only"
      ) {
        expect(rec[name], `${name} should be omitted`).toBeUndefined();
      }
    }
    expect(minimalEnv.OAUTH_KV).toBeUndefined();
    expect(minimalEnv.AI).toBeUndefined();
    expect(minimalEnv.RECALL_INDEX).toBeUndefined();
    expect(minimalEnv.BROWSER).toBeUndefined();
    expect(minimalEnv.BUS_HUB).toBeUndefined();
    expect(minimalEnv.EMAIL).toBeUndefined();
    expect(minimalEnv.CF_ACCOUNT_ID).toBeUndefined();
    expect(minimalEnv.ACCESS_CLIENT_ID).toBeUndefined();
    expect(minimalEnv.ACCESS_TEAM_DOMAIN).toBeUndefined();
  });

  it("serves GET /healthz cleanly with keyword recall fallback", async () => {
    const res = await fetchAndWait(
      app,
      new Request(`${APP}/healthz`),
      minimalEnv,
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      ok: boolean;
      recall?: string;
    };
    expect(body.ok).toBe(true);
    expect(body.recall).toBe("keyword");
  });

  it("handles artifact publish, list, read, and search cleanly without optional_* bindings", async () => {
    const tag = newId().slice(0, 6).toLowerCase();
    const { cookie } = await login(`min-env-${tag}@example.com`, "member");

    const createRes = await api(
      app,
      R.artifacts,
      cookie,
      {
        method: "POST",
        body: {
          title: `Minimal Env Doc ${tag}`,
          format: "markdown",
          content: `Hello minimal env ${tag}`,
        },
      },
      minimalEnv,
    );
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as { id: string; title: string };
    expect(created.id).toBeTruthy();

    // Note on vitest-pool-workers DO env scoping: app.fetch(req, minimalEnv)
    // strips optional_* bindings for HTTP handlers, while a pool Durable Object's
    // internal `this.env` retains wrangler.test.jsonc bindings. Invoke the
    // non-DO indexing entry point directly with `minimalEnv` so indexing itself
    // is verified against the stripped env.
    await indexVersionOrThrow(minimalEnv, created.id, 1);

    const listRes = await api(app, R.artifacts, cookie, {}, minimalEnv);
    expect(listRes.status).toBe(200);
    const listed = (await listRes.json()) as {
      items: Array<{ id: string }>;
    };
    expect(listed.items.some((a) => a.id === created.id)).toBe(true);

    const readRes = await api(
      app,
      R.artifact(created.id),
      cookie,
      {},
      minimalEnv,
    );
    expect(readRes.status).toBe(200);
    const readBody = (await readRes.json()) as { id: string; title: string };
    expect(readBody.id).toBe(created.id);

    const searchRes = await api(
      app,
      `${R.artifacts}?q=${encodeURIComponent(tag)}`,
      cookie,
      {},
      minimalEnv,
    );
    expect(searchRes.status).toBe(200);
    const searched = (await searchRes.json()) as {
      items: Array<{ id: string }>;
    };
    expect(searched.items.some((a) => a.id === created.id)).toBe(true);
  });

  it("handles direct recall, embedding, and search helpers cleanly when AI and RECALL_INDEX are omitted", async () => {
    const tag = newId().slice(0, 6).toLowerCase();
    const { cookie, userId } = await login(
      `min-recall-${tag}@example.com`,
      "member",
    );
    const user = await getUser(minimalEnv, userId);
    expect(user).not.toBeNull();
    if (!user) return;

    expect(recallBound(minimalEnv)).toBe(false);
    expect(await recallMode(minimalEnv)).toBe("keyword");
    await expect(embedUserWords(minimalEnv)).resolves.toBeUndefined();

    const result = await listUserDecisions(minimalEnv, callerOf(user), null, {
      q: "deploy",
      limit: 10,
    });
    expect(Array.isArray(result.entries)).toBe(true);
    expect(result.recall).toBe("keyword");

    const createRes = await api(
      app,
      R.artifacts,
      cookie,
      {
        method: "POST",
        body: {
          title: `Direct Search ${tag}`,
          format: "markdown",
          content: `Direct minimal env recall ${tag}`,
        },
      },
      minimalEnv,
    );
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as { id: string };
    await indexVersionOrThrow(minimalEnv, created.id, 1);

    const hits = await search(minimalEnv, callerOf(user), tag);
    expect(hits.items.some((item) => item.id === created.id)).toBe(true);
  });
});
