import type { BusAgent, BusRole } from "@oa/shared";
import { AppMark, appName } from "./AgentApp";
import { roleHolderLabel, shortMachine } from "./format";

export function RoleHolder({
  role,
  agent,
}: {
  role?: BusRole;
  agent?: BusAgent;
}) {
  const kind = agent?.kind ?? role?.kind ?? role?.awayKind;
  const product = agent?.product ?? role?.product;
  const machine =
    agent?.machineLabel ?? role?.machineLabel ?? role?.awayMachine;
  return (
    <span className="inline-flex min-w-0 flex-wrap items-center gap-[6px]">
      {kind && (
        <AppMark
          kind={kind}
          product={product}
          name={appName({ kind, product })}
        />
      )}
      <span className="break-all font-medium">
        {roleHolderLabel(role, agent)}
      </span>
      {machine && (
        <span className="break-all text-muted-foreground">
          · {shortMachine(machine)}
        </span>
      )}
    </span>
  );
}

export function holderOption(agent: BusAgent, roles: BusRole[]) {
  const role = roles.find((r) => r.agentId === agent.id && !r.autoName);
  const holds = role ? ` · holds ${role.name}` : "";
  return {
    value: agent.id,
    label: `${roleHolderLabel(role, agent)} on ${shortMachine(agent.machineLabel)}${holds}`,
    content: (
      <>
        <RoleHolder agent={agent} role={role} />
        {holds}
      </>
    ),
  };
}
