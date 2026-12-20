import { R } from "@oa/shared";
import type { Context } from "hono";
import {
  createWatch,
  watchEnabled,
  watchSettings,
} from "../ai/watch-access.js";
import { endWatch, NewWatch } from "../ai/watch-store.js";
import { cappedJson } from "../http/body.js";
import { ApiError } from "../http/errors.js";
import { type AppEnv, requestCaller } from "../http/middleware.js";
import type { AppType } from "./index.js";

async function owner(c: Context<AppEnv>) {
  const caller = requestCaller(c);
  if (caller.kind !== "user" || !(await watchEnabled(c.env, caller)))
    throw new ApiError("not_found", "Not found");
  c.header("Cache-Control", "private, no-store");
  return caller;
}
export function mountWatches(app: AppType) {
  app.get(R.aiWatches, async (c) =>
    c.json(await watchSettings(c.env, await owner(c))),
  );
  app.post(R.aiWatches, async (c) => {
    const who = await owner(c);
    const input = await cappedJson(c, NewWatch, 4096);
    return c.json(await createWatch(c.env, who, input), 201);
  });
  app.post("/api/v1/ai/watches/:id/stop", async (c) => {
    const who = await owner(c);
    const result = await endWatch(
      c.env.DB,
      who.user.id,
      c.req.param("id"),
      "stopped",
    );
    if (!result) throw new ApiError("not_found", "Watch unavailable.");
    return c.json({ id: result.id, state: result.state });
  });
}
