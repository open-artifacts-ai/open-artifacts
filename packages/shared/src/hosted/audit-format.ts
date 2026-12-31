// #2458: single source of truth for audit log activity categories, plain-English
// sentences, actor/"how" lines, and CSV export formatting. Shared between the
// server (GET /api/v1/audit/export?format=csv) and dashboard (/settings/audit)
// so exported CSV rows match the screen word for word.

import { isReleasedAddress } from "../released.js";
import {
  type AuditAction,
  AuditActionSchema,
  type AuditCategory,
  type AuditEvent,
} from "./directory.js";

/** Verbatim labels for the 9 activity filter categories (#2458). */
export const AUDIT_CATEGORY_LABELS: Record<AuditCategory, string> = {
  logins: "Logins",
  members: "Members and roles",
  sharing: "Sharing and visibility",
  pages: "Pages",
  spaces: "Spaces",
  agents: "Agents and machines",
  directory: "Directory",
  security: "Security",
  plan: "Plan",
};

/** Exhaustive map from every AuditAction to its activity category. */
export const AUDIT_ACTION_CATEGORY: Record<AuditAction, AuditCategory> = {
  // Logins
  "auth.signin": "logins",
  "auth.method_removed": "logins",
  "auth.broker_check": "logins",

  // Members and roles
  "invite.create": "members",
  "invite.accept": "members",
  "user.role": "members",
  "user.status": "members",
  "user.sync_managed": "members",
  "user.readmitted_by_sync": "members",
  "user.revive_blocked": "members",
  "user.erased": "members",
  "identity.reset": "members",
  "restricted.set": "members",
  "restricted.remove": "members",

  // Sharing and visibility
  "artifact.share": "sharing",
  "artifact.unshare": "sharing",
  "artifact.visibility": "sharing",

  // Pages
  "artifact.move": "pages",
  "artifact.transfer": "pages",
  "artifact.delete": "pages",
  "artifact.undelete": "pages",
  "artifact.purge": "pages",
  "artifact.agent_relinked": "pages",
  "folder.make": "pages",
  "folder.rename": "pages",
  "folder.move": "pages",
  "memory.always_on_change": "pages",
  "folder.merge": "pages",
  "folder.merge_undo": "pages",
  "folder.share": "sharing",
  "folder.unshare": "sharing",
  "folder.trash": "pages",
  "folder.restore": "pages",
  "folder.purge": "pages",

  // Spaces
  "space.create": "spaces",
  "space.update": "spaces",
  "space.public_links": "spaces",
  "space.delete": "spaces",
  "space.member.add": "spaces",
  "space.member.remove": "spaces",
  "space.member.role": "spaces",
  "space.admin_self_add": "spaces",
  "mapping.set": "spaces",
  "mapping.remove": "spaces",

  // Agents and machines
  "agent.grant": "agents",
  "agent.revoke": "agents",
  "agent.disable": "agents",
  "agent.enable": "agents",
  "machine.approve": "agents",
  "machine.revoke": "agents",
  "bus.run_version.set": "agents",
  "bus.updates_paused.set": "agents",
  "bus.install_now": "agents",
  "bus.role.proposed": "agents",
  "bus.role.confirmed": "agents",
  "bus.role.refused": "agents",
  "bus.role.expired": "agents",
  "bus.role.moved": "agents",
  "bus.reach.proposed": "agents",
  "bus.reach.confirmed": "agents",
  "bus.reach.refused": "agents",
  "bus.reach.expired": "agents",
  "agent_ask.held": "agents",
  "agent_ask.allow": "agents",
  "agent_ask.not_now": "agents",
  "agent_listens.add": "agents",
  "agent_listens.remove": "agents",
  "agent_listens.shorten": "agents",
  "agent_requests.switch": "agents",
  "ask.approve": "agents",
  "ask.withdraw": "agents",
  "ask.replace": "agents",

  // Directory
  "directory.connect": "directory",
  "directory.disconnect": "directory",
  "directory.sync": "directory",
  "directory.sync.failed": "directory",
  "directory.stale": "directory",
  "directory.sweep.held": "directory",
  "directory.sweep.confirmed": "directory",
  "directory.sweep.snoozed": "directory",
  "directory.sweep.unsnoozed": "directory",
  "directory.break_glass": "directory",
  "settings.space_manager_mappings": "directory",

  // Security
  "token.create": "security",
  "token.revoke": "security",
  "passkey.add": "security",
  "passkey.remove": "security",
  "passkey.remove_cancel": "security",
  "passkey.settings": "security",
  "audit.export": "security",
  "site.upsert": "security",
  "site.delete": "security",
  "settings.change": "security",
  "settings.early_access_updated": "security",
  "settings.memory_always_on_limit_updated": "security",
  "features.change": "security",

  // Plan
  "plan.change": "plan",
  "plan.payment_failed": "plan",
  "plan.cancel": "plan",
  "plan.lapse": "plan",

  // GitHub
  "github.app.connect": "security",
  "github.app.disconnect": "security",
  "github.app.verify": "security",
  "github.repo.save": "security",
  "github.repo.delete": "security",
  "github.repo.access": "security",
  "github.grant": "security",
  "github.read": "agents",

  // Bring your own model key (#5711)
  "ai.byok.save": "security",
  "ai.byok.remove": "security",

  // Support access and read-only impersonation (open-artifacts-cloud#1132)
  "support_access.grant": "security",
  "support_access.revoke": "security",
  "support_access.impersonate_start": "security",
  "support_access.impersonate_end": "security",
};

