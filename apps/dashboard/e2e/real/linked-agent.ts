import { createHash, randomBytes } from "node:crypto";
import { APP } from "./fixtures";
import { takeFrame } from "./frame-wait";

export const LINK_PROOF_HEADER = "X-OA-Agent-Proof-Token";

type Frame = Record<string, unknown>;

export async function openLinkedAgent(
  machineToken: string,
  namespace: string,
  proposedName: string,
  options: { kind: string; actions?: boolean } = { kind: "claude-code" },
): Promise<{
  name: string;
  proof: string;
  nextAction: (artifactId: string) => Promise<Frame>;
  working: () => void;
  rename: (nextName: string) => Promise<string>;
  close: () => void;
}> {
  const ws = new (
    WebSocket as unknown as new (
      url: string,
      init: { headers: Record<string, string> },
    ) => WebSocket
  )(`${APP.replace("http", "ws")}/bus/connect`, {
    headers: { authorization: `Bearer ${machineToken}` },
  });
  const frames: Frame[] = [];
  const waiters: ((f: Frame) => void)[] = [];
  ws.addEventListener("message", (ev) => {
    const text = String(ev.data);
    if (!text.startsWith("{")) return;
    const f = JSON.parse(text) as Frame;
    const w = waiters.shift();
    if (w) w(f);
    else frames.push(f);
  });
  const next = (type: string) =>
    takeFrame(frames, waiters, (f) => f.type === type, `a ${type} frame`);
  await new Promise<void>((resolve, reject) => {
    ws.addEventListener("open", () => resolve());
    ws.addEventListener("error", () => reject(new Error("socket error")));
  });
  ws.send(
    JSON.stringify({
      v: 1,
      id: "h",
      type: "hello",
      machine_label: "E2E laptop",
      client_version: "0.0.0",
      caps: [
        "link",
        "roles",
        "rename",
        ...(options.actions ? ["follow", "mailbox", "notice_meta"] : []),
      ],
    }),
  );
  await next("hello_ok");
  ws.send(
    JSON.stringify({
      v: 1,
      id: "u1",
      type: "agent_up",
      agent_ref: "r1",
      kind: options.kind,
      proposed_name: proposedName,
      name_chosen: options.actions,
      namespace,
      global: false,
    }),
  );
  const ok = await next("agent_ok");
  const proof = `${"p".repeat(11)}${randomBytes(16).toString("hex")}`;
  const hash = createHash("sha256").update(proof).digest("hex");
  ws.send(
    JSON.stringify({
      v: 1,
      id: "b1",
      type: "link_bind",
      agent_ref: "r1",
      hash,
    }),
  );
  await next("link_bound");
  let renSeq = 0;
  return {
    name: String(ok.bus_name),
    proof,
    nextAction: (artifactId) =>
      takeFrame(
        frames,
        waiters,
        (f) => {
          const meta = f.meta as
            | { kind?: string; artifact_id?: string }
            | undefined;
          return (
            f.type === "deliver" &&
            meta?.kind === "artifact_action" &&
            meta.artifact_id === artifactId
          );
        },
        "an artifact_action notice",
      ),
    working: () =>
      ws.send(
        JSON.stringify({
          v: 1,
          type: "status",
          id: "working",
          from_ref: "r1",
          state: "working",
        }),
      ),
    rename: async (nextName: string) => {
      ws.send(
        JSON.stringify({
          v: 1,
          id: `ren-${++renSeq}`,
          type: "rename",
          agent_ref: "r1",
          proposed_name: nextName,
          name_chosen: true,
        }),
      );
      const renamed = await next("renamed");
      return String(renamed.bus_name);
    },
    close: () => ws.close(),
  };
}
