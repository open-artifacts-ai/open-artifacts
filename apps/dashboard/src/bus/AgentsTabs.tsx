// #3933 PR 2: the consolidated Agents view, gated behind the
// `agents.consolidated_view` flag. Three sub-tabs inside the top-level Agents
// page (Leo's pick, 2026-12-04): Sessions (the list plus side panel, the
// default), Roles and Projects. Sessions keeps the existing roster; Roles and
// Projects move up from Settings › Agents.
import { useDocumentTitle } from "../layout/useDocumentTitle";
import { AppLink } from "../library/AppLink";
import { Projects } from "../settings/agents/Projects";
import { muted } from "../settings/ui";
import { RolesTab } from "./RolesTab";
import { Roster } from "./Roster";

export type AgentsTab = "sessions" | "roles" | "projects";

const TAB =
  "relative inline-flex h-[34px] flex-none items-center rounded-sm px-[var(--oa-space-3)] text-[length:var(--oa-text-sm)] font-medium whitespace-nowrap text-muted-foreground transition-colors after:absolute after:inset-x-0 after:bottom-0 after:h-[2px] after:bg-foreground after:opacity-0 hover:text-foreground focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-offset-[-2px] focus-visible:outline-ring aria-[current=page]:text-foreground aria-[current=page]:after:opacity-100";

const TABS: { id: AgentsTab; to: string; label: string }[] = [
  { id: "sessions", to: "/agents/sessions", label: "Sessions" },
  { id: "roles", to: "/agents/roles", label: "Roles" },
  { id: "projects", to: "/agents/projects", label: "Projects" },
];

export function AgentsTabs({
  tab,
  scope,
  ns,
  proposal,
}: {
  tab: AgentsTab;
  /** `?in=` from a project's "See its agents" link (Sessions tab). */
  scope?: string;
  /** `?ns=` (Projects tab). */
  ns?: string;
  /** `?proposal=` (Roles tab), the handover card to scroll to and highlight. */
  proposal?: string;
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
      <nav
        aria-label="Agents sections"
        className="flex flex-wrap gap-x-[var(--oa-space-1)] gap-y-0 shadow-[inset_0_-1px_0_var(--color-border)]"
      >
        {TABS.map((t) => (
          <AppLink
            key={t.id}
            href={t.to}
            className={TAB}
            aria-current={tab === t.id ? "page" : undefined}
          >
            {t.label}
          </AppLink>
        ))}
      </nav>
      {tab === "sessions" && <Roster scope={scope} />}
      {tab === "roles" && <RolesTab proposal={proposal} />}
      {tab === "projects" && <Projects base="/agents/projects" ns={ns} />}
    </div>
  );
}
