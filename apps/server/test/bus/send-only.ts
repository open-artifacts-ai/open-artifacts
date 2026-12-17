// #3808: real Worker, D1, BusHub and daemon. Only the edge IP limiter is a
// test double, so one test's invalid requests cannot throttle another.
import { BUS_CAPS, type ClientFrame } from "@oa/bus-protocol";
import { expect } from "vitest";
import type { Env } from "../../src/env.js";
import { limiter } from "../mcp-helpers.js";
import {
  daemon,
  e,
  hello,
  hubOf,
  type Member,
  machine,
  member,
  up,
  waitFor,
  workerFetch,
} from "./helpers.js";

export const HOST = "http://app.localhost";
export const KEY_PATH = "/api/v1/bus/send-keys/release-watch";
export const SCOPE = {
  agent: "Manager",
  namespace: "github.com/open-artifacts-ai/open-artifacts",
};
export const ALERT = { message: "Release failed. Check the release issue." };
export const enabled = (overrides: Partial<Env> = {}): Env => ({
  ...e,
  FLAG_OVERRIDES: "bus.send_only=true",
  RL_ANON: limiter().RL_ANON,
  ...overrides,
});

export async function receiver(role: "member" | "owner" = "member") {
  const who = await member(role);
  const mach = await machine("Laptop", who.userId);
  const d = await daemon(mach.token);
  d.send({
    ...hello(),
    caps: [BUS_CAPS.follow, BUS_CAPS.rename, BUS_CAPS.roles],
  } as ClientFrame);
  await waitFor(d, "hello_ok");
  d.send(up("join", "manager-ref", SCOPE.agent, SCOPE.namespace));
  expect((await waitFor(d, "agent_ok")).bus_name).toBe(SCOPE.agent);
  return { who, mach, d, hub: await hubOf(who.userId) };
}

export function manage(
  who: Member,
  method: "PUT" | "DELETE",
  opts: {
    body?: unknown;
    env?: Env;
    path?: string;
    headers?: Record<string, string>;
  } = {},
) {
  return workerFetch(
    new Request(HOST + (opts.path ?? KEY_PATH), {
      method,
      headers: {
        cookie: who.cookie,
        "x-oa-request": "1",
        "content-type": "application/json",
        ...opts.headers,
      },
      body: method === "PUT" ? JSON.stringify(opts.body ?? SCOPE) : undefined,
    }),
    opts.env ?? enabled(),
  );
}

export async function issue(who: Member, env = enabled()) {
  const res = await manage(who, "PUT", { env });
  expect(res.status).toBe(200);
  expect(res.headers.get("cache-control")).toBe("no-store");
  const value = (await res.json()) as { token: string };
  expect(value).toEqual({
    token: expect.stringMatching(/^oa_send_[A-Za-z0-9_-]{43}$/),
  });
  return value.token;
}

export function send(
  token: string,
  body: unknown = ALERT,
  env = enabled(),
  headers: Record<string, string> = {},
  path = "/bus/send",
) {
  return workerFetch(
    new Request(HOST + path, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        "cf-connecting-ip": "203.0.113.8",
        ...headers,
      },
      body: JSON.stringify(body),
    }),
    env,
  );
}
