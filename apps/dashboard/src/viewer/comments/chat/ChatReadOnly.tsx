// #3825: what takes the composer's place when this person may read the chat
// but not write in it. The mock's system note (.sys), not a new look.
export const READ_ONLY_COPY =
  "You can read this chat. Your access to this page doesn't let you write in it.";

export function ChatReadOnly() {
  return <div className="sys">{READ_ONLY_COPY}</div>;
}
