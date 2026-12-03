// #3533 slice 2: the Agents page is Leo's "List plus a side panel"
// (2026-11-26): the list on the left, the clicked agent's details on the
// right. The title sits on the page itself: no tabs, and no box around the
// content, so the page never looks like a page inside a page. What moved out
// of it (apps you let in, projects, who can reach your agents) is Settings ›
// Agents (#3590, slice 1).
import { useDocumentTitle } from "../layout/useDocumentTitle";
import { muted } from "../settings/ui";
import { Roster } from "./Roster";

export function AgentsPage({
  scope,
}: {
  /** `?in=` from a project's "See its agents" link. */
  scope?: string;
}) {
  useDocumentTitle("Agents");
  return (
    <div className="mx-auto grid min-w-0 max-w-[1120px] gap-[var(--oa-space-4)]">
      <div className="grid min-w-0 gap-[2px]">
        <h1 className="m-0 text-[length:var(--oa-text-xl)] font-semibold">
          Agents
        </h1>
        <p className={`m-0 ${muted}`}>
          Your agents on every machine. Only you see this page.
        </p>
      </div>
      <Roster scope={scope} />
    </div>
  );
}
