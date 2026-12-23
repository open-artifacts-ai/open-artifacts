import { TextSliceInputShape } from "@oa/shared";
import { z } from "zod";
import type { Env } from "../env.js";
import { ApiError } from "../http/errors.js";
import { logWarn } from "../log.js";
import {
  lineCount,
  type SliceArgs,
  sliceText,
  type TextSlice,
  wholeEnd,
} from "../services/text-window.js";
import { assistant } from "./assistant-stub.js";
import { READ_SCRATCH, schemaFor, wireParameters } from "./tool-catalog.js";
import {
  framedSlice,
  frameUntrustedContent,
  type HostedAiToolOutcome,
  serializeToolResult,
} from "./tools.js";
import type { AiToolDefinition } from "./workers-ai.js";

// #5664: a tool result too large for the prompt waits in the member's own
// AssistantAgent object until the turn ends. The model gets the start of it
// and a ref, and reads the rest in the windows get_artifact uses.

/** Longest tool result that goes to the model whole. */
export const INLINE_CHARS = 24 * 1024;
export const PREVIEW_CHARS = 8 * 1024;
export const MAX_SPILL_BYTES = 2 * 1024 * 1024;
export const MAX_TURN_BYTES = 8 * 1024 * 1024;
/** Longer than any turn, so a sweep never takes rows a turn still reads. */
export const SCRATCH_TTL_MS = 15 * 60_000;

export type Spilled = {
  ref: string;
  totalLines: number;
  totalChars: number;
  /** Characters past the per-result cap, which were not kept. */
  omittedChars?: number;
};
export type SpillReply = Spilled | { error: "turn_full" | "unavailable" };
export type ScratchRead = {
  sourceTool?: string;
  slice?: TextSlice;
  error?: { code: string; message: string };
};
export type ScratchOwner = { userId: string; turnId: string };

const ReadScratchInput = z.strictObject({
  ref: z
    .string()
    .regex(/^scratch:r\d{1,4}$/)
    .describe("The ref of a truncated tool result from this turn."),
  ...TextSliceInputShape,
});
export const readScratchTool: AiToolDefinition = {
  type: "function",
  function: {
    name: READ_SCRATCH,
    description:
      "Read more of a tool result from this turn that came back truncated with a ref. Returns exact text, up to 32 KB at a time: pass nextCursor back as cursor, or start at a startLine or offset. find returns matching snippets with line numbers. Refs end with the turn.",
    parameters: wireParameters(schemaFor(ReadScratchInput)),
  },
};

/** The table, inside the member's object. Every call names its turn. */
export class ScratchTable {
  constructor(private storage: DurableObjectStorage) {}

  get #sql() {
    this.storage.sql.exec(
      `CREATE TABLE IF NOT EXISTS turn_scratch (
        turn_id TEXT NOT NULL,
        ref TEXT NOT NULL,
        source_tool TEXT NOT NULL,
        content TEXT NOT NULL,
        total_chars INTEGER NOT NULL,
        total_lines INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (turn_id, ref)
      )`,
    );
    return this.storage.sql;
  }

  put(turnId: string, tool: string, text: string): SpillReply {
    const sql = this.#sql;
    // encodeInto stops before a character that does not fit.
    const { read, written } = new TextEncoder().encodeInto(
      text,
      new Uint8Array(Math.min(MAX_SPILL_BYTES, text.length * 3)),
    );
    const { saved, bytes } = sql
      .exec<{ saved: number; bytes: number }>(
        "SELECT COUNT(*) AS saved, COALESCE(SUM(LENGTH(CAST(content AS BLOB))), 0) AS bytes FROM turn_scratch WHERE turn_id = ?",
        turnId,
      )
      .one();
    if (bytes + written > MAX_TURN_BYTES) return { error: "turn_full" };
    const content = text.slice(0, read);
    const ref = `scratch:r${saved + 1}`;
    const totalLines = lineCount(content);
    sql.exec(
      "INSERT INTO turn_scratch (turn_id, ref, source_tool, content, total_chars, total_lines, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      turnId,
      ref,
      tool,
      content,
      content.length,
      totalLines,
      Date.now(),
    );
    const omittedChars = text.length - read;
    return {
      ref,
      totalLines,
      totalChars: read,
      ...(omittedChars ? { omittedChars } : {}),
    };
  }

  async read(
    turnId: string,
    { ref, ...args }: SliceArgs & { ref: string },
  ): Promise<ScratchRead> {
    const [row] = this.#sql
      .exec<{ source_tool: string; content: string }>(
        "SELECT source_tool, content FROM turn_scratch WHERE turn_id = ? AND ref = ?",
        turnId,
        ref,
      )
      .toArray();
    if (!row) return notSaved();
    const source = { id: turnId, version: 1, path: ref };
    return {
      sourceTool: row.source_tool,
      slice: await sliceText(row.content, source, args),
    };
  }

  clear(turnId: string) {
    this.#sql.exec("DELETE FROM turn_scratch WHERE turn_id = ?", turnId);
  }

  /** Drops what outlived its turn. True while younger rows remain. */
  sweep(): boolean {
    this.#sql.exec(
      "DELETE FROM turn_scratch WHERE created_at <= ?",
      Date.now() - SCRATCH_TTL_MS,
    );
    const left = this.#sql.exec("SELECT 1 FROM turn_scratch LIMIT 1").toArray();
    return left.length > 0;
  }

  erase() {
    this.#sql.exec("DELETE FROM turn_scratch");
  }
}

