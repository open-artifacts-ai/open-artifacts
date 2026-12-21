import { SearchableInbox } from "./SearchableInbox";
import type { InboxUrlSearch } from "./searchModel";

export type InboxTab = "needs-you" | "updates";

export { askerLabel } from "./askerLabel";

export function InboxPage({
  tab = "needs-you",
  urlSearch,
}: {
  tab?: InboxTab;
  urlSearch?: InboxUrlSearch;
}) {
  return <SearchableInbox urlSearch={urlSearch ?? { tab }} />;
}
