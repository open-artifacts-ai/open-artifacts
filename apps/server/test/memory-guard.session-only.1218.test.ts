// #1218: the memory guard exempts preference routes that only a person in a
// browser can use. This pins that basis: a PAT is refused on every one of them,
// so the exemption breaks if a route becomes token-reachable. Each route gets
// a valid request: a real page both people can open, and the owner's cookie
// session must succeed (2xx) where a PAT is refused, so a refusal can only come
// from the session check, not from a bad id or body.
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
import { publish } from "../src/services/artifacts.js";
import { putShare } from "../src/services/shares.js";
import { getUser } from "../src/services/users.js";
import { api, login } from "./helpers.js";

const app = createApp();
const E = env as unknown as Env;
const tag = newId().slice(0, 6).toLowerCase();

type Member = NonNullable<Awaited<ReturnType<typeof getUser>>>;
const mk = async (prefix: string) => {
  const email = `${prefix}-${tag}@x.com`;
  const l = await login(email, "member");
  return { ...l, email, member: (await getUser(E, l.userId)) as Member };
};

type Req = {
  path: (page: string, mate: string) => string;
  body?: (page: string, mate: string) => unknown;
};
const REQUESTS: Record<string, Req> = {
  "POST /api/v1/me/inbox/mutes": {
    path: () => R.meInboxMutes,
    body: (page) => ({ kind: "page", id: page }),
  },
  "DELETE /api/v1/me/inbox/mutes": {
    path: () => R.meInboxMutes,
    body: (page) => ({ kind: "page", id: page }),
  },
  "DELETE /api/v1/me/inbox/mutes/:kind/:id": {
    path: (page) => R.meInboxMute("page", page),
  },
  "POST /api/v1/me/agent-listens": {
    path: () => R.agentListens,
    body: (page, mate) => ({
      memberId: mate,
      scope: "page",
      artifactId: page,
      until: 30,
      via: "settings",
    }),
  },
};

describe("session-only preference routes are exempt from the memory guard (#1218)", () => {
  it("each is exempt in the table and has a request here", () => {
    for (const [key] of SESSION_ONLY_ROUTES) {
      expect(MEMORY_GUARD_ROUTES[key], key).toHaveProperty("exempt");
      expect(REQUESTS[key], key).toBeDefined();
    }
  });

  it("a cookie session succeeds and a PAT is refused, on a real page, for every one", async () => {
    const owner = await mk("so-owner");
    const mate = await mk("so-mate");
    const page = (
      await publish(
        E,
        owner.member,
        { title: "p", format: "html", content: "<p>x</p>" } as never,
        null,
        undefined,
        "create",
      )
    ).id;
    await putShare(E, owner.member, page, {
      email: mate.email,
      role: "editor",
    });
    const pat = (await createPat(E, owner.userId, "session-only")).token;
    const send = (key: string, auth: string) => {
      const [method = "GET"] = key.split(" ");
      const r = REQUESTS[key] as Req;
      const b = r.body?.(page, mate.userId);
      return api(app, r.path(page, mate.userId), auth, {
        method,
        ...(b === undefined ? {} : { body: b }),
      });
    };
    const mute = () =>
      api(app, R.meInboxMutes, owner.cookie, {
        method: "POST",
        body: { kind: "page", id: page },
      });
    for (const [key] of SESSION_ONLY_ROUTES) {
      // A PAT first, while the state is the same as for the cookie below.
      expect([403, 404], `${key} with a PAT`).toContain(
        (await send(key, pat)).status,
      );
      // A DELETE needs a mute to remove.
      if (key.startsWith("DELETE")) expect((await mute()).status).toBe(200);
      const ok = await send(key, owner.cookie);
      expect(ok.status, `${key} with a cookie`).toBeGreaterThanOrEqual(200);
      expect(ok.status, `${key} with a cookie`).toBeLessThan(300);
    }
  });
});
