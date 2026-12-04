// #1218: the memory guard exempts preference routes that only a person in a
// browser can use. This pins that basis: a PAT is refused on every one of them,
// so the exemption breaks if a route becomes token-reachable.
import { env } from "cloudflare:workers";
import { newId, R } from "@oa/shared";
import { describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { createPat } from "../src/auth/pat.js";
import type { Env } from "../src/env.js";
import {
  MEMORY_GUARD_ROUTES,
  SESSION_ONLY_ROUTES,
} from "../src/mcp/memory-guard.js";
import { api, login } from "./helpers.js";

const app = createApp();
const E = env as unknown as Env;
const tag = newId().slice(0, 6).toLowerCase();

const REQUESTS: Record<string, { path: string; body?: unknown }> = {
  "POST /api/v1/me/inbox/mutes": {
    path: R.meInboxMutes,
    body: { kind: "page", id: "memory" },
  },
  "DELETE /api/v1/me/inbox/mutes": {
    path: R.meInboxMutes,
    body: { kind: "page", id: "memory" },
  },
  "DELETE /api/v1/me/inbox/mutes/:kind/:id": {
    path: R.meInboxMute("page", "memory"),
  },
  "POST /api/v1/me/agent-listens": {
    path: R.agentListens,
    body: {
      memberId: "x",
      scope: "page",
      artifactId: "memory",
      until: 1,
      via: "settings",
    },
  },
};

describe("session-only preference routes are exempt from the memory guard (#1218)", () => {
  it("each is exempt in the table and has a request here", () => {
    for (const [key] of SESSION_ONLY_ROUTES) {
      expect(MEMORY_GUARD_ROUTES[key], key).toHaveProperty("exempt");
      expect(REQUESTS[key], key).toBeDefined();
    }
  });

  it("a PAT is refused on every one", async () => {
    const u = await login(`so-${tag}@x.com`, "member");
    const pat = (await createPat(E, u.userId, "session-only")).token;
    for (const [key] of SESSION_ONLY_ROUTES) {
      const [method = "GET"] = key.split(" ");
      const r = REQUESTS[key];
      const res = await api(app, r?.path ?? "", pat, {
        method,
        ...(r?.body === undefined ? {} : { body: r.body }),
      });
      expect([403, 404], key).toContain(res.status);
    }
  });
});
