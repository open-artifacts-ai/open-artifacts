import type { BusAgent, CommentThread } from "@oa/shared";

const ROLE_KEY_RE = /^role:([1-9A-HJ-NP-Za-km-z]{16}):[0-9a-f]{32}$/;

function roleIdOf(key: string): string | undefined {
  return ROLE_KEY_RE.exec(key)?.[1];
}

export type ThreadAgentActivity = {
  key: string;
  name: string;
  label?: string;
};

/**
 * #3999: returns the viewer's own live `working` bus agents that were
 * `@`-mentioned in an open thread and have not yet replied after that mention.
 *
 * `busAgents` comes from the caller-scoped `GET R.busAgents` query (the
 * viewer's own bus only), and ownership checks prevent cross-matching another
 * member's agent with the same display name.
 */
export function workingAgentsInThread(
  thread: CommentThread,
  busAgents: readonly BusAgent[],
  viewerName?: string | null,
): ThreadAgentActivity[] {
  if (thread.status !== "open" || busAgents.length === 0) return [];
  const working = busAgents.filter(
    (a) => a.state === "live" && a.status === "working",
  );
  if (working.length === 0) return [];

  const threadAgents = new Map((thread.agents ?? []).map((a) => [a.key, a]));
  const lastMention = new Map<
    string,
    {
      index: number;
      key: string;
      name: string;
      ownerFor?: string;
    }
  >();

  thread.comments.forEach((c, index) => {
    for (const m of c.mentions ?? []) {
      const ta = threadAgents.get(m.key);
      if (ta?.removed) continue;
      lastMention.set(m.key, {
        index,
        key: m.key,
        name: m.name,
        ownerFor: m.for ?? ta?.for,
      });
    }
  });

  if (lastMention.size === 0) return [];

  const normViewer = viewerName?.trim().toLowerCase() ?? null;
  const out: ThreadAgentActivity[] = [];

  for (const mention of lastMention.values()) {
    const ta = threadAgents.get(mention.key);
    const roleId = roleIdOf(mention.key);
    let bus: BusAgent | undefined;

    if (roleId) {
      bus = working.find((a) => a.roleId === roleId);
    } else {
      const confirmedOwn =
        ta?.canMute === true ||
        ta?.machine !== undefined ||
        (mention.ownerFor
          ? normViewer !== null &&
            mention.ownerFor.trim().toLowerCase() === normViewer
          : true);
      if (!confirmedOwn) continue;
      const targetName = mention.name.trim().toLowerCase();
      const targetSession = ta?.session?.trim().toLowerCase();
      bus = working.find(
        (a) =>
          a.name.trim().toLowerCase() === targetName ||
          (a.role !== undefined &&
            a.role.trim().toLowerCase() === targetName) ||
          (targetSession !== undefined &&
            a.name.trim().toLowerCase() === targetSession),
      );
    }

    if (!bus) continue;

    // Clear once this agent has replied after the latest mention in this thread.
    const names = new Set(
      [mention.name, ta?.name, ta?.session, bus.name, bus.role]
        .filter((s): s is string => typeof s === "string" && s.trim() !== "")
        .map((s) => s.trim().toLowerCase()),
    );
    const repliedAfter = thread.comments.some(
      (c, idx) =>
        idx > mention.index &&
        c.author.kind === "agent" &&
        names.has(c.author.name.trim().toLowerCase()),
    );
    if (repliedAfter) continue;

    const label = bus.statusLabel?.trim() || undefined;
    out.push({
      key: mention.key,
      name: mention.name,
      ...(label ? { label } : {}),
    });
  }

  return out;
}

/**
 * #3999: subtle live status row at the bottom of an open thread while an
 * `@`-mentioned agent of the viewer is actively `working` on the bus.
 */
export function ThreadAgentActivityRow({
  activities,
  indented = true,
}: {
  activities: readonly ThreadAgentActivity[];
  indented?: boolean;
}) {
  if (activities.length === 0) return null;
  return (
    <div
      data-thread-agent-activity=""
      aria-live="polite"
      className={`flex flex-col gap-1 ${indented ? "pl-8" : ""} text-[length:var(--oa-text-xs)] leading-[1.4] text-muted-foreground`}
    >
      {activities.map((a) => (
        <div
          key={a.key}
          data-working-agent={a.key}
          className="flex min-w-0 items-center gap-1.5"
        >
          <span
            aria-hidden="true"
            className="size-1.5 shrink-0 animate-pulse rounded-full bg-[var(--oa-accent)] motion-reduce:animate-none"
          />
          <span className="min-w-0 truncate">
            <span className="font-medium text-foreground">{a.name}</span>
            {" · working"}
            {a.label ? `: "${a.label}"` : ""}
          </span>
        </div>
      ))}
    </div>
  );
}