/** Every AuditAction belonging to `category` (for server SQL IN clauses). */
export function auditActionsForCategory(
  category: AuditCategory,
): AuditAction[] {
  return AuditActionSchema.options.filter(
    (a) => AUDIT_ACTION_CATEGORY[a] === category,
  );
}

// ---------------------------------------------------------------- helpers

const str = (v: unknown): string | null =>
  typeof v === "string" && v.trim().length > 0 ? v.trim() : null;

const num = (v: unknown): number | null =>
  typeof v === "number" && Number.isFinite(v) ? v : null;

const bool = (v: unknown): boolean | null =>
  typeof v === "boolean" ? v : null;

const aRole = (role: string | null): string => {
  if (!role) return "a member";
  const r = role.toLowerCase();
  const article = /^[aeiou]/.test(r) ? "an" : "a";
  return `${article} ${r}`;
};

const TIER_NAMES: Record<string, string> = {
  free: "Free",
  solo: "Solo",
  trial: "Team trial",
  team: "Team",
  business: "Business",
};
const tierLabel = (raw: string | null): string | null =>
  raw ? (TIER_NAMES[raw.toLowerCase()] ?? raw) : null;

const byokProviderLabel = (e: AuditEvent): string =>
  ({ openai: "OpenAI", anthropic: "Anthropic", openrouter: "OpenRouter" })[
    str(e.detail?.provider) ?? ""
  ] ?? "custom";

const refOf = (e: AuditEvent, key: string): string | null =>
  str(e.display?.refs?.[key]);

const pageTitle = (e: AuditEvent): string | null =>
  (e.target.type === "artifact" ? str(e.display?.targetName) : null) ??
  refOf(e, "artifact");

const pageName = (e: AuditEvent): string => pageTitle(e) ?? "a page";

const spaceName = (e: AuditEvent): string =>
  (e.target.type === "space" ? str(e.display?.targetName) : null) ??
  str(e.display?.spaceName) ??
  refOf(e, "space") ??
  "a space";

const safeDisplayText = (v: string | null): string | null =>
  v && !v.includes("@") && !isReleasedAddress(v) ? v : null;

const resolvedGroupLabel = (e: AuditEvent): string | null =>
  safeDisplayText(str(e.detail?.groupName)) ??
  safeDisplayText(
    e.target.type === "group" || e.target.type === "mapping"
      ? str(e.display?.targetName)
      : null,
  ) ??
  safeDisplayText(refOf(e, "group"));

const groupName = (e: AuditEvent): string => {
  const resolved = resolvedGroupLabel(e);
  return resolved ? `"${resolved}"` : "a Google group";
};

const targetPerson = (
  e: AuditEvent,
  fallback = "a person",
  includeRemoved = true,
): string => {
  if (e.display?.targetErased) return "an erased person";
  const name = safeDisplayText(str(e.display?.targetName));
  if (!name) return fallback;
  return includeRemoved && e.display?.targetRemoved
    ? `${name} (removed)`
    : name;
};

const possessive = (name: string): string =>
  name.endsWith("s") ? `${name}'` : `${name}'s`;

const ASK_ACTION_LABELS: Record<string, string> = {
  merge: "a merge",
  deploy: "a deploy",
  delete: "a deletion",
  share: "a share",
  public: "making a page public",
  command: "a command",
};

const BROWSER_NO_CRED_ACTIONS = new Set<AuditAction>([
  "auth.signin",
  "invite.accept",
  "machine.approve",
]);

// ---------------------------------------------------------------- actor / how

/** Plain display label for the actor column ("who" in CSV); never leaks an email or its local part. */
export function formatAuditActor(e: AuditEvent): string {
  if (e.actor.kind === "sync") return "Directory sync";
  if (e.actor.kind === "system") return "System";
  if (e.display?.actorErased) return "An erased person";
  const name = safeDisplayText(str(e.display?.actorName));
  if (name) {
    return e.display?.actorRemoved ? `${name} (removed)` : name;
  }
  const email = str(e.actor.email);
  if (email && isReleasedAddress(email)) return "An erased person";
  return e.display?.actorRemoved ? "A person (removed)" : "A person";
}

/** Secondary "how" line under the actor ("through" in CSV). */
export function formatAuditHow(e: AuditEvent): string {
  if (e.actor.kind === "sync" || e.actor.kind === "system") return "";
  const cred = e.actor.cred;
  if (cred?.kind === "oauth_grant") {
    const agent = str(e.display?.credLabel) ?? str(e.display?.credClient);
    return agent ? `through their agent ${agent}` : "through an agent";
  }
  if (cred?.kind === "gateway_grant") return "through an agent (MCP gateway)";
  if (cred?.kind === "pat") {
    const label = str(e.display?.credLabel);
    return label ? `through token ${label}` : "through a token";
  }
  if (cred?.kind === "machine") {
    const label = str(e.display?.credLabel);
    return label ? `through machine ${label}` : "through a machine";
  }
  if (cred?.kind === "session") {
    if (e.action === "ask.approve" && e.detail?.passkey === true)
      return "in the browser · passkey";
    return "in the browser";
  }
  if (cred?.kind === "system") return "System";
  if (BROWSER_NO_CRED_ACTIONS.has(e.action)) return "in the browser";
  return "";
}

