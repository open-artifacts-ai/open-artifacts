/**
 * The inbox as this client reads it (#2512). Items are parsed one at a time
 * against @oa/shared's InboxItemSchema and kept only when their kind is one the
 * list shows: an item that doesn't parse, or a kind it doesn't show, is
 * skipped, so it can never blank the list. The list of kinds is shared with the
 * server, which counts only those (#3024 step 5).
 */
import {
  type Inbox,
  type InboxItem,
  InboxItemSchema,
  isShownInboxKind,
  type ShownInboxKind,
} from "@oa/shared";
import { z } from "zod";

export type Item = InboxItem & { kind: ShownInboxKind };

const shown = (x: InboxItem): x is Item => isShownInboxKind(x.kind);

/** One item, or null when it isn't one this client shows. */
export function readItem(raw: unknown): Item | null {
  const p = InboxItemSchema.safeParse(raw);
  if (!p.success || !shown(p.data)) return null;
  // #2570: a mention's comment quote (InboxItem.excerpt); a blank one is dropped.
  const { excerpt, ...rest } = p.data;
  const quote = excerpt?.trim();
  return quote ? { ...rest, excerpt: quote } : rest;
}

/** Keeps the items it can show; drops the rest. */
const Items = z.array(z.unknown()).transform((xs) =>
  xs.flatMap((x) => {
    const it = readItem(x);
    return it ? [it] : [];
  }),
);

export const ListSchema = z.object({
  needsYou: Items,
  later: Items,
  updates: Items,
  cursor: z.string().nullable(),
  counts: z.object({
    needsYou: z.number().int().min(0),
    unreadUpdates: z.number().int().min(0),
  }),
});
export type List = z.infer<typeof ListSchema>;
export type Counts = Inbox["counts"];

/** POST R.meInboxLater's answer: the deferred item (any kind; it only joins Later when shown). */
export const LaterItemSchema = z.unknown().transform(readItem);
