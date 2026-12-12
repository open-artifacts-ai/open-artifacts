import { env } from "cloudflare:workers";
import {
  type CommentList,
  DESIGN_CREATE_PATH,
  DesignCommitSchema,
  DesignSnapshotSchema,
  designPath,
  R,
  type CommentThread as Thread,
} from "@oa/shared";
import { expect, it } from "vitest";
import { createApp } from "../src/app.js";
import type { Env } from "../src/env.js";
import { api, errOf, login } from "./helpers.js";

// #4540: artboard-relative pins on Design pages, behind design.html_artboards.

const app = createApp();
const req = () => crypto.randomUUID();
const both = {
  ...env,
  FLAG_OVERRIDES: "design.enabled=true,design.html_artboards=true",
} as Env;
const designOnly = { ...env, FLAG_OVERRIDES: "design.enabled=true" } as Env;

const setup = async () => {
  const owner = await login(`design-pins-${req()}@x.com`);
  const htmlBoard = req();
  const primitiveBoard = req();
  const created = await api(
    app,
    DESIGN_CREATE_PATH,
    owner.cookie,
    {
      method: "POST",
      body: {
        requestId: req(),
        title: "Pins",
        pages: [
          {
            id: req(),
            name: "Page 1",
            boards: [
              {
                id: htmlBoard,
                name: "Checkout",
                device: "desktop",
                kind: "html",
                src: "artboards/checkout.html",
                size: { width: 320, height: 200 },
                elements: [],
              },
              {
                id: primitiveBoard,
                name: "Primitive",
                device: "desktop",
                elements: [],
              },
            ],
          },
        ],
        files: { "artboards/checkout.html": "<p>Checkout</p>" },
      },
    },
    both,
  );
  expect(created.status, await created.clone().text()).toBe(201);
  const { id } = DesignCommitSchema.parse(await created.json());
  const pin = (anchor: unknown, e: Env = both) =>
    api(
      app,
      R.comments(id),
      owner.cookie,
      { method: "POST", body: { anchor, body: "Tighten the pill" } },
      e,
    );
  return { owner, id, htmlBoard, primitiveBoard, pin };
};

it("stores an artboard pin with the board id, no hash and no page", async () => {
  const { owner, id, htmlBoard, pin } = await setup();
  const r = await pin({
    kind: "pin",
    artboardId: htmlBoard,
    x: 0.72,
    y: 0.28,
    contentHash: "a".repeat(64),
  });
  expect(r.status, await r.clone().text()).toBe(201);
  const t = (await r.json()) as Thread;
  expect(t.anchor).toEqual({
    kind: "pin",
    version: 1,
    artboardId: htmlBoard,
    x: 0.72,
    y: 0.28,
    contentHash: null,
  });
  const listed = (await (
    await api(app, R.comments(id), owner.cookie, {}, both)
  ).json()) as CommentList;
  expect(listed.threads[0]?.anchor).toMatchObject({ artboardId: htmlBoard });
});

it("takes a pin on a primitive board too", async () => {
  const { primitiveBoard, pin } = await setup();
  const r = await pin({ kind: "pin", artboardId: primitiveBoard, x: 0, y: 1 });
  expect(r.status, await r.clone().text()).toBe(201);
});

it("refuses a board the version does not have", async () => {
  const { pin } = await setup();
  const r = await pin({ kind: "pin", artboardId: req(), x: 0.5, y: 0.5 });
  expect(r.status).toBe(422);
  expect((await errOf(r)).code).toBe("anchor_not_in_version");
});

it("keeps a pin on its board after a later version moves the board", async () => {
  const { owner, id, htmlBoard, pin } = await setup();
  const snap = DesignSnapshotSchema.parse(
    await (await api(app, designPath(id), owner.cookie, {}, both)).json(),
  );
  const layout = structuredClone(snap.native?.layout.value ?? []);
  const board = layout[0]?.boards.find(({ id: b }) => b === htmlBoard);
  if (!board) throw new Error("no board");
  board.position = { x: 900, y: 400 };
  const moved = await api(
    app,
    designPath(id),
    owner.cookie,
    {
      method: "POST",
      body: {
        requestId: req(),
        baseVersion: 1,
        changes: [
          {
            field: "layout",
            revision: snap.native?.layout.revision ?? null,
            value: layout,
          },
        ],
      },
    },
    both,
  );
  expect(moved.status, await moved.clone().text()).toBe(200);
  const r = await pin({ kind: "pin", artboardId: htmlBoard, x: 0.1, y: 0.9 });
  expect(r.status, await r.clone().text()).toBe(201);
  expect(((await r.json()) as Thread).anchor).toMatchObject({
    version: 2,
    artboardId: htmlBoard,
  });
});

it("refuses artboard pins with design.html_artboards off (fails closed)", async () => {
  const { htmlBoard, pin } = await setup();
  const r = await pin(
    { kind: "pin", artboardId: htmlBoard, x: 0.5, y: 0.5 },
    designOnly,
  );
  expect(r.status).toBe(400);
  expect((await errOf(r)).code).toBe("invalid_anchor");
});

it("still refuses a pin without a board on a Design page", async () => {
  const { pin } = await setup();
  const r = await pin({ kind: "pin", x: 0.5, y: 0.5 });
  expect(r.status).toBe(400);
  expect((await errOf(r)).code).toBe("invalid_anchor");
});

it("refuses a board id that is not a uuid", async () => {
  const { pin } = await setup();
  const r = await pin({ kind: "pin", artboardId: "<b>", x: 0.5, y: 0.5 });
  expect(r.status).toBe(400);
  expect((await errOf(r)).code).toBe("invalid_anchor");
});
