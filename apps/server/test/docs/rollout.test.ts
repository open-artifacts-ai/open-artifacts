import { env } from "cloudflare:workers";
import { DEFAULT_RUNTIME_FLAGS, type Member, newId, R } from "@oa/shared";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../../src/app.js";
import { createPat } from "../../src/auth/pat.js";
import type { Env } from "../../src/env.js";
import { DOC_SWITCH } from "../../src/services/doc-switch.js";
import {
  docsCreationEnabled,
  docsState,
} from "../../src/services/docs-available.js";
import { getUser } from "../../src/services/users.js";
import { api, login } from "../helpers.js";
import { close, connect, textOf, tool } from "../mcp-helpers.js";

const app = createApp();
let owner: { cookie: string; userId: string };
let member: Member;
const originalSwitch = DOC_SWITCH.creation;
const originalOverride = env.FLAG_OVERRIDES;
beforeAll(async () => {
  owner = await login(`rollout-${newId()}@x.com`);
  member = (await getUser(env, owner.userId))!;
});
afterEach(() => {
  DOC_SWITCH.creation = originalSwitch;
  env.FLAG_OVERRIDES = originalOverride;
});

describe("Docs creation rollout versus stored-doc capability", () => {
  it("an owned reserved ID is still new creation: off preserves it, on creates", async () => {
    DOC_SWITCH.creation = true;
    env.FLAG_OVERRIDES = "docs.enabled=false";
    const reservation = await api(app, R.uploads, owner.cookie, {
      method: "POST",
      body: { path: "later.txt", size: 1 },
    });
    expect(reservation.status).toBe(201);
    const { artifactId: id, uploadId } = (await reservation.json()) as {
      artifactId: string;
      uploadId: string;
    };
    const rows = async () => ({
      artifact: await env.DB.prepare("select * from artifacts where id = ?")
        .bind(id)
        .first(),
      versions: (
        await env.DB.prepare("select * from versions where artifact_id = ?")
          .bind(id)
          .all()
      ).results,
      reservation: await env.DB.prepare(
        "select * from reserved_artifacts where id = ?",
      )
        .bind(id)
        .first(),
      upload: await env.DB.prepare("select * from uploads where id = ?")
        .bind(uploadId)
        .first(),
      files: (await env.FILES.list({ prefix: `files/${id}/` })).objects.map(
        (o) => o.key,
      ),
    });
    const before = await rows();
    expect(before.artifact).toBeNull();
    expect(before.versions).toEqual([]);
    expect(before.reservation).toMatchObject({ user_id: owner.userId });
    const body = {
      id,
      title: "Reserved doc",
      format: "doc",
      content: "Ordinary reserved creation.",
    };
    const off = await api(app, R.artifacts, owner.cookie, {
      method: "POST",
      body,
    });
    expect(off.status).toBe(400);
    expect(((await off.json()) as { error: { code: string } }).error.code).toBe(
      "docs_unavailable",
    );
    expect(await rows()).toEqual(before);
    env.FLAG_OVERRIDES = "docs.enabled";
    const on = await api(app, R.artifacts, owner.cookie, {
      method: "POST",
      body,
    });
    expect(on.status).toBe(201);
    expect(await on.json()).toMatchObject({ id, version: 1 });
    const after = await rows();
    expect(after.artifact).toMatchObject({ doc: 1, owner_id: owner.userId });
    expect(after.versions).toHaveLength(1);
    expect(after.reservation).toBeNull();
  });

  it.each(["files", "tools", "import"] as const)(
    "%s creation guidance and cache identity track rollout",
    async (part) => {
      DOC_SWITCH.creation = true;
      const e = {
        ...env,
        SKILL_MD: "1",
        QUONFIG_SDK_KEY: undefined,
        FLAG_OVERRIDES: "docs.enabled=false",
      };
      const off = await api(app, `/skill/${part}.md`, null, {}, e);
      expect(off.status).toBe(200);
      const offText = await off.text();
      expect(offText).toContain("New Docs creation is off.");
      if (part === "tools") expect(offText).toContain("### edit_doc");
      const on = await api(
        app,
        `/skill/${part}.md`,
        null,
        { headers: { "if-none-match": off.headers.get("etag") ?? "" } },
        { ...e, FLAG_OVERRIDES: "docs.enabled" },
      );
      expect(on.status).toBe(200);
      expect(on.headers.get("etag")).not.toBe(off.headers.get("etag"));
      expect(await on.text()).not.toContain("New Docs creation is off.");
    },
  );

  it.each(["setup", "agents", "live-data"] as const)(
    "%s remains rollout-neutral with consistent ETags",
    async (part) => {
      DOC_SWITCH.creation = true;
      const e = {
        ...env,
        SKILL_MD: "1",
        QUONFIG_SDK_KEY: undefined,
        FLAG_OVERRIDES: "docs.enabled=false",
      };
      const url = `/skill/${part}.md`;
      const off = await api(app, url, null, {}, e);
      expect(off.status).toBe(200);
      const offText = await off.text();
      expect(offText).not.toContain("New Docs creation is off.");
      const onEnv = { ...e, FLAG_OVERRIDES: "docs.enabled" };
      const on = await api(app, url, null, {}, onEnv);
      expect(on.status).toBe(200);
      expect(await on.text()).toBe(offText);
      expect(on.headers.get("etag")).toBe(off.headers.get("etag"));
      const unchanged = await api(
        app,
        url,
        null,
        { headers: { "if-none-match": off.headers.get("etag") ?? "" } },
        onEnv,
      );
      expect(unchanged.status).toBe(304);
      const backOff = await api(
        app,
        url,
        null,
        { headers: { "if-none-match": on.headers.get("etag") ?? "" } },
        e,
      );
      expect(backOff.status).toBe(304);
    },
  );

  it("keeps hosted and Workers Paid GA (#4843) while gating Workers Free behind docs.enabled", async () => {
    for (const HOSTED of [undefined, "1"] as const)
      for (const PLAN of [undefined, "free", "paid"] as const)
        for (const creation of [false, true])
          for (const preview of [undefined, "1"])
            for (const on of [false, true]) {
              DOC_SWITCH.creation = creation;
              const e = {
                ...env,
                HOSTED,
                PLAN,
                DOCS_PREVIEW: preview,
                QUONFIG_SDK_KEY: undefined,
                FLAG_OVERRIDES: on ? "docs.enabled" : undefined,
              } as Env;
              const want =
                (creation || preview === "1") &&
                (HOSTED === "1" || PLAN === "paid" || on);
              expect(await docsCreationEnabled(e, member)).toBe(want);
              expect(
                docsState(e, { ...DEFAULT_RUNTIME_FLAGS, "docs.enabled": on }),
              ).toBe(want ? "on" : undefined);
            }
  });

  it.each([
    ["hosted", { HOSTED: "1", PLAN: "free" }],
    ["workers-paid", { HOSTED: undefined, PLAN: "paid" }],
  ] as const)(
    "%s keeps GA Docs creation, copy, /me, MCP, and skill open when docs.enabled is off (#4843)",
    async (_label, deploy) => {
      DOC_SWITCH.creation = true;
      const gaEnv = {
        ...env,
        ...deploy,
        SKILL_MD: "1",
        QUONFIG_SDK_KEY: undefined,
        FLAG_OVERRIDES: "docs.enabled=false",
      } as Env;
      const made = await api(
        app,
        R.artifacts,
        owner.cookie,
        {
          method: "POST",
          body: {
            title: "GA doc",
            format: "doc",
            content: "Created on GA without docs.enabled.",
          },
        },
        gaEnv,
      );
      expect(made.status).toBe(201);
      const { id } = (await made.json()) as { id: string };
      const copy = await api(
        app,
        R.copyArtifact(id),
        owner.cookie,
        { method: "POST", body: {} },
        gaEnv,
      );
      expect(copy.status).toBe(201);
      const me = await api(app, R.me, owner.cookie, {}, gaEnv);
      expect(
        ((await me.json()) as { instance: { docs?: string } }).instance.docs,
      ).toBe("on");
      for (const part of ["files", "tools", "import"] as const) {
        const res = await api(app, `/skill/${part}.md`, null, {}, gaEnv);
        expect(res.status).toBe(200);
        expect(await res.text()).not.toContain("New Docs creation is off.");
      }
      const pat = await createPat(env, owner.userId, "GA-Docs");
      const client = await connect(pat.token, { env: gaEnv });
      try {
        const tools = (await client.listTools()).tools;
        expect(
          JSON.stringify(
            tools.find((t) => t.name === "publish_artifact")?.inputSchema,
          ),
        ).toContain('"doc"');
      } finally {
        await close(client);
      }
    },
  );

  it("off rejects creation/copy while an existing doc remains readable, editable and saveable", async () => {
    DOC_SWITCH.creation = true;
    env.FLAG_OVERRIDES = "docs.enabled";
    const made = await api(app, R.artifacts, owner.cookie, {
      method: "POST",
      body: {
        title: "Stored doc",
        format: "doc",
        content: "Ship on Friday.",
      },
    });
    expect(made.status).toBe(201);
    const { id } = (await made.json()) as { id: string };
    env.FLAG_OVERRIDES = "docs.enabled=false";
    const no = await api(app, R.artifacts, owner.cookie, {
      method: "POST",
      body: { title: "Blocked", format: "doc", content: "" },
    });
    expect(no.status).toBe(400);
    expect(((await no.json()) as { error: { code: string } }).error.code).toBe(
      "docs_unavailable",
    );
    const copy = await api(app, R.copyArtifact(id), owner.cookie, {
      method: "POST",
      body: {},
    });
    expect(copy.status).toBe(400);
    const me = await api(app, R.me, owner.cookie);
    expect(
      ((await me.json()) as { instance: object }).instance,
    ).not.toHaveProperty("docs");
    const socket = await api(app, R.doc(id), owner.cookie, {
      headers: { Upgrade: "websocket", Origin: "http://app.localhost" },
    });
    expect(socket.status).toBe(101);
    socket.webSocket!.accept();
    socket.webSocket!.close();
    const restEdit = await api(app, R.docOps(id), owner.cookie, {
      method: "POST",
      body: {
        ops: [{ op: "replace", quote: "Friday", with: "Sunday" }],
      },
    });
    expect(restEdit.status).toBe(200);
    const save = await api(app, R.docSaveVersion(id), owner.cookie, {
      method: "POST",
      body: { name: "Existing while off" },
    });
    expect(save.status).toBe(201);
    const pat = await createPat(env, owner.userId, "Rollout");
    const client = await connect(pat.token);
    try {
      const tools = (await client.listTools()).tools;
      expect(tools.some((t) => t.name === "edit_doc")).toBe(true);
      expect(
        JSON.stringify(
          tools.find((t) => t.name === "list_artifacts")?.inputSchema,
        ),
      ).toContain('"doc"');
      expect(
        JSON.stringify(
          tools.find((t) => t.name === "publish_artifact")?.inputSchema,
        ),
      ).not.toContain('"doc"');
      const edit = await tool(client, "edit_doc", {
        id,
        ops: [{ op: "replace", quote: "Sunday", with: "Monday" }],
      });
      expect(edit.isError, textOf(edit)).not.toBe(true);
      const get = await tool(client, "get_artifact", {
        id,
        includeContent: true,
      });
      expect(get.isError).not.toBe(true);
      expect((get.structuredContent as { content?: string }).content).toContain(
        "Monday",
      );
    } finally {
      await close(client);
    }
  });
});
