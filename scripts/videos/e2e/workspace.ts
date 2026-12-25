import { createHash, randomBytes } from "node:crypto";
import { join } from "node:path";
import { MEMORY_MCP_PATH, R } from "@oa/shared";
import { expect, type Page } from "@playwright/test";
import {
  approveMachine,
  freshSignInUrl,
} from "../../../apps/dashboard/e2e/real/bus-confirm.ts";
import {
  APP,
  CONTENT_HOST,
  uniq,
  withLocalD1,
} from "../../../apps/dashboard/e2e/real/fixtures.ts";
import { findFrame } from "../../../apps/dashboard/e2e/real/frame-wait.ts";
import {
  type Agent,
  mcpWithToken,
} from "../../../apps/dashboard/e2e/real/mcp-client.ts";
import type { FilmId } from "../storyboards.ts";
import type { Camera } from "./camera.ts";

export type Scene = { page: Page; film: Camera; agent: Agent };
const people: Record<FilmId | "editor", string> = {
  launch: "Sam Rivera",
  setup: "Sam Rivera",
  comments: "Sam Rivera",
  formats: "Sam Rivera",
  memory: "Sam Rivera",
  sharing: "Sam Rivera",
  editor: "Erin Stone",
};

export async function setup(page: Page, name: keyof typeof people) {
  const context = page.context();
  await context.route("**/*", (route) => {
    const { origin, pathname } = new URL(route.request().url());
    if (origin === APP || origin === `http://${CONTENT_HOST}`)
      return route.continue();
    if (origin === "https://desktop.test" || origin === "https://guide.test") {
      const root =
        origin === "https://desktop.test"
          ? "desktop/dist/renderer"
          : "landing/dist";
      return route.fulfill({
        path: join(
          "../../apps",
          root,
          pathname,
          pathname.endsWith("/") ? "index.html" : "",
        ),
      });
    }
    return route.abort();
  });
  await context.routeWebSocket(
    (url) => url.origin !== APP.replace("http:", "ws:"),
    (ws) => ws.close(),
  );
  await page.clock.install();
  // A reused server needs a new person for each take.
  const extra = process.env.OA_VIDEO_STORE ? `-${uniq()}` : "";
  const email = `${people[name].split(" ")[0].toLowerCase()}${extra}@example.test`;
  const auth = await page.request.get(freshSignInUrl(email, "/"), {
    maxRedirects: 0,
  });
  expect(auth.status()).toBe(302);
  await expect(
    await page.request.patch(APP + R.me, {
      headers: { "X-OA-Request": "1" },
      data: { displayName: people[name] },
    }),
  ).toBeOK();
  return email;
}

export async function call(
  agent: Agent,
  tool: string,
  args: Record<string, unknown>,
) {
  const result = await agent.call(tool, args);
  expect(result.ok, result.text).toBe(true);
  if (!result.data) throw new Error(`Missing response from ${tool}`);
  return result.data;
}

// A local BusHub session, with the same link handshake as the dashboard's
// publisher-agent-name test. No real AI app, daemon or profile is opened.
export async function connectedAgent(
  page: Page,
  token: string,
  name: string,
  machine: string,
) {
  const auth = await approveMachine(page);
  withLocalD1((db) =>
    db
      .prepare("UPDATE bus_machines SET label = ? WHERE label = 'E2E laptop'")
      .run(machine),
  );
  const ws = new (
    WebSocket as unknown as new (
      url: string,
      init: { headers: Record<string, string> },
    ) => WebSocket
  )(`${APP.replace("http:", "ws:")}/bus/connect`, {
    headers: { authorization: `Bearer ${auth}` },
  });
  type Frame = {
    type: string;
    msg_id?: string;
    bus_name?: string;
    meta?: { artifact_id?: string; kind: string };
  };
  const frames: Frame[] = [];
  const waiters: (() => void)[] = [];
  const send = (type: string, data: object) =>
    ws.send(JSON.stringify({ v: 1, id: type, type, ...data }));
  ws.onmessage = (event) => {
    if (!String(event.data).startsWith("{")) return;
    const frame: Frame = JSON.parse(String(event.data));
    if (frame.type === "deliver") send("ack", { msg_id: frame.msg_id });
    frames.push(frame);
    for (const wake of waiters.splice(0)) wake();
  };
  const next = (type: string, artifactId?: string, kind?: string) =>
    findFrame(
      frames,
      waiters,
      (frame) =>
        frame.type === type &&
        (!artifactId || frame.meta?.artifact_id === artifactId) &&
        (!kind || frame.meta?.kind === kind),
      kind ?? type,
      30_000,
    );
  try {
    await new Promise<void>((resolve, reject) => {
      ws.onopen = () => resolve();
      ws.onerror = () => reject(new Error("Local agent connection failed"));
    });
    send("hello", {
      machine_label: machine,
      client_version: "0.0.0",
      caps: ["link", "follow", "roles", "rename", "notice_ack", "notice_meta"],
    });
    await next("hello_ok");
    send("agent_up", {
      agent_ref: "agent",
      kind: "opencode",
      proposed_name: name,
      name_chosen: true,
      namespace: "opening-day",
      global: false,
    });
    expect((await next("agent_ok")).bus_name).toBe(name);
    const proof = randomBytes(32).toString("base64url");
    send("link_bind", {
      agent_ref: "agent",
      hash: createHash("sha256").update(proof).digest("hex"),
    });
    await next("link_bound");
    send("status", {
      from_ref: "agent",
      state: "working",
      label:
        name === "Planner" ? "Counting orders" : "Checking the flour order",
    });
    const headers = { "X-OA-Agent-Proof-Token": proof };
    const agent = await mcpWithToken(token, name, undefined, headers);
    return {
      agent,
      openMemory: () =>
        mcpWithToken(token, name, APP + MEMORY_MCP_PATH, headers),
      delivered: (id: string, kind?: string) => next("deliver", id, kind),
      close: async () => {
        ws.close();
        await agent.close();
      },
    };
  } catch (error) {
    ws.close();
    throw error;
  }
}
