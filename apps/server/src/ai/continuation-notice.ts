import type { Env } from "../env.js";
import { writeInboxItems } from "../services/inbox-items.js";
import { sha256Hex } from "../util/crypto.js";
import { hostedAiAgentAttr } from "./identity.js";
import type { ContinuationLimit } from "./member-credits.js";
import type { Watch } from "./watch-store.js";

// Only generic text enters previews. The private classification is kept in
// the server's deduplication key, never the actor, excerpt or page thread.
export async function noteMissedTurn(
  env: Env,
  args: {
    userId: string;
    artifactId: string;
    threadId: string;
    model: string;
    source: "answer" | Watch["event"];
    delivery: string[];
    reason: ContinuationLimit["reason"];
    now: number;
  },
) {
  const agent = hostedAiAgentAttr(args.model);
  const event = await sha256Hex(
    JSON.stringify([args.artifactId, args.threadId, ...args.delivery]),
  );
  await writeInboxItems(env, [
    {
      userId: args.userId,
      artifactId: args.artifactId,
      threadId: args.threadId,
      kind: "reply",
      key: `assistant-limit:${args.source}:${args.reason}:${event}`,
      actor: {
        kind: "user",
        ref: args.userId,
        agent: {
          name: agent.name,
          via: null,
          hosted: true,
          model: args.model,
          identity: agent.identity,
        },
      },
      excerpt: "Assistant couldn’t complete this request.",
      at: args.now,
    },
  ]);
}
