import { isMemoryResource } from "@oa/shared";
import { useSyncExternalStore } from "react";
import { useOAuthClients } from "../api/queries";
import { useFlag, useMePassiveQuery } from "../api/useFlag";
import { canConnectAgents } from "./AgentSetupCard";

/** Match the Memory dialog's eligibility, including installs without an MCP URL.
 * A failed /me refresh must not offer setup using a cached permission. */
export function useMemorySetup() {
  const enabled = useFlag("memory.enabled");
  const me = useMePassiveQuery();
  return enabled &&
    me.isSuccess &&
    me.data.instance.mcpUrl &&
    canConnectAgents(me.data)
    ? me.data
    : null;
}

/** Don't show the wrong step or a suggestion from an old grant list while
 * the first refresh is in flight. Subsequent polls leave the UI in place. */
export function useMemoryGrantState(enabled = true) {
  const clients = useOAuthClients(enabled, { watchForMemory: true });
  if (
    !enabled ||
    !clients.isSuccess ||
    (clients.isFetching && !clients.isFetchedAfterMount)
  )
    return null;
  if (clients.data.some((grant) => isMemoryResource(grant.resource)))
    return "memory";
  return clients.data.length ? "main" : "none";
}

function subscribeReady(notify: () => void) {
  window.addEventListener("oa-desktop-ready", notify);
  return () => window.removeEventListener("oa-desktop-ready", notify);
}

/** Desktop can install its bridge after the dashboard has mounted. */
export function useInDesktop() {
  return useSyncExternalStore(
    subscribeReady,
    () => !!window.oaDesktop?.isDesktop,
  );
}
