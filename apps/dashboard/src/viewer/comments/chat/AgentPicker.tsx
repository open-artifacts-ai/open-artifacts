import type { BusAgent, BusRole } from "@oa/shared";
import { Button } from "@oa/ui/shadcn";
import { useState } from "react";
import {
  useBusAgents,
  useBusRoles,
  usePatchArtifact,
} from "../../../api/queries";

/** First entry per id, so one agent or role is never offered twice. */
function uniqueById<T extends { id: string }>(items: T[] | undefined): T[] {
  const seen = new Set<string>();
  return (items ?? []).filter((item) => {
    if (seen.has(item.id)) return false;
    seen.add(item.id);
    return true;
  });
}

/** Whether a role's current holder is linked to Open Artifacts (#3861). */
function isRoleHolderLinked(
  role: BusRole,
  agentsById: Map<string, BusAgent>,
): boolean {
  if (role.holderLinked !== undefined) return role.holderLinked;
  if (role.agentId && agentsById.has(role.agentId))
    return Boolean(agentsById.get(role.agentId)?.linked);
  return false;
}

export function AgentPicker({
  id,
  onSaved,
}: {
  id: string;
  onSaved: () => void;
}) {
  const agents = useBusAgents();
  const roles = useBusRoles();
  const patch = usePatchArtifact(id);
  const [selected, setSelected] = useState("");
  const error = patch.error ?? agents.error ?? roles.error;
  if ((agents.isPending || roles.isPending) && !error)
    return <p role="status">Loading agents…</p>;
  const agentsById = new Map(
    (agents.data?.agents ?? []).map((agent) => [agent.id, agent]),
  );
  return (
    <form
      className="flex flex-col items-start gap-2"
      onSubmit={(event) => {
        event.preventDefault();
        if (selected && !patch.isPending)
          patch.mutate({ chatAgent: selected }, { onSuccess: onSaved });
      }}
    >
      <label className="flex w-full flex-col gap-1">
        Who answers this page?
        <select
          className="w-full rounded-md border bg-background p-2"
          value={selected}
          onChange={(event) => setSelected(event.target.value)}
        >
          <option value="">Choose an agent or role</option>
          <optgroup label="Roles">
            {uniqueById(
              // Auto-name roles mirror a live session (it is listed under
              // Agents) and outlive it; vacant, away, and unlinked roles cannot answer.
              roles.data?.roles.filter(
                (role) =>
                  !role.autoName &&
                  !role.vacant &&
                  !role.awayHolder &&
                  isRoleHolderLinked(role, agentsById),
              ),
            ).map((role) => (
              <option key={role.id} value={`role:${role.id}`}>
                {role.name} ({role.namespace})
              </option>
            ))}
          </optgroup>
          <optgroup label="Agents">
            {uniqueById(
              agents.data?.agents.filter(
                (agent) => agent.linked && agent.state === "live",
              ),
            ).map((agent) => (
              <option key={agent.id} value={agent.id}>
                {agent.name} ({agent.namespace})
              </option>
            ))}
          </optgroup>
        </select>
      </label>
      {Boolean(error) && (
        <p role="alert">
          {error instanceof Error
            ? error.message
            : "Could not load or save the agent."}
        </p>
      )}
      <Button size="sm" disabled={!selected || patch.isPending}>
        Save agent
      </Button>
    </form>
  );
}
