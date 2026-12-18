import { isId, ShareRoleSchema } from "@oa/shared";
import { z } from "zod";
import { api } from "../api/client";

const origin = z.string().refine((value) => {
  try {
    const url = new URL(value);
    return url.protocol === "https:" && url.origin === value;
  } catch {
    return false;
  }
});
const identity = z.object({
  id: z.string().refine(isId),
  issuer: origin,
  sender: z.string().nullable(),
});
const share = identity.extend({
  title: z.string(),
  role: ShareRoleSchema,
  updatedAt: z.string(),
  network: z.boolean(),
  state: z.enum(["pending", "accepted", "revoked"]),
});
export type Incoming = z.infer<typeof share>;
const page = z.object({ items: z.array(share), cursor: z.string().nullable() });
export type InboxPage = z.infer<typeof page>;
export type Action = "accept" | "hide" | "block";
export const host = (source: string) => new URL(source).host;
export const sameSender = (a: Incoming, b: Incoming) =>
  a.issuer === b.issuer && a.sender === b.sender;
export const base = "/api/v1/xshare";
export const inboxKey = (uid: string) => ["xshare", uid, "inbox"] as const;
export const networkKey = (uid: string) => ["xshare", uid, "network"] as const;

export const inbox = (cursor: string | null, signal: AbortSignal) =>
  api.get(
    `${base}/inbox${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ""}`,
    page,
    signal,
    { cache: "no-store" },
  );
export const networkList = (signal: AbortSignal) =>
  api.get(
    `${base}/network`,
    z.object({ items: z.array(identity.extend({ sender: z.string() })) }),
    signal,
    { cache: "no-store" },
  );
export const update = (id: string, action: Action) =>
  api.send("POST", `${base}/inbox/${id}/${action}`, undefined);
export const consent = (id: string, allow: boolean) =>
  api.send("PUT", `${base}/inbox/${id}/network`, { allow });
export const revoke = (id: string) =>
  api.send("DELETE", `${base}/network/${id}`, undefined);
export const openPage = (id: string, signal: AbortSignal) =>
  api.send(
    "POST",
    `${base}/inbox/${id}/open`,
    undefined,
    z.object({
      url: z.string().refine((value) => {
        try {
          const url = new URL(value);
          return (
            url.protocol === "https:" &&
            url.origin !== location.origin &&
            !url.username &&
            !url.password &&
            /^\/xv1\/[\w.-]+$/.test(url.pathname) &&
            !url.search &&
            !url.hash
          );
        } catch {
          return false;
        }
      }),
      version: z.number().int().positive().optional(),
    }),
    signal,
  );

// Cursors can overlap when a share changes while paging. Keep the first
// position and use the latest representation for each server-issued ID.
export function uniqueShares(pages: InboxPage[]) {
  return [
    ...new Map(
      pages.flatMap((p) => p.items.map((item) => [item.id, item] as const)),
    ).values(),
  ];
}
export function afterAction(
  items: Incoming[],
  row: Incoming,
  action: Action,
): Incoming[] {
  if (action === "block")
    return items.filter(
      (item) =>
        item.issuer !== row.issuer ||
        (row.sender !== null && item.sender !== row.sender),
    );
  if (action === "hide") return items.filter((item) => item.id !== row.id);
  return items.map((item) =>
    item.id === row.id && item.state === "pending"
      ? { ...item, state: "accepted" }
      : item,
  );
}