/** "Done by" value in the expanded row detail panel. */
export function formatAuditDoneBy(e: AuditEvent): string {
  if (e.actor.kind === "sync") return "Directory sync";
  if (e.actor.kind === "system") return "System";
  const actor = formatAuditActor(e);
  const cred = e.actor.cred;
  if (cred?.kind === "oauth_grant") {
    const label = str(e.display?.credLabel);
    const client = str(e.display?.credClient);
    if (label && client && label !== client)
      return `${label}, an agent of ${actor}, on ${client}`;
    if (label || client) return `${label ?? client}, an agent of ${actor}`;
    return `An agent of ${actor}`;
  }
  if (cred?.kind === "gateway_grant")
    return `An agent of ${actor}, through the MCP gateway`;
  if (cred?.kind === "pat") {
    const label = str(e.display?.credLabel);
    return label
      ? `${actor}, through token ${label}`
      : `${actor}, through a personal access token`;
  }
  if (cred?.kind === "machine") {
    const label = str(e.display?.credLabel);
    return label
      ? `${actor}, through machine ${label}`
      : `${actor}, through a machine key`;
  }
  if (cred?.kind === "session" || BROWSER_NO_CRED_ACTIONS.has(e.action)) {
    if (e.action === "ask.approve" && e.detail?.passkey === true)
      return `${actor}, in the browser with their passkey`;
    return `${actor}, in the browser`;
  }
  if (cred?.kind === "system") return `${actor} (System)`;
  return actor;
}

/** "page or person" value for CSV and quick display (never raw IDs). */
export function formatAuditTarget(e: AuditEvent): string {
  switch (e.target.type) {
    case "artifact":
      return str(e.display?.targetName) ?? "";
    case "space":
      return str(e.display?.targetName) ?? str(e.display?.spaceName) ?? "";
    case "user":
    case "invite": {
      if (e.display?.targetErased) return "an erased person";
      const nm = safeDisplayText(str(e.display?.targetName));
      if (!nm) return "";
      return e.display?.targetRemoved ? `${nm} (removed)` : nm;
    }
    case "ask":
      return refOf(e, "artifact") ?? "";
    case "group":
    case "mapping":
      return resolvedGroupLabel(e) ?? "";
    case "bus_machine":
      return str(e.detail?.label) ?? str(e.display?.targetName) ?? "";
    case "token":
      return str(e.detail?.label) ?? str(e.display?.targetName) ?? "";
    case "agent_grant":
      return str(e.detail?.clientName) ?? str(e.display?.targetName) ?? "";
    case "github_app":
      return str(e.detail?.slug) ?? "GitHub App";
    case "github_repo":
      return str(e.detail?.repo) ?? "GitHub repository";
    default:
      return refOf(e, "artifact") ?? str(e.display?.spaceName) ?? "";
  }
}

const actorFirstPossessive = (e: AuditEvent): string => {
  if (e.actor.kind !== "user" || e.display?.actorErased) return "their";
  const name = safeDisplayText(str(e.display?.actorName));
  if (!name || name.startsWith("Invited member")) return "their";
  const first = name.split(/\s+/)[0] ?? name;
  return possessive(first);
};

// ---------------------------------------------------------------- sentences

/**
 * Exhaustive action-to-sentence table (all 81 actions in AuditActionSchema).
 * Past tense, starting with a verb (or plain event), naming the page/space/person,
 * never raw IDs, never emails except a share target the actor typed, never page contents.
 */
export const AUDIT_SENTENCE_FORMATTERS: Record<
  AuditAction,
  (e: AuditEvent) => string
