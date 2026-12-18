import { MAX_DOC_BYTES } from "@oa/doc-ops";
import { R } from "@oa/shared";
import * as decoding from "lib0/decoding";
import * as encoding from "lib0/encoding";
import WebSocket from "ws";
import * as sync from "y-protocols/sync";
import * as Y from "yjs";
import { OfflineSyncError } from "./sync-engine.ts";
import { includesDocUpdate } from "./yjs-doc-sync.ts";

/**
 * Send only the disk transaction, never a reconstructed document. The room
 * sends hello and its own step 1 on entry. Our step 1, sent after the edit,
 * gets the update log followed by the snapshot and acts as a write barrier.
 */
export function writeDocUpdate(opts: {
  origin: string;
  artifactId: string;
  authorization: string;
  update: Uint8Array;
  signal?: AbortSignal;
  timeoutMs: number;
  saveVersion: () => Promise<number>;
}): Promise<{ state: Uint8Array; version: number }> {
  const url = new URL(R.doc(opts.artifactId), opts.origin);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  opts.signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url, {
      headers: { Authorization: opts.authorization },
      followRedirects: false,
      maxPayload: MAX_DOC_BYTES + 64,
      perMessageDeflate: false,
    });
    const updates: Uint8Array[] = [];
    let total = 0;
    let sent = false;
    let done = false;
    let saving = false;
    function finish(
      error: unknown,
      result?: { state: Uint8Array; version: number },
    ) {
      if (done) return;
      done = true;
      clearTimeout(timer);
      opts.signal?.removeEventListener("abort", abort);
      if (socket.readyState === WebSocket.OPEN) socket.close();
      else socket.terminate();
      if (result) resolve(result);
      else reject(error);
    }
    const abort = () => finish(opts.signal?.reason);
    const timer = setTimeout(
      () => finish(new OfflineSyncError("Doc room timed out")),
      opts.timeoutMs,
    );
    opts.signal?.addEventListener("abort", abort, { once: true });
    socket.on("error", (err) => finish(err));
    socket.on("close", () =>
      finish(new OfflineSyncError("Doc room disconnected")),
    );
    socket.on("message", (data, binary) => {
      if (done || saving) return;
      try {
        if (!binary) {
          const frame = JSON.parse(data.toString());
          if (frame.type === "error")
            throw new Error(frame.message || "Doc update refused");
          if (frame.type !== "hello" || sent) return;
          if (frame.role !== "edit")
            throw new Error("Cannot edit this Doc right now");
          sent = true;
          const edit = encoding.createEncoder();
          encoding.writeVarUint(edit, 0);
          sync.writeUpdate(edit, opts.update);
          socket.send(encoding.toUint8Array(edit));
          const ping = encoding.createEncoder();
          encoding.writeVarUint(ping, 0);
          const empty = new Y.Doc();
          sync.writeSyncStep1(ping, empty);
          empty.destroy();
          socket.send(encoding.toUint8Array(ping));
          return;
        }
        if (!sent || !Buffer.isBuffer(data)) return;
        const dec = decoding.createDecoder(data);
        if (decoding.readVarUint(dec) !== 0) return;
        const sub = decoding.readVarUint(dec);
        if (sub !== sync.messageYjsUpdate && sub !== sync.messageYjsSyncStep2)
          return;
        const frame = decoding.readVarUint8Array(dec);
        total += frame.length;
        if (total > 2 * MAX_DOC_BYTES)
          throw new Error("Doc room reply exceeds the sync limit");
        updates.push(frame);
        // DocRoom.sendState sends the update rows first and the older
        // snapshot last. Only that last frame completes the response.
        if (sub !== sync.messageYjsSyncStep2) return;
        const state = Y.mergeUpdates(updates);
        if (!includesDocUpdate(state, opts.update))
          throw new Error("Doc room did not acknowledge the edit");
        // Closing the last editor triggers an automatic save. Keep this
        // socket open until the explicit save completes to avoid two versions.
        saving = true;
        void opts
          .saveVersion()
          .then((version) => finish(null, { state, version }), finish);
      } catch (error) {
        finish(error);
      }
    });
  });
}
