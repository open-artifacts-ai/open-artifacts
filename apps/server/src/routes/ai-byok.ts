import {
  ByokChallengeInputSchema,
  ByokDeleteInputSchema,
  ByokPutInputSchema,
  ByokTestInputSchema,
  R,
} from "@oa/shared";
import type { Context } from "hono";
import {
  byokPasskeyChallenge,
  byokSettings,
  removeByok,
  saveByok,
  testByok,
} from "../ai/byok.js";
import { requireUser } from "../auth/authz.js";
import { cappedJson, JSON_BODY_MAX, type Parser } from "../http/body.js";
import { ApiError } from "../http/errors.js";
import type { AppEnv } from "../http/middleware.js";
import type { AppType } from "./index.js";

// #5711: the workspace's own model key. The route policy already required the
// ai.byok flag, an owner or admin, and a browser session.

/** A body that may hold a key: a refusal names no field value, only that it is wrong. */
async function keyBody<T>(c: Context<AppEnv>, schema: Parser<T>): Promise<T> {
  try {
    return await cappedJson(c, schema, JSON_BODY_MAX);
  } catch (e) {
    if (e instanceof ApiError && e.code === "bad_request")
      throw new ApiError(
        "bad_request",
        "Check the provider, address, model and key, then try again.",
      );
    throw e;
  }
}

export function mountAiByok(app: AppType): void {
  const opened = (c: Context<AppEnv>) => {
    c.header("Cache-Control", "private, no-store");
    return requireUser(c);
  };
  app.get(R.aiByok, async (c) => {
    opened(c);
    return c.json(await byokSettings(c.env));
  });
  app.put(R.aiByok, async (c) => {
    const user = opened(c);
    return c.json(
      await saveByok(c.env, user, await keyBody(c, ByokPutInputSchema)),
    );
  });
  app.delete(R.aiByok, async (c) => {
    const user = opened(c);
    return c.json(
      await removeByok(c.env, user, await keyBody(c, ByokDeleteInputSchema)),
    );
  });
  app.post(R.aiByokChallenge, async (c) => {
    const user = opened(c);
    return c.json(
      await byokPasskeyChallenge(
        c.env,
        user,
        await keyBody(c, ByokChallengeInputSchema),
      ),
    );
  });
  app.post(R.aiByokTest, async (c) => {
    const user = opened(c);
    return c.json(
      await testByok(c.env, user, await keyBody(c, ByokTestInputSchema)),
    );
  });
}