export const notSaved = (): ScratchRead => ({
  error: {
    code: "not_found",
    message: "No saved result with this ref in this turn. Call the tool again.",
  },
});

/** Errors as data: their codes do not survive the trip out of the object. */
export async function scratchReply(read: () => Promise<ScratchRead>) {
  try {
    return await read();
  } catch (e) {
    if (!(e instanceof ApiError)) throw e;
    return { error: { code: e.code, message: e.message } };
  }
}

const safeTool = (name: string) => name.replace(/[^\w./-]/g, "_").slice(0, 160);
const frameName = (tool: string, ref: string) => `scratch:${tool}:${ref}`;

/** Save `text` and describe it to the model: the start of it, and its ref. */
export async function spill(
  save: (tool: string, text: string) => Promise<SpillReply>,
  name: string,
  text: string,
  keep: Record<string, unknown> = {},
): Promise<string> {
  const tool = safeTool(name);
  const saved = await save(tool, text).catch((e): SpillReply => {
    logWarn("assistant_scratch_failed", e);
    return { error: "unavailable" };
  });
  const failed = "error" in saved;
  const preview = text.slice(0, wholeEnd(text, PREVIEW_CHARS));
  return JSON.stringify({
    ok: true,
    output: {
      ...keep,
      ...(failed ? { totalChars: text.length } : saved),
      truncated: true,
      message: failed
        ? "Only the start of this result is available. Ask the tool for a smaller part."
        : `This is the start of the result. Read or search the rest with ${READ_SCRATCH}.`,
      preview: frameUntrustedContent(
        failed ? tool : frameName(tool, saved.ref),
        preview,
        Number.POSITIVE_INFINITY,
      ).content,
    },
  });
}

/** What still applies to a result when only its start is shown. */
const kept = ["nextCursor", "image", "status", "confirm"] as const;

/** One turn's scratch, as the turn loop uses it. */
export class TurnScratch {
  #touched = false;
  constructor(
    private env: Env,
    private owner: ScratchOwner,
  ) {}

  /** For a call that may spill inside the object itself. */
  lend(): ScratchOwner {
    this.#touched = true;
    return this.owner;
  }

  /** The message for one tool result: whole when it fits, else its start. */
  async deliver(name: string, outcome: HostedAiToolOutcome): Promise<string> {
    const { ok, output, windowed, full } = outcome;
    if (!ok || windowed) return serializeToolResult(outcome);
    const whole = full
      ? {
          ...output,
          content: frameUntrustedContent(
            full.source,
            JSON.stringify(full.data),
            Number.POSITIVE_INFINITY,
          ).content,
        }
      : output;
    const json = JSON.stringify({ ok, output: whole });
    if (json.length <= INLINE_CHARS) return json;
    return spill(
      async (tool, text) => {
        const { userId, turnId } = this.lend();
        return assistant(this.env, userId).scratchPut(
          userId,
          turnId,
          tool,
          text,
        );
      },
      name,
      // Indented, so lines and search context mean something.
      JSON.stringify(full ? full.data : output, null, 2),
      Object.fromEntries(
        kept.flatMap((k) => (output[k] == null ? [] : [[k, output[k]]])),
      ),
    );
  }

  async read(raw: Record<string, unknown>): Promise<HostedAiToolOutcome> {
    const input = ReadScratchInput.safeParse(raw);
    if (!input.success)
      return {
        ok: false,
        output: {
          error: "bad_request",
          message: `Pass the ref of a truncated result, with the arguments ${READ_SCRATCH} lists.`,
        },
      };
    const { userId, turnId } = this.owner;
    const { sourceTool, slice, error } = await assistant(this.env, userId)
      .scratchRead(userId, turnId, input.data)
      .catch((e): ScratchRead => {
        logWarn("assistant_scratch_failed", e);
        return notSaved();
      });
    if (!slice || !sourceTool)
      return {
        ok: false,
        output: { error: error?.code, message: error?.message },
      };
    const { ref } = input.data;
    return {
      ok: true,
      windowed: true,
      output: { ref, ...framedSlice(frameName(sourceTool, ref), slice) },
    };
  }

  /** Runs however the turn ends. The object's sweep covers a lost turn. */
  async end() {
    if (!this.#touched) return;
    const { userId, turnId } = this.owner;
    try {
      await assistant(this.env, userId).scratchClear(userId, turnId);
    } catch (e) {
      logWarn("assistant_scratch_clear_failed", e);
    }
  }
}
