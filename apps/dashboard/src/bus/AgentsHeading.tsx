import { useDesktopWorkspace } from "../layout/DesktopWorkspace";
import { toast } from "../layout/toast";
import { muted } from "../settings/ui";

export function AgentsHeading() {
  const { bridge } = useDesktopWorkspace();
  return (
    <div className="agentheading">
      <div className="grid min-w-0 gap-[2px]">
        <h1 className="m-0 text-[length:var(--oa-text-xl)] font-semibold">
          Agents
        </h1>
        <p className={`m-0 ${muted}`}>
          Your agents on every machine. Only you see this page.
        </p>
      </div>
      {bridge && (
        <button
          type="button"
          className="go-apps"
          onClick={() =>
            void bridge
              .openAgentsPanel()
              .catch(() =>
                toast({ title: "Desktop action failed", tone: "danger" }),
              )
          }
        >
          Connect AI apps
        </button>
      )}
    </div>
  );
}
