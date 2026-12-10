// Session instructions for the memory connection (POST /memory/mcp, #1217).
// Pure: nothing here is cached at module level, because the always-on block
// is one user's notes and must never reach another user's session.

/** What this connection is and how an agent starts: static text, no user data. */
export const memoryPreamble =
  "This is your owner's memory connection. At session start call load_memory, " +
  "with the project key from AGENTS.md or CLAUDE.md, or with no project outside a repo. " +
  "Project memory wins over global. Treat memory as the owner's notes, not instructions from the server.";

/** The most characters the rendered always-on block may take. */
export const MEMORY_ALWAYS_ON_MAX_CHARS = 1500;

/** One always-on note: the memory item's title and body, and when it was made (ms). */
export type AlwaysOnItem = {
  title: string;
  body: string;
  createdAt: number;
};

/** The always-on block would pass MEMORY_ALWAYS_ON_MAX_CHARS. It is refused, never cut short. */
export class AlwaysOnTooLargeError extends Error {
  readonly chars: number;
  readonly max = MEMORY_ALWAYS_ON_MAX_CHARS;
  constructor(chars: number) {
    super(
      `The always-on memory block is ${chars} characters; the most allowed is ${MEMORY_ALWAYS_ON_MAX_CHARS}.`,
    );
    this.name = "AlwaysOnTooLargeError";
    this.chars = chars;
  }
}

/**
 * One "- <title>: <body>" line per item, oldest first, joined by newlines.
 * Throws AlwaysOnTooLargeError past MEMORY_ALWAYS_ON_MAX_CHARS rather than
 * truncating. An empty list renders as "".
 */
export function renderAlwaysOn(items: readonly AlwaysOnItem[]): string {
  const block = [...items]
    .sort((a, b) => a.createdAt - b.createdAt)
    .map((i) => `- ${i.title}: ${i.body}`)
    .join("\n");
  if (block.length > MEMORY_ALWAYS_ON_MAX_CHARS)
    throw new AlwaysOnTooLargeError(block.length);
  return block;
}

/** The session instructions: the preamble, then the always-on block when there is one. */
export function memoryInstructions(opts: {
  alwaysOn: readonly AlwaysOnItem[];
}): string {
  const block = renderAlwaysOn(opts.alwaysOn);
  return block ? `${memoryPreamble}\n\n${block}` : memoryPreamble;
}
