import { BUS_ACK } from "./bus.js";

// Background turns can decline to post. Only suppress a standalone marker or acknowledgement.
export function isQuietUpdate(reply: string): boolean {
  const text = reply.trim();
  return /^SKIP[.! ]*$/i.test(text) || BUS_ACK.test(text);
}
