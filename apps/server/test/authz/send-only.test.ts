// #3808: positive control on a real key, then every other bus entry,
// including public device enrollment and pages that normally read a cookie.
import { isMachineToken } from "@oa/bus-protocol";
import { isPat } from "@oa/shared";
import { describe, expect, it } from "vitest";
import { verifyPat } from "../../src/auth/pat.js";
import { ROUTE_POLICY } from "../../src/auth/route-policy-table.js";
import { verifyMachineToken } from "../../src/bus/machine-auth.js";
import { e, waitFor, workerFetch } from "../bus/helpers.js";
import {
  ALERT,
  enabled,
  HOST,
  issue,
  receiver,
  send,
} from "../bus/send-only.js";
import { errOf } from "../helpers.js";
import { installA, seedSubjectAtA } from "./foreign.ts";

const BUS = Object.keys(ROUTE_POLICY).filter((route) =>
  / (?:\/api\/v1)?\/bus(?:\/|$)/.test(route),
);
const OTHER = BUS.filter((route) => route !== "POST /bus/send");

describe("#3808 send-only authorization matrix", () => {
  it.each(["self-hosted", "hosted"])(
    "denies every other call on %s, even with an owner cookie",
    async (mode) => {
      const { who, d } = await receiver("owner");
      const env = enabled({
        ...(mode === "hosted" ? { HOSTED: "1", FEATURES: "bus" } : {}),
        FLAG_OVERRIDES:
          "bus.send_only=true,memory.enabled=true,artifacts.streams=true",
      });
      const token = await issue(who, env);
      expect(isPat(token)).toBe(false);
      expect(isMachineToken(token)).toBe(false);
      expect(await verifyPat(env, token)).toBeNull();
      expect(await verifyMachineToken(env, token)).toBeNull();
      expect((await send(token, ALERT, env)).status).toBe(202);
      expect((await waitFor(d, "deliver")).to_ref).toBe("manager-ref");
      expect(BUS).toContain("POST /bus/send");
      expect(OTHER).toEqual(
        expect.arrayContaining([
          "GET /bus/connect",
          "GET /api/v1/bus/agents",
          "POST /bus/device",
          "DELETE /api/v1/bus/send-keys/:name",
        ]),
      );
      for (const route of [
        ...OTHER,
        "GET /bus/send",
        "PUT /bus/send",
        "POST /bus/send/extra",
        "GET /api/v1/me",
        "GET /api/v1/artifacts",
        "GET /api/v1/tokens",
        "POST /api/v1/tokens",
        "GET /api/v1/audit",
        "POST /mcp",
        "POST /memory/mcp",
        "GET /api/v1/streams/release-watch/producer",
      ]) {
        const [method, path] = route.split(" ") as [string, string];
        const url =
          HOST +
          path
            .replace(/:name/g, "release-watch")
            .replace(/:\w+/g, "AAAAAAAAAAAAAAAA");
        const r = await workerFetch(
          new Request(url, {
            method,
            headers: {
              authorization: `bEaReR ${token}`,
              cookie: who.cookie,
              "x-oa-request": "1",
              ...(path === "/bus/connect" || path.endsWith("/producer")
                ? { Upgrade: "websocket" }
                : {}),
            },
          }),
          env,
        );
        expect(r.status, route).toBe(403);
        expect((await errOf(r)).code, route).toBe("insufficient_scope");
        expect(r.webSocket, route).toBeFalsy();
      }
      // The attempted DELETE did not revoke the key or the target machine.
      expect((await send(token, ALERT, env)).status).toBe(202);
      expect((await waitFor(d, "deliver")).to_ref).toBe("manager-ref");
    },
  );

  it("does not cross installations even when the recipient owner id matches", async () => {
    const { who } = await receiver();
    const token = await issue(who);
    const foreign = await installA(enabled());
    await seedSubjectAtA(foreign, {
      id: who.userId,
      email: "owner@x.com",
      epoch:
        (await e.DB.prepare("select session_epoch from users where id = ?")
          .bind(who.userId)
          .first<number>("session_epoch")) ?? 0,
    });
    expect((await send(token, ALERT, foreign)).status).toBe(401);
    expect((await send(token)).status).toBe(202);
  });
});
