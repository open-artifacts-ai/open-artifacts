import { SystemAskAnswerBodySchema } from "@oa/shared";
import { z } from "zod";
import { jsonBody } from "../http/body.js";
import { sameOrigin } from "../http/middleware.js";
import {
  answerSystemAsk,
  challengeSystemAsk,
  getSystemAsk,
} from "../services/system-asks.js";
import type { AppType } from "./index.js";

const ChallengeBodySchema = z.strictObject({
  optionId: SystemAskAnswerBodySchema.shape.optionId,
  watch: SystemAskAnswerBodySchema.shape.watch,
});

/** Only server-owned domain operations can create cards. The route policy
 * enforces asks.system before auth; the service also checks the session and
 * the particular operation, including on legacy browser routes. */
export function mountSystemAsks(app: AppType) {
  app.get("/api/v1/me/system-asks/:id", async (c) => {
    c.header("cache-control", "no-store");
    return c.json(await getSystemAsk(c, c.req.param("id")));
  });
  app.post("/api/v1/me/system-asks/:id/challenge", sameOrigin(), async (c) => {
    c.header("cache-control", "no-store");
    const body = await jsonBody(c, ChallengeBodySchema);
    return c.json(
      await challengeSystemAsk(c, c.req.param("id"), body.optionId, body.watch),
    );
  });
  app.post("/api/v1/me/system-asks/:id/answer", sameOrigin(), async (c) => {
    c.header("cache-control", "no-store");
    return c.json(
      await answerSystemAsk(
        c,
        c.req.param("id"),
        await jsonBody(c, SystemAskAnswerBodySchema),
      ),
    );
  });
}
