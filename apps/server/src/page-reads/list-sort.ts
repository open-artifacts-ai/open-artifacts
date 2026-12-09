import { isId, type ListSort } from "@oa/shared";
import { asc, desc, type SQL, sql } from "drizzle-orm";
import { artifacts } from "../db/schema.js";
import { ApiError } from "../http/errors.js";

const B64URL = /^[A-Za-z0-9_-]+$/;
const MAX_TITLE_CURSOR = 2000;
const MAX_TITLE_VALUE = 500;

const invalidCursor = () =>
  new ApiError("bad_request", "Invalid cursor", { path: "cursor" });

function b64urlEncodeUtf8(raw: string): string {
  const bytes = new TextEncoder().encode(raw);
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function b64urlDecodeUtf8(s: string, maxLen: number): unknown {
  if (!B64URL.test(s) || s.length > maxLen) throw invalidCursor();
  try {
    const bin = atob(s.replace(/-/g, "+").replace(/_/g, "/"));
    const bytes = Uint8Array.from(bin, (ch) => ch.charCodeAt(0));
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    throw invalidCursor();
  }
}

export type ListCursorRow = {
  id: string;
  updatedAt: number;
  createdAt: number;
  title: string;
};

/**
 * Encodes a keyset pagination cursor matching the active list sort order.
 * Default `"updated"` keeps the existing `{ u, i }` base64url JSON shape.
 */
export function encodeListCursor(
  sort: ListSort | undefined,
  row: ListCursorRow,
): string {
  if (sort === "created") {
    return b64urlEncodeUtf8(
      JSON.stringify({ s: "created", c: row.createdAt, i: row.id }),
    );
  }
  if (sort === "title") {
    return b64urlEncodeUtf8(
      JSON.stringify({ s: "title", t: row.title, i: row.id }),
    );
  }
  return b64urlEncodeUtf8(JSON.stringify({ u: row.updatedAt, i: row.id }));
}

/**
 * Returns the keyset WHERE predicate (when `cursor` is provided) and ORDER BY
 * clauses for GET /api/v1/artifacts. Rejects malformed or mismatched-sort
 * cursors with 400 Invalid cursor.
 */
export function listSortSpec(
  sort: ListSort | undefined,
  cursor: string | undefined,
): { cursorCond?: SQL; orderBy: [SQL, SQL] } {
  if (sort === "created") {
    let cursorCond: SQL | undefined;
    if (cursor !== undefined) {
      const v = b64urlDecodeUtf8(cursor, 200);
      if (
        !v ||
        typeof v !== "object" ||
        Array.isArray(v) ||
        Object.keys(v).length !== 3 ||
        (v as { s?: unknown }).s !== "created" ||
        !Number.isSafeInteger((v as { c?: unknown }).c) ||
        typeof (v as { i?: unknown }).i !== "string" ||
        !isId((v as { i: string }).i)
      ) {
        throw invalidCursor();
      }
      const { c, i } = v as { c: number; i: string };
      cursorCond = sql`(${artifacts.createdAt} < ${c} or (${artifacts.createdAt} = ${c} and ${artifacts.id} < ${i}))`;
    }
    return {
      cursorCond,
      orderBy: [desc(artifacts.createdAt), desc(artifacts.id)],
    };
  }

  if (sort === "title") {
    let cursorCond: SQL | undefined;
    if (cursor !== undefined) {
      const v = b64urlDecodeUtf8(cursor, MAX_TITLE_CURSOR);
      if (
        !v ||
        typeof v !== "object" ||
        Array.isArray(v) ||
        Object.keys(v).length !== 3 ||
        (v as { s?: unknown }).s !== "title" ||
        typeof (v as { t?: unknown }).t !== "string" ||
        (v as { t: string }).t.length > MAX_TITLE_VALUE ||
        typeof (v as { i?: unknown }).i !== "string" ||
        !isId((v as { i: string }).i)
      ) {
        throw invalidCursor();
      }
      const { t, i } = v as { t: string; i: string };
      cursorCond = sql`(lower(${artifacts.title}) > lower(${t}) or (lower(${artifacts.title}) = lower(${t}) and ${artifacts.id} > ${i}))`;
    }
    return {
      cursorCond,
      orderBy: [sql`lower(${artifacts.title}) asc`, asc(artifacts.id)],
    };
  }

  // Default: updated DESC, id DESC (preserves existing { u, i } cursor format).
  let cursorCond: SQL | undefined;
  if (cursor !== undefined) {
    const v = b64urlDecodeUtf8(cursor, 200);
    if (
      !v ||
      typeof v !== "object" ||
      Array.isArray(v) ||
      Object.keys(v).length !== 2 ||
      !Number.isSafeInteger((v as { u?: unknown }).u) ||
      typeof (v as { i?: unknown }).i !== "string" ||
      !isId((v as { i: string }).i)
    ) {
      throw invalidCursor();
    }
    const { u, i } = v as { u: number; i: string };
    cursorCond = sql`(${artifacts.updatedAt} < ${u} or (${artifacts.updatedAt} = ${u} and ${artifacts.id} < ${i}))`;
  }
  return {
    cursorCond,
    orderBy: [desc(artifacts.updatedAt), desc(artifacts.id)],
  };
}
