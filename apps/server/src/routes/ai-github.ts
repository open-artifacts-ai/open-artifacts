import { IdSchema, R } from "@oa/shared";
import { z } from "zod";
import { changeGithubGrant, githubGrantSettings } from "../ai/github-grant.js";
import { requireUser } from "../auth/authz.js";
import { cappedJson } from "../http/body.js";
import { ApiError } from "../http/errors.js";
import { githubAppSelfHostOnly } from "../services/github-app.js";
import type { AppType } from "./index.js";

const change = z.strictObject({
  enabled: z.boolean(),
  revision: IdSchema.nullable(),
});
export function mountAssistantGithub(app: AppType) {
  app.get(R.aiGithubReads, async (c) => {
    c.header("Cache-Control", "private, no-store");
    return c.json(await githubGrantSettings(c.env, requireUser(c)));
  });
  app.patch(R.aiGithubReads, async (c) => {
    if (!githubAppSelfHostOnly(c.env))
      throw new ApiError("not_found", "Not found");
    c.header("Cache-Control", "private, no-store");
    const user = requireUser(c);
    return c.json(
      await changeGithubGrant(c.env, user, await cappedJson(c, change, 1024)),
    );
  });
}
