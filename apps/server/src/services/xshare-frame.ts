import { z } from "zod";
import type { Env } from "../env.js";
import { readCappedRequest } from "../http/body.js";
import { ownRow } from "./xshare-in.js";
import { absent, askOrigin } from "./xshare-transport.js";

const max = 25 * 1024 * 1024;
const manifest = z
  .object({
    version: z.number().int().positive(),
    entry: z.string().max(512),
    files: z
      .array(
        z
          .object({
            path: z.string().max(512),
            type: z.string().max(256),
            size: z.number().int().nonnegative().max(max),
          })
          .strict(),
      )
      .max(2000),
  })
  .strict();

export async function loadFrame(
  env: Env,
  uid: string,
  id: string,
  ctx?: Pick<ExecutionContext, "waitUntil">,
) {
  const { row, member, policy } = await ownRow(env, uid, id, ctx);
  if (row.state !== "accepted") throw absent();
  const response = await askOrigin(env, row, {
    op: "read",
    version: null,
    path: null,
  });
  const bytes = await readCappedRequest(response, 1024 * 1024);
  const data = manifest.safeParse(JSON.parse(new TextDecoder().decode(bytes)));
  if (!data.success) throw absent();
  const { files, entry } = data.data;
  if (
    !files.some((f) => f.path === entry) ||
    new Set(files.map((f) => f.path)).size !== files.length ||
    files.reduce((sum, v) => sum + v.size, 0) > max
  )
    throw absent();
  return {
    ...data.data,
    issuer: row.issuer,
    epoch: member.epoch,
    rev: row.rev,
    network: policy.network,
  };
}

export async function loadFrameFile(
  env: Env,
  uid: string,
  id: string,
  rev: number,
  version: number,
  path: string,
  expectedNetwork: boolean,
  expectedEpoch: number,
  ctx?: Pick<ExecutionContext, "waitUntil">,
) {
  const { row, member, policy } = await ownRow(env, uid, id, ctx);
  if (
    row.state !== "accepted" ||
    row.rev !== rev ||
    member.epoch !== expectedEpoch ||
    policy.network !== expectedNetwork
  )
    throw absent();
  return readCappedRequest(
    await askOrigin(env, row, { op: "file", version, path }),
    max,
  );
}
