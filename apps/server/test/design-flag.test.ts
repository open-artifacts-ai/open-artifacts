import { env } from "cloudflare:workers";
import {
  DESIGN_CREATE_PATH,
  DesignCommitSchema,
  DesignSnapshotSchema,
  designPath,
  R,
} from "@oa/shared";
import { expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { createPat } from "../src/auth/pat.js";
import type { Env } from "../src/env.js";
import { api, login, runIndex } from "./helpers.js";
import { connect, textOf, tool } from "./mcp-helpers.js";

const app = createApp();
const req = () => crypto.randomUUID();
const on = { ...env, FLAG_OVERRIDES: "design.enabled=true" } as Env;
const off = {
  ...env,
  ENVIRONMENT: "production",
  QUONFIG_SDK_KEY: undefined,
  FLAG_OVERRIDES: undefined,
  FEATURES: undefined,
} as Env;

it.each(["sample", "blank"] as const)(
  "flag-off restore cannot bypass rollout through a %s source",
  async (template) => {
    const owner = await login(`design-restore-flag-${req()}@x.com`);
    const credential = await createPat(env, owner.userId, "Restore rollout");
    const created = await api(
      app,
      DESIGN_CREATE_PATH,
      credential.token,
      {
        method: "POST",
        body: { requestId: req(), title: "Restore rollout", template },
      },
      on,
    );
    expect(created.status).toBe(201);
    const { id } = DesignCommitSchema.parse(await created.json());
    const snapshot = DesignSnapshotSchema.parse(
      await (await api(app, designPath(id), credential.token, {}, on)).json(),
    );
    expect(Boolean(snapshot.native)).toBe(template === "blank");
    const before = await env.DB.prepare(
      "select current_version from artifacts where id=?",
    )
      .bind(id)
      .first("current_version");
    const refused = await api(
      app,
      R.restoreVersion(id, 1),
      credential.token,
      { method: "POST" },
      off,
    );
    expect(refused.status).toBe(404);
    expect(await refused.json()).toMatchObject({
      error: { message: "Design is not enabled on this instance." },
    });
    expect(
      await env.DB.prepare("select current_version from artifacts where id=?")
        .bind(id)
        .first("current_version"),
    ).toBe(before);
    expect(
      await env.DB.prepare(
        "select count(*) n from versions where artifact_id=?",
      )
        .bind(id)
        .first("n"),
    ).toBe(1);
    const restored = await api(
      app,
      R.restoreVersion(id, 1),
      credential.token,
      { method: "POST" },
      on,
    );
    expect(restored.status).toBe(201);
    expect((await restored.json()) as { version: number }).toMatchObject({
      version: 2,
    });
    expect(
      await env.DB.prepare(
        "select count(*) n from versions where artifact_id=?",
      )
        .bind(id)
        .first("n"),
    ).toBe(2);
  },
);

it("defaults closed for all four REST routes, before malformed payload parsing", async () => {
  const owner = await login(`design-off-${req()}@x.com`);
  const credential = await createPat(env, owner.userId, "Production flag-off");
  const created = await api(
    app,
    DESIGN_CREATE_PATH,
    credential.token,
    {
      method: "POST",
      body: { requestId: req(), title: "Existing Design" },
    },
    on,
  );
  expect(created.status).toBe(201);
  const { id } = DesignCommitSchema.parse(await created.json());
  const before = await env.DB.prepare("select count(*) n from artifacts").first(
    "n",
  );
  for (const [method, path] of [
    ["POST", DESIGN_CREATE_PATH],
    ["GET", designPath(id)],
    ["POST", designPath(id)],
    ["POST", `${designPath(id)}/undo`],
  ]) {
    const response = await api(
      app,
      path,
      credential.token,
      {
        method,
        ...(method !== "GET" && { body: { malformed: true } }),
      },
      off,
    );
    expect(response.status).toBe(404);
    expect(await response.json()).toMatchObject({
      error: { message: "Design is not enabled on this instance." },
    });
  }
  expect(
    await env.DB.prepare("select count(*) n from artifacts").first("n"),
  ).toBe(before);
});

it("flag-on REST creates, inspects, applies and undoes through the normal contract", async () => {
  const owner = await login(`design-on-${req()}@x.com`);
  const created = await api(
    app,
    DESIGN_CREATE_PATH,
    owner.cookie,
    {
      method: "POST",
      body: { requestId: req(), title: "Flagged Design" },
    },
    on,
  );
  expect(created.status).toBe(201);
  const { id } = DesignCommitSchema.parse(await created.json());
  const inspected = await api(app, designPath(id), owner.cookie, {}, on);
  expect(inspected.status).toBe(200);
  const snapshot = DesignSnapshotSchema.parse(await inspected.json());
  const applied = await api(
    app,
    designPath(id),
    owner.cookie,
    {
      method: "POST",
      body: {
        requestId: req(),
        baseVersion: 1,
        changes: [
          {
            field: "welcome.heading.title",
            revision: snapshot.fields["welcome.heading.title"].revision,
            value: "Changed",
          },
        ],
      },
    },
    on,
  );
  expect(applied.status).toBe(200);
  const undone = await api(
    app,
    `${designPath(id)}/undo`,
    owner.cookie,
    {
      method: "POST",
      body: { requestId: req(), version: 2 },
    },
    on,
  );
  expect(undone.status).toBe(200);
  expect(DesignCommitSchema.parse(await undone.json()).version).toBe(3);
});

it("all four MCP tools give the clean disabled error with the rollout off", async () => {
  const owner = await login(`design-mcp-off-${req()}@x.com`);
  const token = await createPat(env, owner.userId, "Flag-off agent");
  const created = await api(
    app,
    DESIGN_CREATE_PATH,
    token.token,
    {
      method: "POST",
      body: { requestId: req(), title: "Existing MCP target" },
    },
    on,
  );
  expect(created.status).toBe(201);
  const { id } = DesignCommitSchema.parse(await created.json());
  const client = await connect(token.token, { env: off });
  try {
    for (const [name, input] of [
      ["design_create", { title: "Disabled", requestId: req() }],
      ["design_inspect", { id }],
      [
        "design_apply",
        {
          id,
          requestId: req(),
          baseVersion: 1,
          changes: [
            {
              field: "welcome.heading.title",
              revision: req(),
              value: "Disabled",
            },
          ],
        },
      ],
      ["design_undo", { id, requestId: req(), version: 1 }],
    ] as const) {
      const result = await tool(client, name, input);
      expect(result.isError).toBe(true);
      expect(textOf(result)).toContain("Design is not enabled");
    }
  } finally {
    await client.close();
  }
});

it("flag-on MCP retains all four normal Design operations", async () => {
  const owner = await login(`design-mcp-on-${req()}@x.com`);
  const token = await createPat(env, owner.userId, "Flag-on agent");
  const client = await connect(token.token, { env: on });
  try {
    const created = await tool(client, "design_create", {
      title: "Enabled",
      requestId: req(),
    });
    expect(created.isError).not.toBe(true);
    const { id } = DesignCommitSchema.parse(created.structuredContent);
    const inspected = await tool(client, "design_inspect", { id });
    expect(inspected.isError).not.toBe(true);
    const snapshot = DesignSnapshotSchema.parse(inspected.structuredContent);
    const applied = await tool(client, "design_apply", {
      id,
      requestId: req(),
      baseVersion: 1,
      changes: [
        {
          field: "welcome.heading.title",
          revision: snapshot.fields["welcome.heading.title"].revision,
          value: "Agent change",
        },
      ],
    });
    expect(applied.isError).not.toBe(true);
    expect(DesignCommitSchema.parse(applied.structuredContent).version).toBe(2);
    const undone = await tool(client, "design_undo", {
      id,
      requestId: req(),
      version: 2,
    });
    expect(undone.isError).not.toBe(true);
    expect(DesignCommitSchema.parse(undone.structuredContent).version).toBe(3);
  } finally {
    await client.close();
  }
});

it("fails closed on format=design in REST and MCP list/search when design.enabled is false", async () => {
  const owner = await login(`design-filter-flag-${req()}@x.com`);
  const token = await createPat(env, owner.userId, "Filter flag agent");
  const keyword = `DesignFilterToken${req().slice(0, 8)}`;
  const created = await api(
    app,
    DESIGN_CREATE_PATH,
    token.token,
    {
      method: "POST",
      body: { requestId: req(), title: keyword },
    },
    on,
  );
  expect(created.status).toBe(201);
  const { id } = DesignCommitSchema.parse(await created.json());
  await runIndex(id);

  // REST list & search with format=design fail closed (404) when flag is off.
  for (const path of [
    `${R.artifacts}?format=design`,
    `${R.search}?q=${encodeURIComponent(keyword)}&format=design`,
  ]) {
    const res = await api(app, path, token.token, {}, off);
    expect(res.status, path).toBe(404);
    expect(await res.json()).toMatchObject({
      error: { message: "Design is not enabled on this instance." },
    });
  }

  // REST list & search with format=design return the artifact when flag is on.
  const listOn = await api(
    app,
    `${R.artifacts}?format=design`,
    token.token,
    {},
    on,
  );
  expect(listOn.status).toBe(200);
  expect(
    ((await listOn.json()) as { items: { id: string }[] }).items.map(
      (i) => i.id,
    ),
  ).toContain(id);
  const searchOn = await api(
    app,
    `${R.search}?q=${encodeURIComponent(keyword)}&format=design`,
    token.token,
    {},
    on,
  );
  expect(searchOn.status).toBe(200);
  expect(
    ((await searchOn.json()) as { items: { id: string }[] }).items.map(
      (i) => i.id,
    ),
  ).toContain(id);

  // MCP list_artifacts & search_artifacts fail closed when flag is off.
  const clientOff = await connect(token.token, { env: off });
  try {
    const mcpListOff = await tool(clientOff, "list_artifacts", {
      format: "design",
    });
    expect(mcpListOff.isError).toBe(true);
    expect(textOf(mcpListOff)).toContain("Design is not enabled");
    const mcpSearchOff = await tool(clientOff, "search_artifacts", {
      q: keyword,
      format: "design",
    });
    expect(mcpSearchOff.isError).toBe(true);
    expect(textOf(mcpSearchOff)).toContain("Design is not enabled");
  } finally {
    await clientOff.close();
  }

  // MCP list_artifacts & search_artifacts succeed when flag is on.
  const clientOn = await connect(token.token, { env: on });
  try {
    const mcpListOn = await tool(clientOn, "list_artifacts", {
      format: "design",
    });
    expect(mcpListOn.isError).not.toBe(true);
    expect(
      (mcpListOn.structuredContent as { items: { id: string }[] }).items.map(
        (i) => i.id,
      ),
    ).toContain(id);
    const mcpSearchOn = await tool(clientOn, "search_artifacts", {
      q: keyword,
      format: "design",
    });
    expect(mcpSearchOn.isError).not.toBe(true);
    expect(
      (mcpSearchOn.structuredContent as { items: { id: string }[] }).items.map(
        (i) => i.id,
      ),
    ).toContain(id);
  } finally {
    await clientOn.close();
  }
});