> = {
  // Logins
  "auth.signin": (e) => {
    const provider = str(e.detail?.provider);
    if (provider === "google") return "Signed in with Google";
    if (provider === "code") return "Signed in with an email code";
    if (provider === "access") return "Signed in with Cloudflare Access";
    return "Signed in";
  },
  "auth.method_removed": (e) => {
    const provider = str(e.detail?.provider);
    const name =
      provider === "google"
        ? "Google"
        : provider === "microsoft"
          ? "Microsoft"
          : provider === "github"
            ? "GitHub"
            : provider === "apple"
              ? "Apple"
              : provider === "access"
                ? "Cloudflare Access"
                : null;
    return name
      ? `Removed the ${name} sign-in method`
      : "Removed a sign-in method";
  },
  "auth.broker_check": () =>
    "Checked the sign-in and directory broker connection",

  // Members and roles
  "invite.create": (e) => {
    const who = targetPerson(e, "an invited person");
    const role = aRole(str(e.detail?.role));
    return who.startsWith("Invited member")
      ? `${who} as ${role}`
      : `Invited ${who} as ${role}`;
  },
  "invite.accept": (e) => `Accepted an invite as ${aRole(str(e.detail?.role))}`,
  "user.role": (e) => {
    const from = str(e.detail?.from);
    const to = str(e.detail?.to);
    const who = targetPerson(e);
    if (from && to) return `Changed ${who} from ${from} to ${to}`;
    if (to) return `Changed ${possessive(who)} role to ${to}`;
    return `Changed ${possessive(who)} role`;
  },
  "user.status": (e) => {
    const status = str(e.detail?.status);
    const who = targetPerson(e, "a person", status !== "removed");
    const group =
      safeDisplayText(refOf(e, "group")) ??
      safeDisplayText(str(e.detail?.groupName));
    const hasGroupId = str(e.detail?.groupId) !== null;
    const cause = str(e.detail?.cause);
    if (status === "removed") {
      if (group)
        return `Removed ${who}: no longer in the Google group "${group}"`;
      if (hasGroupId) return `Removed ${who}: no longer in a Google group`;
      if (e.reason === "directory_delete")
        return `Removed ${who}: account deleted in Google Workspace`;
      if (cause === "last_share")
        return `Removed guest ${who} after their last share ended`;
      return `Removed ${who}`;
    }
    if (status === "suspended") {
      if (e.reason === "directory_suspend")
        return `Suspended ${who}: suspended in Google Workspace`;
      if (e.reason === "directory_new_id")
        return `Suspended ${who}: Google account changed`;
      if (e.reason === "directory_stale")
        return `Suspended ${who}: no longer in Google Workspace`;
      return `Suspended ${who}`;
    }
    if (status === "active") {
      if (e.reason === "directory_unsuspend")
        return `Restored ${who}: active again in Google Workspace`;
      if (e.reason === "sync_revive")
        return `Restored ${who} from Google Workspace`;
      if (cause === "share") return `Restored guest ${who} on a new share`;
      return `Restored ${who}`;
    }
    return `Updated account status for ${who}`;
  },
  "user.sync_managed": (e) =>
    `Couldn't remove ${targetPerson(e)}: managed by directory sync`,
  "user.readmitted_by_sync": (e) =>
    `Added ${targetPerson(e)} as a new account during Google directory sync`,
  "user.revive_blocked": (e) =>
    `Skipped restoring ${targetPerson(e)} during directory sync: another account holds the address`,
  "user.erased": () => "Erased a removed person's account",
  "identity.reset": (e) =>
    `Reset ${possessive(targetPerson(e))} Google sign-in link`,
  "restricted.set": (e) =>
    e.target.type === "group"
      ? `Restricted the Google group ${groupName(e)} to viewer-only access`
      : `Restricted ${targetPerson(e)} to viewer-only access`,
  "restricted.remove": (e) =>
    e.target.type === "group"
      ? `Lifted viewer-only restriction on the Google group ${groupName(e)}`
      : `Lifted viewer-only restriction on ${targetPerson(e)}`,

  // Sharing and visibility
  "artifact.share": (e) => {
    const page = pageName(e);
    const role = aRole(str(e.detail?.role) ?? "viewer");
    const grantee = refOf(e, "grantee") ?? str(e.detail?.email);
    return grantee
      ? `Shared ${page} with ${grantee} as ${role}`
      : `Shared ${page} as ${role}`;
  },
  "artifact.unshare": (e) => {
    const page = pageName(e);
    const grantee = refOf(e, "grantee") ?? str(e.detail?.email);
    return grantee
      ? `Stopped sharing ${page} with ${grantee}`
      : `Stopped sharing ${page}`;
  },
  "artifact.visibility": (e) => {
    const page = pageName(e);
    const to = str(e.detail?.to);
    if (to === "public") return `Made ${page} public`;
    if (to === "team") return `Made ${page} visible to the team`;
    if (to === "private") return `Made ${page} private`;
    return `Changed visibility of ${page}`;
  },

  // Pages
  "artifact.move": (e) => {
    const page = pageName(e);
    const dest = refOf(e, "to") ?? spaceName(e);
    const vis = e.detail?.visibility as { to?: unknown } | undefined;
    const suffix = vis?.to === "team" ? " and made it visible to the team" : "";
    return `Moved ${page} to ${dest}${suffix}`;
  },
  "artifact.transfer": (e) => {
    const dest = refOf(e, "to") ?? str(e.display?.spaceName) ?? "another owner";
    if (e.target.type === "user") {
      const moved = num(e.detail?.moved);
      const countText =
        moved !== null ? `${moved} ${moved === 1 ? "page" : "pages"}` : "pages";
      return `Transferred ${countText} from ${targetPerson(e)} to ${dest}`;
    }
    return `Transferred ${pageName(e)} to ${dest}`;
  },
  "artifact.delete": (e) => `Deleted ${pageName(e)} (in Trash for 30 days)`,
  "artifact.undelete": (e) => `Restored ${pageName(e)} from Trash`,
  "artifact.purge": (e) => {
    const title = pageTitle(e);
    return title
      ? `Permanently deleted ${title}`
      : "Permanently deleted a page from Trash";
  },
  "artifact.agent_relinked": (e) => {
    const agent = str(e.detail?.agent);
    return agent
      ? `Relinked ${pageName(e)} to ${agent}`
      : `Unlinked the agent from ${pageName(e)}`;
  },

  // Folders (#1499): names are not stored in the row, so the sentence says "a folder".
  "folder.make": () => "Made a folder",
  "folder.rename": () => "Renamed a folder",
  "folder.move": () => "Moved a folder",
  "memory.always_on_change": (e) =>
    e.detail?.to === "off"
      ? "Removed a memory from Always-on"
      : "Proposed a memory for Always-on",
  "folder.merge": () => "Merged a folder",
  "folder.merge_undo": () => "Undid a folder merge",
  "folder.share": (e) => {
    const role = str(e.detail?.role);
    return role ? `Shared a folder as ${role}` : "Shared a folder";
  },
  "folder.unshare": () => "Removed a person from a folder",
  "folder.trash": (e) => {
    const n = num(e.detail?.pages);
    return n === null
      ? "Moved a folder to Trash"
      : `Moved a folder and ${n} ${n === 1 ? "page" : "pages"} to Trash`;
  },
  "folder.restore": (e) => {
    const n = num(e.detail?.pages);
    return n === null
      ? "Restored a folder from Trash"
      : `Restored a folder and ${n} ${n === 1 ? "page" : "pages"} from Trash`;
  },
  "folder.purge": () => "Permanently deleted a folder from Trash",

  // Spaces
  "space.create": (e) => `Created the space ${spaceName(e)}`,
  "space.update": (e) => `Updated settings for the space ${spaceName(e)}`,
  "space.public_links": (e) => {
    const on = bool(e.detail?.publicLinks);
    if (on === true) return `Allowed public links in the space ${spaceName(e)}`;
    if (on === false)
      return `Turned off public links in the space ${spaceName(e)}`;
    return `Changed public links setting for the space ${spaceName(e)}`;
  },
  "space.delete": (e) => `Deleted the space ${spaceName(e)}`,
  "space.member.add": (e) =>
    `Added ${targetPerson(e)} to ${spaceName(e)} as ${aRole(str(e.detail?.role))}`,
  "space.member.remove": (e) =>
    `Removed ${targetPerson(e)} from ${spaceName(e)}`,
  "space.member.role": (e) => {
    const role = str(e.detail?.role);
    return role
      ? `Changed ${possessive(targetPerson(e))} role in ${spaceName(e)} to ${role}`
      : `Changed ${possessive(targetPerson(e))} role in ${spaceName(e)}`;
  },
  "space.admin_self_add": (e) =>
    `Joined ${spaceName(e)} as ${aRole(str(e.detail?.role) ?? "manager")} (admin access)`,
  "mapping.set": (e) => {
    const role = aRole(str(e.detail?.role));
    return e.detail?.scope === "org"
      ? `Mapped the Google group ${groupName(e)} to every space as ${role}`
      : `Mapped the Google group ${groupName(e)} to ${spaceName(e)} as ${role}`;
  },
  "mapping.remove": (e) =>
    e.detail?.scope === "org"
      ? `Removed the Google group ${groupName(e)} mapping from every space`
      : `Removed the Google group ${groupName(e)} mapping from ${spaceName(e)}`,

  // Agents and machines
  "agent.grant": (e) => {
    const client = str(e.detail?.clientName) ?? str(e.display?.targetName);
    return client ? `Connected the agent ${client}` : "Connected an agent";
  },
  "agent.revoke": (e) => {
    const client = str(e.detail?.clientName) ?? str(e.display?.targetName);
    return client ? `Revoked the agent ${client}` : "Revoked an agent";
  },
  "agent.disable": (e) => {
    const client = str(e.detail?.clientName) ?? str(e.display?.targetName);
    return client ? `Paused the agent ${client}` : "Paused an agent";
  },
  "agent.enable": (e) => {
    const client = str(e.detail?.clientName) ?? str(e.display?.targetName);
    return client ? `Re-enabled the agent ${client}` : "Re-enabled an agent";
  },
  "machine.approve": (e) => {
    const label = str(e.detail?.label) ?? str(e.display?.targetName);
    return label
      ? `Approved the machine ${label} to connect agents`
      : "Approved a machine to connect agents";
  },
  "machine.revoke": (e) => {
    const label = str(e.detail?.label) ?? str(e.display?.targetName);
    return label ? `Revoked the machine ${label}` : "Revoked a machine";
  },
  "bus.run_version.set": (e) => {
    const ver = str(e.detail?.version);
    if (!ver) return "Cleared the agent app version on machines";
    return e.detail?.stepBack === true
      ? `Set the agent app version on machines to ${ver} (step back)`
      : `Set the agent app version on machines to ${ver}`;
  },
  "bus.updates_paused.set": (e) =>
    bool(e.detail?.paused) === true
      ? "Paused automatic agent app updates on machines"
      : "Resumed automatic agent app updates on machines",
  "bus.install_now": (e) => {
    const label = str(e.detail?.label) ?? str(e.display?.targetName);
    return label
      ? `Started an immediate agent app update on ${label}`
      : "Started an immediate agent app update on machines";
  },
  "bus.role.proposed": (e) => {
    const role = refOf(e, "role");
    const agent = refOf(e, "agent");
    if (e.detail?.action === "clear") {
      return role
        ? `Proposed clearing the role ${role}`
        : "Proposed clearing a role";
    }
    if (role && agent) return `Proposed giving the role ${role} to ${agent}`;
    if (role) return `Proposed a role change for ${role}`;
    return "Proposed a role change";
  },
  "bus.role.confirmed": (e) => {
    const role = refOf(e, "role");
    const agent = refOf(e, "agent");
    if (e.detail?.action === "clear") {
      return role ? `Cleared the role ${role}` : "Cleared a role";
    }
    if (role && agent) return `Gave the role ${role} to ${agent}`;
    if (role) return `Confirmed a role change for ${role}`;
    return "Confirmed a role change";
  },
  "bus.role.refused": (e) => {
    const role = refOf(e, "role");
    const agent = refOf(e, "agent");
    if (role && agent) return `Refused giving the role ${role} to ${agent}`;
    if (role) return `Refused a role change for ${role}`;
    return "Refused a role change";
  },
  "bus.role.expired": (e) => {
    const role = refOf(e, "role");
    const subject = role
      ? `A pending role change for ${role}`
      : "A pending role change";
    return e.detail?.why === "credential_revoked"
      ? `${subject} expired after its credential was revoked`
      : `${subject} expired`;
  },
  "bus.role.moved": (e) => {
    const role = refOf(e, "role");
    const toAgent = refOf(e, "toAgent") ?? refOf(e, "agent");
    if (role && toAgent) return `Moved the role ${role} to ${toAgent}`;
    if (role) return `Moved the role ${role} to another agent`;
    return "Moved a role to another agent";
  },
  "bus.reach.proposed": (e) => {
    const role = refOf(e, "role");
    return role
      ? `Proposed access to another workspace's agents for ${role}`
      : "Proposed access to another workspace's agents";
  },
  "bus.reach.confirmed": (e) => {
    const role = refOf(e, "role");
    return role
      ? `Approved access to another workspace's agents for ${role}`
      : "Approved access to another workspace's agents";
  },
  "bus.reach.refused": (e) => {
    const role = refOf(e, "role");
    return role
      ? `Refused access to another workspace's agents for ${role}`
      : "Refused access to another workspace's agents";
  },
  "bus.reach.expired": (e) => {
    const role = refOf(e, "role");
    return role
      ? `A pending request for access to another workspace's agents for ${role} expired`
      : "A pending request for access to another workspace's agents expired";
  },
  "agent_ask.held": (e) =>
    `Held a request to ${possessive(targetPerson(e))} agent on ${pageName(e)}`,
  "agent_ask.allow": (e) =>
    `Allowed ${possessive(targetPerson(e))} request to their agent on ${pageName(e)}`,
  "agent_ask.not_now": (e) =>
    `Quieted requests from ${possessive(targetPerson(e))} agent on ${pageName(e)} for a day`,
  "agent_listens.add": (e) => {
    const who = targetPerson(e);
    const level = str(e.detail?.level);
    if (level === "page")
      return `Allowed agents to take ${possessive(who)} requests on ${pageName(e)}`;
    if (level === "space")
      return `Allowed agents to take ${possessive(who)} requests in ${spaceName(e)}`;
    return `Allowed agents to take ${possessive(who)} requests on all pages`;
  },
  "agent_listens.remove": (e) =>
    `Stopped agents from automatically taking ${possessive(targetPerson(e))} requests`,
  "agent_listens.shorten": (e) =>
    `Shortened how long agents take ${possessive(targetPerson(e))} requests`,
  "agent_requests.switch": (e) => {
    const whose = actorFirstPossessive(e);
    return bool(e.detail?.on) === false
      ? `Stopped teammates' agents from reaching ${whose} agents`
      : `Let teammates' agents reach ${whose} agents`;
  },
  "ask.approve": (e) => {
    const act = str(e.detail?.action);
    const what = act ? (ASK_ACTION_LABELS[act] ?? "an ask") : "an ask";
    return `Approved ${what} on ${pageName(e)}`;
  },
  "ask.withdraw": (e) => `Withdrew an ask on ${pageName(e)}`,
  "ask.replace": (e) => `Replaced an ask on ${pageName(e)}`,

  // Directory
  "directory.connect": (e) => {
    const outcome = str(e.detail?.outcome);
    if (outcome === "confirmed")
      return "Connected Google Workspace directory sync";
    if (outcome === "consented")
      return "Started connecting Google Workspace directory sync";
    if (outcome === "refused")
      return "Couldn't connect Google Workspace directory sync";
    if (outcome === "expired")
      return "An unconfirmed Google Workspace connection expired";
    if (outcome === "revoked")
      return "Revoked a previous Google Workspace token";
    if (outcome === "revoke_failed")
      return "Couldn't revoke a previous Google Workspace token";
    if (outcome === "revoke_skipped")
      return "Skipped revoking a Google Workspace token";
    return "Updated the Google Workspace directory connection";
  },
  "directory.disconnect": (e) => {
    const outcome = str(e.detail?.outcome);
    if (outcome === "cancelled")
      return "Cancelled a pending Google Workspace connection";
    if (outcome === "revoke_failed")
      return "Disconnected Google Workspace, but couldn't revoke the previous grant";
    if (outcome === "late_consent_kept")
      return "Kept a newer Google Workspace connection during disconnect";
    if (outcome === "revoke_late")
      return "Revoked a replaced Google Workspace token";
    return "Disconnected Google Workspace directory sync";
  },
  "directory.sync": (e) =>
    e.detail?.skipped === "restrict_admin"
      ? "Skipped restricting an admin during Google directory sync"
      : "Synced Google Workspace directory",
  "directory.sync.failed": (e) => {
    const state = str(e.detail?.state);
    if (state === "customer_mismatch")
      return "Google directory sync stopped: connected to a different Workspace";
    if (state === "auth_failed")
      return "Google directory sync didn't finish: connection revoked or expired";
    if (state === "scope_missing")
      return "Google directory sync didn't finish: required permission removed";
    return "Google directory sync didn't finish";
  },
  "directory.stale": () => "Marked Google directory sync as stale",
  "directory.sweep.held": (e) => {
    const grp = groupName(e);
    if (e.detail?.why === "unreadable")
      return `Held removals for the Google group ${grp}: group could not be read`;
    const n = num(e.detail?.wouldRemove);
    return n !== null
      ? `Held removals for the Google group ${grp} (would remove ${n})`
      : `Held removals for the Google group ${grp}`;
  },
  "directory.sweep.confirmed": (e) =>
    `Confirmed the held removal for the Google group ${groupName(e)}`,
  "directory.sweep.snoozed": (e) =>
    e.detail?.renewed === true
      ? `Renewed the snooze on the held removal for the Google group ${groupName(e)}`
      : `Snoozed the held removal for the Google group ${groupName(e)}`,
  "directory.sweep.unsnoozed": (e) => {
    const grp = groupName(e);
    const why = str(e.detail?.why);
    if (why === "owner_cancel")
      return `Cancelled the snooze on the held removal for the Google group ${grp}`;
    if (why === "expired")
      return `Ended the snooze on the held removal for the Google group ${grp} after 30 days`;
    if (why === "group_changed")
      return `Ended the snooze on the held removal for the Google group ${grp}: membership changed`;
    return `Ended the snooze on the held removal for the Google group ${grp}`;
  },
  "directory.break_glass": () =>
    "Used emergency owner access during a directory outage",
  "settings.space_manager_mappings": (e) =>
    bool(e.detail?.spaceManagerMappings) === false
      ? "Stopped space managers from mapping Google groups"
      : "Allowed space managers to map Google groups",

  // Security
  "token.create": (e) => {
    const label = str(e.detail?.label) ?? str(e.display?.targetName);
    return label
      ? `Created the personal access token ${label}`
      : "Created a personal access token";
  },
  "token.revoke": (e) => {
    const label = str(e.detail?.label) ?? str(e.display?.targetName);
    return label
      ? `Revoked the personal access token ${label}`
      : "Revoked a personal access token";
  },
  "passkey.add": () => "Added a passkey",
  "passkey.remove": (e) =>
    e.detail?.pending === true
      ? "Scheduled removal of a passkey (24-hour wait)"
      : "Removed a passkey",
  "passkey.remove_cancel": () => "Cancelled a scheduled passkey removal",
  "passkey.settings": () => "Updated passkey approval settings",
  "audit.export": (e) => {
    const rows = num(e.detail?.rows);
    return rows !== null
      ? `Exported the audit log (${rows} ${rows === 1 ? "row" : "rows"})`
      : "Exported the audit log";
  },
  "site.upsert": () => "Pointed a custom domain at an artifact",
  "site.delete": () => "Stopped serving a custom domain",
  "settings.change": (e) => {
    if (e.detail?.creditAssignment === true)
      return "Assigned prepaid AI credits";
    if (e.detail?.optoutRemoved === true)
      return "Removed an email opt-out for outside shares";
    if (e.detail?.loginDomains !== undefined)
      return "Updated company login settings";
    if (e.detail?.notificationPrefs !== undefined)
      return "Updated notification preferences";
    const changes = e.detail?.changes as
      | Record<string, { from?: unknown; to?: unknown }>
      | undefined;
    if (changes && typeof changes === "object") {
      const keys = Object.keys(changes);
      if (keys.length === 1) {
        const k = keys[0];
        if (k === "seatLimit" && num(changes.seatLimit?.to) !== null) {
          const from = num(changes.seatLimit?.from);
          const to = num(changes.seatLimit?.to);
          return from !== null
            ? `Changed the seat limit for people who join by themselves from ${from} to ${to}`
            : `Set the seat limit for people who join by themselves to ${to}`;
        }
        if (k === "outsideSharing") {
          return changes.outsideSharing?.to === false
            ? "Turned off sharing with people outside"
            : "Turned on sharing with people outside";
        }
        if (k === "name" && str(changes.name?.to)) {
          return `Renamed the workspace to ${str(changes.name?.to)}`;
        }
        if (k === "defaultVisibility" && str(changes.defaultVisibility?.to)) {
          return `Changed default page visibility to ${str(changes.defaultVisibility?.to)}`;
        }
      }
    }
    return "Changed workspace settings";
  },
  "features.change": () => "Changed enabled workspace features",
  "settings.early_access_updated": () => "Updated Early Access features",
  "settings.memory_always_on_limit_updated": (e) => {
    const to = num(e.detail?.to);
    return to !== null
      ? `Set the Always-on memory limit to ${to.toLocaleString("en-US")} characters`
      : "Reset the Always-on memory limit to the default";
  },

  // Plan
  "plan.change": (e) => {
    const from = tierLabel(str(e.detail?.from));
    const to = tierLabel(str(e.detail?.to));
    if (str(e.detail?.to) === "trial") return "Started the Team trial";
    if (from && to) return `Changed plan from ${from} to ${to}`;
    if (to) return `Changed plan to ${to}`;
    return "Changed the billing plan";
  },
  "plan.payment_failed": (e) => {
    const t = tierLabel(str(e.detail?.tier));
    return t
      ? `Recorded a failed payment on the ${t} plan`
      : "Recorded a failed plan payment";
  },
  "plan.cancel": (e) => {
    const t = tierLabel(str(e.detail?.tier));
    return t
      ? `Scheduled cancellation of the ${t} plan`
      : "Scheduled plan cancellation";
  },
  "plan.lapse": (e) => {
    const t = tierLabel(str(e.detail?.tier));
    return t
      ? `The ${t} plan ended: payment lapsed`
      : "The billing plan ended: payment lapsed";
  },

  // GitHub integration
  "github.app.connect": (e) => {
    const outcome = str(e.detail?.outcome);
    if (outcome === "refused") return "Couldn't connect GitHub App";
    if (outcome === "started") return "Started connecting GitHub App";
    const slug = safeDisplayText(str(e.detail?.slug));
    return slug ? `Connected GitHub App ${slug}` : "Connected GitHub App";
  },
  "github.app.disconnect": () => "Disconnected GitHub App",
  "github.app.verify": (e) =>
    e.detail?.permissionsOk === false
      ? "Disabled GitHub shared reads: writable App permissions found"
      : "Verified GitHub App read-only permissions",
  "github.repo.save": (e) => {
    const repo = safeDisplayText(str(e.detail?.repo));
    return repo
      ? `Updated GitHub repository ${repo}`
      : "Updated a GitHub repository";
  },
  "github.repo.delete": (e) => {
    const repo = safeDisplayText(str(e.detail?.repo));
    return repo
      ? `Disconnected GitHub repository ${repo}`
      : "Disconnected a GitHub repository";
  },
  "github.repo.access": (e) => {
    const repo = safeDisplayText(str(e.detail?.repo));
    return repo
      ? `Updated access list for GitHub repository ${repo}`
      : "Updated a GitHub repository access list";
  },
  "github.grant": (e) => {
    const enabled = e.detail?.githubReads === true;
    const label = safeDisplayText(
      str(e.detail?.label) ?? str(e.detail?.clientName),
    );
    const kind = e.target.type === "token" ? "token" : "agent grant";
    const target = label ? `${kind} ${label}` : kind;
    return enabled
      ? `Enabled GitHub repo reads for ${target}`
      : `Disabled GitHub repo reads for ${target}`;
  },
  "github.read": (e) => {
    const kind = str(e.detail?.kind);
    const what =
      kind === "pr"
        ? "a GitHub pull request"
        : kind === "checks" || kind === "checks_run"
          ? "GitHub checks"
          : kind === "releases"
            ? "GitHub releases"
            : kind === "tags"
              ? "GitHub tags"
              : kind === "file"
                ? "a GitHub file"
                : kind === "diff"
                  ? "a GitHub diff"
                  : "GitHub data";
    const repo = safeDisplayText(str(e.detail?.repo));
    return repo ? `Read ${what} in ${repo}` : `Read ${what}`;
  },
  "ai.byok.save": (e) => {
    const change = str(e.detail?.change);
    const provider = byokProviderLabel(e);
    if (change === "created") return `Added the ${provider} model key`;
    if (change === "rotated") return `Replaced the ${provider} model key`;
    return `Changed the ${provider} model key settings`;
  },
  "ai.byok.remove": (e) => `Removed the ${byokProviderLabel(e)} model key`,
  "support_access.grant": () => "Allowed one-time read-only support access",
  "support_access.revoke": () => "Revoked support access",
  "support_access.impersonate_start": (e) => {
    const who = targetPerson(e);
    const reason = safeDisplayText(str(e.detail?.supportReason));
    return reason
      ? `Support started read-only viewing as ${who} (${reason})`
      : `Support started read-only viewing as ${who}`;
  },
  "support_access.impersonate_end": (e) => {
    const who = targetPerson(e);
    const endedBy = str(e.detail?.endedBy);
    if (endedBy === "user") return `Ended read-only support viewing for ${who}`;
    return `Support ended read-only viewing as ${who}`;
  },
};

