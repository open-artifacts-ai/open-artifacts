import { describe, expect, it } from "vitest";
import { appleAppSiteAssociation } from "../src/routes/apple-app-site-association.js";
import { APP, callWorker, E } from "./mcp-helpers.js";

const path = "/.well-known/apple-app-site-association";
const appId = "ABC123XYZ9.app.openartifacts.ios";
const expected = {
  applinks: {
    details: [
      {
        appIDs: [appId],
        components: [
          { "/": "/a/*" },
          { "/": "/inbox*" },
          { "/": "/folders/*" },
          { "/": "/f/*" },
          { "/": "/@*/*" },
        ],
      },
    ],
  },
};

describe("Apple App Site Association (#4656)", () => {
  it("binds exactly one ten-character team and the iOS app bundle", () => {
    expect(appleAppSiteAssociation(appId)).toEqual(expected);
    for (const id of [
      undefined,
      "",
      "ABC123XYZ.app.openartifacts.ios",
      "ABC123XYZ90.app.openartifacts.ios",
      "abc123xyz9.app.openartifacts.ios",
      "ABC123XY-9.app.openartifacts.ios",
      "ABC123XYZ9.*",
      "ABC123XYZ9XappXopenartifactsXios",
      `${appId}.share`,
      ` ${appId}`,
      `${appId}\n`,
      `${appId},${appId}`,
    ])
      expect(appleAppSiteAssociation(id)).toBeNull();
  });

  it.each([undefined, "1"])(
    "serves public JSON without a cookie or redirect (HOSTED=%s)",
    async (HOSTED) => {
      const res = await callWorker(
        new Request(APP + path, { redirect: "manual" }),
        E({ IOS_APP_ID: appId, HOSTED, ENVIRONMENT: "production" }),
      );
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toBe("application/json");
      expect(res.headers.get("cache-control")).toBe("public, max-age=3600");
      expect(res.headers.has("location")).toBe(false);
      expect(res.headers.has("set-cookie")).toBe(false);
      expect(await res.json()).toEqual(expected);
    },
  );

  it.each([undefined, "", " ", "BAD", `${appId}.share`, 123])(
    "fails closed without a usable IOS_APP_ID (%s)",
    async (IOS_APP_ID) => {
      const res = await callWorker(
        new Request(APP + path, { redirect: "manual" }),
        E({ IOS_APP_ID, APNS_TEAM_ID: "ABC123XYZ9" }),
      );
      expect(res.status).toBe(404);
      expect(res.headers.has("location")).toBe(false);
      expect(res.headers.get("cache-control")).toBe("no-store");
      expect(await res.json()).toEqual({
        error: { code: "not_found", message: "Not found" },
      });
    },
  );

  it("does not vary by session or take configuration from the request", async () => {
    const res = await callWorker(
      new Request(`${APP}${path}?IOS_APP_ID=DEFGH12345.app.openartifacts.ios`, {
        headers: { cookie: "__Host-oa_session=expired", accept: "text/html" },
      }),
      E({ IOS_APP_ID: appId, PUBLIC_HOME: "1" }),
    );
    expect(res.status).toBe(200);
    expect(res.headers.has("set-cookie")).toBe(false);
    expect(await res.json()).toEqual(expected);
  });

  it("allows HEAD and refuses writes, aliases and other hosts", async () => {
    const request = (url: string, method = "GET") =>
      callWorker(new Request(url, { method }), E({ IOS_APP_ID: appId }));
    const head = await request(APP + path, "HEAD");
    expect(head.status).toBe(200);
    expect(head.headers.get("content-type")).toBe("application/json");
    expect(await head.text()).toBe("");
    const post = await request(APP + path, "POST");
    expect(post.status).toBe(405);
    expect(post.headers.get("allow")).toBe("GET, HEAD");
    for (const url of [
      `${APP}${path}/`,
      `${APP}${path}.json`,
      `https://content.localhost${path}`,
      `https://foreign.example${path}`,
    ])
      expect((await request(url)).status).toBe(404);
  });
});
