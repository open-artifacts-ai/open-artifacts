import { SystemAskAnswerBodySchema } from "@oa/shared";
import { jsonBody } from "../http/body.js";
import { sameOrigin } from "../http/middleware.js";
import { answerSystemAsk, getSystemAsk } from "../services/system-asks.js";
import type { AppType } from "./index.js";

/** Only server-owned domain operations can create cards. The route policy
 * enforces asks.system before auth; the service also checks the session and
 * the particular operation, including on legacy browser routes. */
export function mountSystemAsks(app: AppType) {
  app.get("/api/v1/me/system-asks/:id", async (c) => {
    c.header("cache-control", "no-store");
    return c.json(await getSystemAsk(c, c.req.param("id")));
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