/** One plain sentence for an audit event, identical on screen and in CSV. */
export function formatAuditSentence(e: AuditEvent): string {
  return AUDIT_SENTENCE_FORMATTERS[e.action](e);
}

// ---------------------------------------------------------------- UTC & CSV

const pad2 = (n: number) => String(n).padStart(2, "0");

/** Exact UTC timestamp as shown in row details and CSV: "2026-11-13 13:40:12 UTC". */
export function formatAuditUtc(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())} ${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())}:${pad2(d.getUTCSeconds())} UTC`;
}

/** Verbatim CSV column headers (#2458). */
export const AUDIT_CSV_COLUMNS = [
  "when",
  "who",
  "through",
  "activity",
  "sentence",
  "page or person",
  "event id",
] as const;

const FORMULA_LEAD = /^[=+\-@\t\r]/;

/** RFC 4180 CSV cell with spreadsheet formula injection neutralization. */
export function csvCell(raw: string): string {
  const safe = FORMULA_LEAD.test(raw) ? `'${raw}` : raw;
  return /[",\n\r]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}

export function formatAuditCsvHeader(): string {
  return `${AUDIT_CSV_COLUMNS.map(csvCell).join(",")}\n`;
}

export function formatAuditCsvRow(e: AuditEvent): string {
  const activity = AUDIT_CATEGORY_LABELS[AUDIT_ACTION_CATEGORY[e.action]];
  const cols = [
    formatAuditUtc(e.at),
    formatAuditActor(e),
    formatAuditHow(e),
    activity,
    formatAuditSentence(e),
    formatAuditTarget(e),
    e.id,
  ];
  return `${cols.map(csvCell).join(",")}\n`;
}
