// What takes the composer's place when this person may read the chat but not
// write in it (#3825, #3826). The mock's system note (.sys), not a new look.
import { isEmbed } from "../../../embed";
import { signInHref } from "../signInHref";

export const READ_ONLY_COPY =
  "You can read this chat. Your access to this page doesn't let you write in it.";
export const GUEST_COPY = "Guests can read this chat but can't write in it.";

export type ChatReadOnlyWho = "member" | "guest" | "signed-out";

export function ChatReadOnly({
  who,
  agent,
}: {
  who: ChatReadOnlyWho;
  /** The page's agent, as the chat names it; null when none is set. */
  agent?: string | null;
}) {
  if (who === "signed-out")
    return (
      <div className="sys">
        <a
          className="underline"
          href={signInHref()}
          target={isEmbed() ? "_blank" : undefined}
          rel="noopener noreferrer"
        >
          Sign in
        </a>
        {agent ? ` to write to ${agent}.` : " to write in this chat."}
      </div>
    );
  return (
    <div className="sys">{who === "guest" ? GUEST_COPY : READ_ONLY_COPY}</div>
  );
}
