import { Button } from "@oa/ui/shadcn";
import { useState } from "react";
import {
  useBusAgents,
  useBusRoles,
  usePatchArtifact,
} from "../../../api/queries";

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
            {roles.data?.roles.map((role) => (
              <option key={role.id} value={`role:${role.id}`}>
                {role.name} ({role.namespace})
              </option>
            ))}
          </optgroup>
          <optgroup label="Agents">
            {agents.data?.agents
              .filter((agent) => agent.linked)
              .map((agent) => (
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
