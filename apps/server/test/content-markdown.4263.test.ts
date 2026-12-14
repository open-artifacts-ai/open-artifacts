// #4263: the Markdown renderer page tells the renderer to allow raster data:
// images only while `artifacts.react_runtime` is on (the oa-data-images meta);
// a nested entry's page and files are served from the bundle root and the
// renderer resolves relative images against the entry's directory.
import { env } from "cloudflare:workers";
import { type Member, newId } from "@oa/shared";
import { beforeAll, describe, expect, it } from "vitest";
import { signContent } from "../src/content/signing.js";
import { publish } from "../src/services/artifacts.js";
import { getUser } from "../src/services/users.js";
import { contentCall, fakeAssets } from "./assets-stub.js";
import { login } from "./helpers.js";

const tag = newId().slice(0, 6).toLowerCase();
let owner: Member;

beforeAll(async () => {
  const l = await login(`cm-${tag}@x.com`);
  const m = await getUser(env, l.userId);
  if (!m) throw new Error("no user");
  owner = m;
});

const pubMd = async (entry: string) =>
  (
    await publish(
      env,
      owner,
      {
        title: `md ${tag}`,
        entry,
        files: {
          [entry]: "![alt](img.png)",
          [`${entry.slice(0, entry.lastIndexOf("/") + 1)}img.png`]: "x",
        },
      } as never,
      null,
      undefined,
      "create",
    )
  ).id;

const view = async (id: string, over: object = {}) => {
  const { prefix } = await signContent(env, id, 1, Date.now(), 600);
  return contentCall(
    `${prefix}__view`,
    { headers: { "sec-fetch-dest": "iframe" } },
    fakeAssets().fetcher,
    over,
  );
};

const flagged = (flags: string) => ({
  FEATURES: undefined,
  QUONFIG_SDK_KEY: undefined,
  QUONFIG_ENV: undefined,
  FLAG_OVERRIDES: flags,
});

describe("Markdown page: oa-data-images", () => {
  it("flag off: no meta, so the renderer drops every data: image", async () => {
    const id = await pubMd("doc.md");
    const html = await (await view(id, flagged(""))).text();
    expect(html).toContain('<meta name="oa-format" content="markdown">');
    expect(html).not.toContain("oa-data-images");
  });

  it("flag on: the meta is set for markdown only", async () => {
    const id = await pubMd("doc.md");
    const html = await (
      await view(id, flagged("artifacts.react_runtime=true"))
    ).text();
    expect(html).toContain('<meta name="oa-data-images" content="1">');
  });

  it("a nested entry names its path in oa-entry; its sibling image is served", async () => {
    const id = await pubMd("docs/readme.md");
    const r = await view(id, flagged("artifacts.react_runtime=true"));
    expect(r.status).toBe(200);
    expect(await r.text()).toContain(
      '<meta name="oa-entry" content="docs/readme.md">',
    );
    const { prefix } = await signContent(env, id, 1, Date.now(), 600);
    const img = await contentCall(
      `${prefix}docs/img.png`,
      { headers: { "sec-fetch-dest": "image" } },
      fakeAssets().fetcher,
    );
    expect(img.status).toBe(200);
  });
});
