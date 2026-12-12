import { closeSync, openSync, writeSync } from "node:fs";
import { resolve } from "node:path";
import { BUS_ROUTES } from "@oa/bus-protocol";
import {
  StreamKeyPollResultSchema,
  StreamKeyRequestCreatedSchema,
  StreamNameSchema,
} from "@oa/shared/streams";
import { type Ctx, say, sayErr } from "../context.ts";
import { originOf, readMachine } from "../machine.ts";

// #3998 Slice 3b: `oa-bus keys create --scope stream --name <stream>`.
// This machine's token can only open a pending request. The instance mints
// the key when a person approves it in a browser; this command waits for that
// (polling with the request's own secret), then gets the key exactly once.

export type KeysCreateCmd = {
  scope: string;
  name: string;
  label?: string;
  keyFile?: string;
};

/** The longest a single wait between polls grows to when the instance says slow down. */
export const POLL_MAX_MS = 30_000;
/** Consecutive network failures tolerated before giving up. */
const MAX_NET_FAILURES = 5;

const abort = (ctx: Ctx, ...lines: string[]) => {
  sayErr(ctx, ...lines);
  return 1;
};

/** Writes the key to a new file only the owner can read; never overwrites. */
function writeKeyFile(path: string, key: string): void {
  const fd = openSync(path, "wx", 0o600);
  try {
    writeSync(fd, `${key}\n`);
  } finally {
    closeSync(fd);
  }
}

export async function keysCreate(
  cmd: KeysCreateCmd,
  ctx: Ctx,
): Promise<number> {
  if (cmd.scope !== "stream")
    return abort(ctx, `Only --scope stream is supported here.`);
  if (!StreamNameSchema.safeParse(cmd.name).success)
    return abort(
      ctx,
      "That stream name won't work: use lowercase letters, digits, dots, dashes and underscores (1-64 characters, starting with a letter or digit).",
    );
  const m = readMachine(ctx.home);
  if (m.state !== "ok")
    return abort(
      ctx,
      "This machine is not signed in to a hub.",
      `Run ${ctx.busCmd} login, then try again.`,
    );
  const keyPath = cmd.keyFile ? resolve(ctx.cwd, cmd.keyFile) : undefined;
  const origin = originOf(m.hub);
  const headers = {
    authorization: `Bearer ${m.token}`,
    "content-type": "application/json",
  };
  let res: Response;
  try {
    res = await ctx.fetch(new URL(BUS_ROUTES.streamKeyRequests, origin), {
      method: "POST",
      headers,
      body: JSON.stringify({
        stream: cmd.name,
        ...(cmd.label ? { label: cmd.label } : {}),
      }),
    });
  } catch {
    return abort(
      ctx,
      "Couldn't reach the hub. Check your connection and try again.",
    );
  }
  if (res.status === 401)
    return abort(
      ctx,
      "The hub did not accept this machine's token.",
      `Run ${ctx.busCmd} login, then try again.`,
    );
  if (res.status === 404)
    return abort(ctx, "This instance does not have live streams turned on.");
  if (res.status === 429)
    return abort(
      ctx,
      "Too many stream key requests. Approve or let the pending ones expire, then try again in a minute.",
    );
  if (!res.ok)
    return abort(ctx, `The hub refused the request (${res.status}).`);
  const created = StreamKeyRequestCreatedSchema.safeParse(
    await res.json().catch(() => null),
  );
  if (!created.success)
    return abort(ctx, "The hub sent an answer this version can't read.");
  const req = created.data;
  // Only this instance's own approval page is ever printed.
  let url: string;
  try {
    const u = new URL(req.approveUrl);
    if (u.origin !== new URL(origin).origin) throw new Error("origin");
    url = u.href;
  } catch {
    return abort(ctx, "The hub sent an approval link that is not its own.");
  }
  sayErr(
    ctx,
    `Open this link in your browser to approve a write-only key for stream ${cmd.name}:`,
    `  ${url}`,
    `Check that the page shows the code ${req.userCode}.`,
    "Waiting for approval (Ctrl-C to cancel)...",
  );
  void ctx.openBrowser?.(url);

  const deadline = Date.parse(req.expiresAt);
  let wait = req.intervalSec * 1000;
  let failures = 0;
  for (;;) {
    await ctx.sleep(wait);
    if (Number.isFinite(deadline) && ctx.now() > deadline + 5_000)
      return abort(ctx, "The request expired. Run the command again.");
    let r: Response;
    try {
      r = await ctx.fetch(new URL(BUS_ROUTES.streamKeyPoll, origin), {
        method: "POST",
        headers,
        body: JSON.stringify({ pollSecret: req.pollSecret }),
      });
    } catch {
      if (++failures >= MAX_NET_FAILURES)
        return abort(
          ctx,
          "Lost the connection to the hub. Run the command again.",
        );
      wait = Math.min(wait * 2, POLL_MAX_MS);
      continue;
    }
    if (r.status === 429) {
      wait = Math.min(wait * 2, POLL_MAX_MS);
      continue;
    }
    if (r.status >= 500) {
      if (++failures >= MAX_NET_FAILURES)
        return abort(ctx, "The hub is having trouble. Run the command again.");
      wait = Math.min(wait * 2, POLL_MAX_MS);
      continue;
    }
    if (!r.ok) return abort(ctx, `The hub refused the poll (${r.status}).`);
    failures = 0;
    wait = req.intervalSec * 1000;
    const out = StreamKeyPollResultSchema.safeParse(
      await r.json().catch(() => null),
    );
    if (!out.success)
      return abort(ctx, "The hub sent an answer this version can't read.");
    const p = out.data;
    if (p.status === "pending") continue;
    if (p.status === "denied")
      return abort(ctx, "The request was denied. No key was issued.");
    if (p.status === "expired")
      return abort(ctx, "The request expired. Run the command again.");
    if (p.status === "failed") return abort(ctx, p.reason);
    if (p.status === "claimed")
      return abort(
        ctx,
        "This key was already handed out and is not shown again. Run the command again for a new one.",
      );
    if (keyPath) {
      try {
        writeKeyFile(keyPath, p.key);
      } catch {
        // The key exists only here: never lose it to a file error.
        sayErr(
          ctx,
          `Couldn't write ${cmd.keyFile} (it may already exist). The key is shown once, here:`,
        );
        say(ctx, p.key);
        return 1;
      }
      sayErr(
        ctx,
        `Key saved to ${cmd.keyFile} (owner-only). Start streaming with:`,
        `  ${ctx.busCmd} stream ${p.stream} --key-file ${cmd.keyFile} --run "<command>"`,
      );
      return 0;
    }
    sayErr(
      ctx,
      "Approved. The key is shown once, on the next line, and not stored anywhere else.",
      `Use it as OA_STREAM_KEY, then: ${ctx.busCmd} stream ${p.stream} --run "<command>"`,
    );
    say(ctx, p.key);
    return 0;
  }
}
