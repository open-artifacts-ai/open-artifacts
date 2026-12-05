// #3533 slice 2: the agent details side panel. Clicking a row shows the app,
// machine, folder, project, start time, role and status here (mockup
// tajqieSRhov2WcKy, screen 1). Details only: the mockup's Message, Rename and
// Stop are out of this slice by Leo's pick ("drop", 2026-12-04, ask thread
// Zttzn6fdwi9c12nU) until the bus has routes to a session's process.
import { Button } from "@oa/ui/shadcn";
import { useFlag } from "../api/useFlag";
import { muted } from "../settings/ui";
import { AppMark, MachineIcon } from "./AgentApp";
import type { AgentRow, PanelInfo } from "./agentRows";
import { BusLink } from "./nav";
import { StatusBadge } from "./ui";

const DT = "text-muted-foreground";
const DD = "m-0 min-w-0 [overflow-wrap:anywhere]";

function Row({
  label,
  children,
}: {
  label: string;
  children: React.ReactNode;
}) {
  return (
    <>
      <dt className={DT}>{label}</dt>
      <dd className={DD}>{children}</dd>
    </>
  );
}

/** One agent's details, or (with no row) the panel's resting state. */
export function AgentPanel({
  row,
  info,
  onClose,
}: {
  row: AgentRow | null;
  info: PanelInfo | null;
  onClose: () => void;
}) {
  const consolidated = useFlag("agents.consolidated_view");
  if (!row || !info)
    return (
      <aside aria-label="Agent details" className="grid min-w-0 content-start">
        <p className={`m-0 ${muted}`}>Pick an agent to see its details.</p>
      </aside>
    );
  return (
    <aside
      aria-label="Agent details"
      className="grid min-w-0 content-start gap-[var(--oa-space-3)] rounded-lg border bg-card p-[var(--oa-space-4)] min-[768px]:rounded-none min-[768px]:border-0 min-[768px]:bg-transparent min-[768px]:p-0"
    >
      <div className="flex min-w-0 items-start gap-[var(--oa-space-2)]">
        <h2 className="m-0 flex min-w-0 items-center gap-[8px] text-[length:var(--oa-text-md)] font-semibold">
          <AppMark
            product={row.agent.product}
            kind={row.agent.kind}
            name={info.app}
            className="size-[18px]"
          />
          <span className="truncate">{info.label}</span>
        </h2>
        <Button
          variant="ghost"
          size="sm"
          aria-label="Close the agent details"
          className="ms-auto h-[26px] flex-none px-[6px] text-[length:var(--oa-text-md)] text-muted-foreground"
          onClick={onClose}
        >
          <span aria-hidden="true">×</span>
        </Button>
      </div>
      <div>
        <StatusBadge status={info.status.status} text={info.status.text} />
        {info.status.title && (
          <p className={`m-0 mt-[6px] ${muted}`}>{info.status.title}</p>
        )}
      </div>
      <dl className="m-0 grid grid-cols-[84px_minmax(0,1fr)] gap-x-[10px] gap-y-[9px] text-[length:var(--oa-text-sm)]">
        <Row label="App">{info.app}</Row>
        <Row label="Machine">
          <span className="inline-flex min-w-0 items-center gap-[5px]">
            <MachineIcon machine={info.machine} />
            <span className="truncate">{info.machine}</span>
          </span>
          {/* #3533 option C: the short name is the label, and the bus's full
              host sits under it, so a tailnet name is one quiet line. */}
          {info.machineFull !== info.machine && (
            <span className={`block text-[length:var(--oa-text-xs)] ${muted}`}>
              {info.machineFull}
            </span>
          )}
        </Row>
        <Row label="Folder">
          <span
            className={
              info.folderIsPath
                ? "font-mono text-[length:var(--oa-text-xs)]"
                : ""
            }
          >
            {info.folder}
          </span>
          {/* #3533 option C: the short folder is the label; the path the bus
              records sits under it, so a repository is one quiet line. */}
          {info.folderFull !== info.folder && (
            <span
              className={`block font-mono text-[length:var(--oa-text-xs)] ${muted}`}
            >
              {info.folderFull}
            </span>
          )}
        </Row>
        <Row label="Project">{info.project}</Row>
        <Row label="Started">{info.started || "—"}</Row>
        {info.says && (
          <Row label="Says">
            <span title={`${info.says} (reported by the agent)`}>
              {info.says}
            </span>
          </Row>
        )}
        <Row label="Role">
          {info.role ? (
            <span className="rounded-sm bg-secondary px-[6px] py-[1px] text-[length:var(--oa-text-xs)] font-medium">
              {info.role}
            </span>
          ) : (
            <>
              <span className={muted}>None. </span>
              <BusLink
                to={consolidated ? "/agents/roles" : "/settings/agents"}
                hash={consolidated ? undefined : "roles"}
                className="underline underline-offset-2"
              >
                Give a role
              </BusLink>
            </>
          )}
        </Row>
      </dl>
      <p className={`m-0 ${muted}`}>
        {info.app} runs {info.appAgents}{" "}
        {info.appAgents === 1 ? "agent" : "agents"} now.{" "}
        <BusLink
          to={consolidated ? "/settings/connections" : "/settings/agents"}
          hash={consolidated ? undefined : "apps"}
          className="underline underline-offset-2"
        >
          See the app
        </BusLink>
      </p>
    </aside>
  );
}
