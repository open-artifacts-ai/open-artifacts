import { HttpResponse } from "msw";
import { describe, expect, it } from "vitest";
import { createFolderMock } from "../src/mocks/folders.js";
import { createHandlers } from "../src/mocks/handlers.js";
import {
  InheritedSharesSchema,
  PageSchema,
  SearchHitSchema,
  SNIPPET_MARK,
} from "../src/schemas.js";

function makeTestMock() {
  const me = "u-owner";
  const mock = createFolderMock({
    meId: () => me,
    err: (code, message, details) =>
      HttpResponse.json(
        { error: { code, message, ...(details ? { details } : {}) } },
        {
          status:
            code === "not_found" ? 404 : code === "bad_request" ? 400 : 403,
        },
      ),
    body: async (req, schema) => {
      const parsed = schema.safeParse(await req.json());
      return parsed.success
        ? { data: parsed.data }
        : {
            error: HttpResponse.json(
              { error: { code: "bad_request", message: "bad" } },
              { status: 400 },
            ),
          };
    },
    isAnon: () => false,
    cap: () => null,
    spacesOn: true,
    space: (id) => ({ id, kind: id === me ? "personal" : "shared" }),
    roleIn: () => "manager",
    artifacts: [],
    hidden: () => false,
  });

  async function call(
    method: string,
    path: string,
    body?: unknown,
  ): Promise<Response> {
    const req = new Request(`http://mock.test${path}`, {
      method,
      headers: body ? { "content-type": "application/json" } : {},
      body: body ? JSON.stringify(body) : undefined,
    });
    for (const h of mock.handlers) {
      const res = await h.run({ request: req, requestId: "req-1" });
      if (res?.response) return res.response;
    }
    throw new Error(`No handler for ${method} ${path}`);
  }

  return { call };
}

describe("MSW folder mock inherited shares cursor pagination", () => {
  it("paginates across 200-row boundary with (email, id) cursor including duplicate emails", async () => {
    const { call } = makeTestMock();

    const gp = (await (
      await call("POST", "/api/v1/folders", { name: "GP" })
    ).json()) as { id: string };
    const par = (await (
      await call("POST", "/api/v1/folders", { name: "Par", parentId: gp.id })
    ).json()) as { id: string };
    const ch = (await (
      await call("POST", "/api/v1/folders", { name: "Ch", parentId: par.id })
    ).json()) as { id: string };

    // Share gp with 200 emails (m000..m199) and par with m199 (duplicate email!) + m200..m203 = 205 total.
    const share = async (folderId: string, email: string, role: string) => {
      const p = (await (
        await call("PUT", `/api/v1/folders/${folderId}/shares`, { email, role })
      ).json()) as { confirmToken: string };
      const c = await call("PUT", `/api/v1/folders/${folderId}/shares`, {
        email,
        role,
        confirmToken: p.confirmToken,
      });
      expect(c.status).toBe(200);
    };

    for (let i = 0; i < 200; i++) {
      await share(gp.id, `m${String(i).padStart(3, "0")}@dup.test`, "viewer");
    }
    await share(par.id, "m199@dup.test", "editor");
    for (let i = 200; i < 204; i++) {
      await share(par.id, `m${String(i).padStart(3, "0")}@dup.test`, "viewer");
    }

    const r1 = await call("GET", `/api/v1/folders/${ch.id}/shares?inherited=1`);
    expect(r1.status).toBe(200);
    const p1 = InheritedSharesSchema.parse(await r1.json());
    expect(p1.inherited).toHaveLength(200);
    expect(p1.nextCursor).toBeTruthy();

    const r2 = await call(
      "GET",
      `/api/v1/folders/${ch.id}/shares?inherited=1&cursor=${encodeURIComponent(p1.nextCursor as string)}`,
    );
    expect(r2.status).toBe(200);
    const p2 = InheritedSharesSchema.parse(await r2.json());
    expect(p2.inherited).toHaveLength(5);
    expect(p2.nextCursor).toBeNull();

    const keys = new Set(
      [...p1.inherited, ...p2.inherited].map((x) => `${x.email}|${x.from?.id}`),
    );
    expect(keys.size).toBe(205);

    // Invalid cursor returns 400.
    const bad = await call(
      "GET",
      `/api/v1/folders/${ch.id}/shares?inherited=1&cursor=not-valid`,
    );
    expect(bad.status).toBe(400);
  });
});

describe("MSW folder-scoped subtree search (#4198)", () => {
  it("matches padded q on GET /api/v1/artifacts?folderId=...&q=... and returns snippet + folder", async () => {
    const handlers = createHandlers({
      flags: { "folders.enabled": true },
    });
    const req = new Request(
      "http://mock.test/api/v1/artifacts?folderId=FldQ4Launch00001&q=%20Meeting%20",
      {
        method: "GET",
        headers: { cookie: "oa_session=mock" },
      },
    );
    let response: Response | undefined;
    for (const h of handlers) {
      const res = await h.run({ request: req, requestId: "req-pad" });
      if (res?.response) {
        response = res.response;
        break;
      }
    }
    expect(response?.status).toBe(200);
    const body = PageSchema(SearchHitSchema).parse(await response?.json());
    const hit = body.items.find((a) => a.title === "Meeting notes");
    expect(hit).toBeTruthy();
    expect(hit?.snippet).toContain(
      `${SNIPPET_MARK.open}Meeting${SNIPPET_MARK.close}`,
    );
    expect(hit?.folder?.id).toBe("FldDesignSpecs02");
  });
});
