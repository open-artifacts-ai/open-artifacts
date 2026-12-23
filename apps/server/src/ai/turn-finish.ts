// How a turn that hits a limit still ends with an answer (#5664): the request
// for one last reply without tools, and the server's own text when that reply
// cannot be had. Pure: the loop decides when each is used.
import { type HostedAiStoppedReason, viewerPath } from "@oa/shared";
import {
  type HostedAiToolSideEffects,
  truncatedToolText,
  wrapUntrustedContent,
} from "./tools.js";
import type { AiMessage } from "./workers-ai.js";

const MAX_PAGES = 10;
const MAX_PROMPT_CHARS = 8_000;
const RECENT_RESULTS = 4;
const MAX_RESULT_CHARS = 3_000;

/** Marks a call the loop answered itself, because the turn was over. */
export const TURN_LIMIT_ERROR = "turn_limit_reached";

export const FINISH_REQUEST: AiMessage = {
  role: "user",
  content:
    "You have reached the limit for this turn. Do NOT call any tools. Based strictly on the context and tool results already gathered above, write a concise, helpful final answer to the user's request. Say plainly what you could not finish. Do not offer to continue.",
};

/** Successful tools that are safe to name to everyone who reads the reply. */
export const NAMED_WRITES: Readonly<Record<string, string>> = {
  create_folder: "Created a folder.",
  rename_folder: "Renamed a folder.",
  artifact_data_set: "Added a data record.",
  artifact_data_update: "Updated a data record.",
};

const count = (n: number, one: string, many = `${one}s`) =>
  `${n} ${n === 1 ? one : many}`;

/**
 * What the turn really completed, from the server's own record. Other
 * `workspaceWrites` stay out: some are private requests whose existence only
 * the owner may learn. Pages are named by id, since a title can be private.
 */
export function receiptLines(done: {
  effects: HostedAiToolSideEffects;
  origin: string;
  artifactId?: string;
  /** Bus messages sent. */
  sent: number;
  /** Completed writes through a connected tool. */
  remoteWrites: number;
  /** Sentences from NAMED_WRITES. */
  named: readonly string[];
}): string[] {
  const { effects, origin, artifactId } = done;
  const pages = new Map<string, string>();
  for (const { id, version, url } of effects.published)
    pages.set(
      `saved:${id}`,
      id === artifactId
        ? `Saved version ${version} of this page.`
        : `Saved [version ${version} of page ${id}](${url}).`,
    );
  for (const { id, version, suggested } of effects.editedDocs)
    pages.set(
      `${suggested ? "suggested" : "edited"}:${id}`,
      `${suggested ? "Suggested edits to" : "Edited"} ${
        id === artifactId
          ? "this Doc"
          : `[Doc ${id}](${origin}${viewerPath(id)})`
      }, current version ${version}.`,
    );
  const named = [...pages.values()];
  const more = named.length - MAX_PAGES;
  const comments = effects.postedComments.length;
  return [
    ...named.slice(0, MAX_PAGES),
    ...(more > 0 ? [`Saved or edited ${count(more, "more page")}.`] : []),
    ...new Set(done.named),
    ...(comments ? [`Posted ${count(comments, "comment")}.`] : []),
    ...(effects.savedMemories
      ? [`Saved ${count(effects.savedMemories, "memory", "memories")}.`]
      : []),
    ...(done.sent ? [`Sent ${count(done.sent, "message")} to an agent.`] : []),
    ...(done.remoteWrites
      ? [`Made ${count(done.remoteWrites, "change")} with connected tools.`]
      : []),
  ];
}

/**
 * The last request when the whole history no longer fits: the same trusted
 * instructions, the user's request, the receipts and the newest results. A new
 * list, so the history itself is never edited.
 */
export function receiptRequest(
  messages: readonly AiMessage[],
  prompt: string,
  receipts: readonly string[],
): AiMessage[] {
  const clip = (text: string, limit: number) =>
    text.length > limit ? truncatedToolText(text, limit) : text;
  const results = messages
    .flatMap((m) =>
      "tool_call_id" in m && !m.content.includes(TURN_LIMIT_ERROR) ? [m] : [],
    )
    .slice(-RECENT_RESULTS)
    .map((m) =>
      wrapUntrustedContent(
        `tool_result:${m.name}`,
        clip(m.content, MAX_RESULT_CHARS),
      ),
    );
  return [
    ...messages.filter(({ role }) => role === "system"),
    { role: "user", content: clip(prompt, MAX_PROMPT_CHARS) },
    {
      role: "user",
      content: [
        "The history of this turn is too long to repeat. The server recorded these completed actions:",
        ...(receipts.length ? receipts.map((r) => `- ${r}`) : ["- None."]),
        "Claim an action only if it is listed here or a result below confirms it.",
        ...(results.length
          ? ["Newest tool results, shortened:", ...results]
          : []),
        FINISH_REQUEST.content,
      ].join("\n"),
    },
  ];
}

export type TurnStop = {
  reason: HostedAiStoppedReason;
  /** The tool-call cap, when that is the limit the turn reached. */
  toolCap: number | null;
  /** The next request would not have fit the model's window. */
  contextFull: boolean;
};

function limitReached({ reason, toolCap, contextFull }: TurnStop) {
  switch (reason) {
    case "timeout":
      return "the time limit for this turn";
    case "max_steps":
      return toolCap === null
        ? "the step limit for this turn"
        : `the ${toolCap}-tool-call limit for this turn`;
    case "token_budget":
      return contextFull ? null : "the token budget for this turn";
    default:
      return null;
  }
}

/** One sentence on why the turn stopped. Null when no limit stopped it. */
export function stopNote(stop: TurnStop): string | null {
  const limit = limitReached(stop);
  if (limit) return `I stopped after reaching ${limit}.`;
  if (stop.reason === "credit_exhausted")
    return "There were not enough AI credits left to go further.";
  if (stop.reason === "token_budget")
    return "This request grew too large for one turn.";
  return null;
}

/** The whole reply when no model wrote one. Says only what the server knows. */
export function fallbackReply(
  receipts: readonly string[],
  stop: TurnStop,
): string {
  if (receipts.length)
    return `${receipts.join("\n")}\n\nThe rest of the request is not finished. ${
      stopNote(stop) ??
      "I ran into a problem. Check these changes before trying again."
    }`;
  const limit = limitReached(stop);
  if (limit) return `I reached ${limit} before finishing this request.`;
  if (stop.reason === "credit_exhausted")
    return "AI credits ran out before I could finish this request.";
  if (stop.reason === "token_budget")
    return "This request is too large to finish in one turn. Try a smaller part of it.";
  return "I couldn't finish this request. Please try again.";
}
