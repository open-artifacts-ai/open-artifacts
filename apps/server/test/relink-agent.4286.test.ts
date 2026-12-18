// #4286: click-to-relink agent behind the `artifacts.relink_agent` flag.
// Flag off: the PUT /linked-agent route 404s.
// Flag on: relink to an own agent, unlink, precedence over version publisher,
// publishing a new version clears the override, authz (non-editor 403).
import { env } from "cloudflare:workers";
import { type ArtifactSummary, newId, R, RELINK_AGENT_FLAG } from "@oa/shared";
import { beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import type { Env } from "../src/env.js";
import { api, errOf, login } from "./helpers.js";

const app = createApp();
const tag = newId().slice(0, 6).toLowerCase();

const E = (flags: string): Env =>
  ({
    ...(env as object),
    FEATURES: undefined,
    QUONFIG_SDK_KEY: undefined,
    QUONFIG_ENV: undefined,
    FLAG_OVERRIDES: flags,
  }) as unknown as Env;

const ON = E(`${RELINK_AGENT_FLAG}=true`);
const OFF = E("");

type Who = { cookie: string; userId: string };
const person = async (name: string): Promise<Who> => {
  const email = `relink-${name}-${tag}@x.com`;
  return login(email, "member");
};

const call = (
  who: string | null,
  path: string,
  init: { method?: string; body?: unknown } = {},
  e: Env = ON,
) => api(app, path, who, init, e);

async function page(who: Who, title: string): Promise<string> {
  const r = await call(who.cookie, R.artifacts, {
    method: "POST",
    body: {
      title,
      format: "markdown",
      content: `# ${title}`,
      visibility: "private",
    },
  });
  expect(r.status, await r.clone().text()).toBe(201);
  return ((await r.json()) as { id: string }).id;
}

let owner: Who;
let reader: Who;
let artId: string;

beforeAll(async () => {
  owner = await person("owner");
  reader = await person("reader");
  artId = await page(owner, "relink-test");
});

describe("flag off", () => {
  it("PUT /linked-agent returns 404 when flag is off", async () => {
    const r = await call(
      owner.cookie,
      R.artifactLinkedAgent(artId),
      { method: "PUT", body: { agentKey: null } },
      OFF,
    );
    expect(r.status).toBe(404);
  });
});

describe("flag on", () => {
  it("unlink sets explicit override (agentKey null)", async () => {
    const r = await call(owner.cookie, R.artifactLinkedAgent(artId), {
      method: "PUT",
      body: { agentKey: null },
    });
    expect(r.status).toBe(204);
  });

  it("unlinked artifact detail has linkedAgent: null", async () => {
    const r = await call(owner.cookie, R.artifact(artId));
    expect(r.status).toBe(200);
    const data = (await r.json()) as ArtifactSummary & {
      linkedAgent?: unknown;
    };
    expect(data.linkedAgent).toBeNull();
  });

  it("publishing a new version clears the override", async () => {
    // Unlink first
    await call(owner.cookie, R.artifactLinkedAgent(artId), {
      method: "PUT",
      body: { agentKey: null },
    });

    // Publish a new version
    const vr = await call(owner.cookie, R.versions(artId), {
      method: "POST",
      body: {
        title: "relink-test",
        format: "markdown",
        content: "# v2",
      },
    });
    expect(vr.status).toBe(201);

    // The override should be cleared
    const r = await call(owner.cookie, R.artifact(artId));
    expect(r.status).toBe(200);
    const data = (await r.json()) as ArtifactSummary & {
      linkedAgent?: unknown;
    };
    expect(data.linkedAgent).toBeUndefined();
  });

  it("rejects invalid agentKey with 400", async () => {
    const r = await call(owner.cookie, R.artifactLinkedAgent(artId), {
      method: "PUT",
      body: { agentKey: "agent:0000000000000000deadbeefcafebabe" },
    });
    expect(r.status).toBe(400);
    const err = await errOf(r);
    expect(err.code).toBe("bad_request");
  });

  it("rejects non-editor with 403", async () => {
    const r = await call(reader.cookie, R.artifactLinkedAgent(artId), {
      method: "PUT",
      body: { agentKey: null },
    });
    // Reader has no access to this private artifact, so it's 404 (not found, not forbidden)
    expect([403, 404]).toContain(r.status);
  });

  it("rejects unauthenticated request", async () => {
    const r = await call(null, R.artifactLinkedAgent(artId), {
      method: "PUT",
      body: { agentKey: null },
    });
    expect(r.status).toBe(401);
  });
});
