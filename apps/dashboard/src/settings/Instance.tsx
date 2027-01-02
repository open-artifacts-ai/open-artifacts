import {
  SETTINGS_REDESIGN_FLAG,
  type Settings,
  SettingsSchema,
} from "@oa/shared";
import {
  Button,
  Card,
  CardContent,
  CardFooter,
  Input,
  Label,
  ToggleGroup,
  ToggleGroupItem,
} from "@oa/ui/shadcn";
import { useState } from "react";
import { useSettings, useUpdateSettings } from "../api/queries";
import { useFlag } from "../api/useFlag";
import { useMe } from "../auth/useMe";
import { Notice } from "../layout/Notice";
import { instanceUpdate, isSelfHostAdmin } from "../layout/update";
import { useDocumentTitle } from "../layout/useDocumentTitle";
import { SupportAccessCard } from "./SupportAccessCard";
import { Switch } from "./spaces/Switch";
import {
  CARD,
  errorText,
  INSET,
  muted,
  ReadOnlyNote,
  SettingsPageHead,
  STACK,
  WriteLock,
} from "./ui";
import { VersionCard } from "./VersionCard";

/** #2509: people read "Restricted" and "Anyone at {instance}"; the values stay private and team. */
const visibilityOptions = (instance: string) =>
  [
    { value: "private", label: "Restricted" },
    { value: "team", label: `Anyone at ${instance}` },
  ] as const;
const NAME_MAX = 80;
const HELP = {
  private: "Only the creator and the people they share with.",
  team: "Everyone on this instance can find and open it.",
};

export function Instance() {
  const redesign = useFlag(SETTINGS_REDESIGN_FLAG);
  useDocumentTitle(redesign ? "General" : "Instance");
  const state = useMe();
  const me = state.status === "authed" ? state.me : null;
  const latest = instanceUpdate(me);
  // Owners only (absent for everyone else): why a configured sign-in method
  // is off, or a risk such as codes without Turnstile (parity A4), as the
  // server's own full sentences (review item 35).
  const problems = me?.instance.signIn?.problems ?? [];
  return (
    <div className={STACK}>
      <SettingsPageHead
        title="General"
        subtitle="Workspace identity, default sharing policies, and instance administration."
      />
      <ReadOnlyNote />
      {problems.length > 0 && (
        <Notice tone="warning" title="Login needs attention.">
          <ul className="m-0 grid gap-[var(--oa-space-1)] pl-[18px]">
            {problems.map((p) => (
              <li key={p}>{p}</li>
            ))}
          </ul>
        </Notice>
      )}
      {!redesign && isSelfHostAdmin(me) && <VersionCard update={latest} />}
      <InstanceSettings
        owner={me?.user.role === "owner" && me.auth?.cap == null}
        redesign={redesign}
      />
      {redesign && isSelfHostAdmin(me) && <VersionCard update={latest} />}
      {redesign && me && !isSelfHostAdmin(me) && (
        <SupportAccessCard key={`support-${me.user.id}`} me={me} />
      )}
    </div>
  );
}

function InstanceSettings({
  owner,
  redesign = false,
}: {
  owner: boolean;
  redesign?: boolean;
}) {
  const settings = useSettings();
  const update = useUpdateSettings();
  // Only edited fields live here; everything else reads through from the server.
  const [draft, setDraft] = useState<Partial<Settings>>({});
  // Local, not `saving`: it must lock the form in the same render as the click.
  const [saving, setSaving] = useState(false);
  if (settings.isError && !settings.data)
    return (
      <Notice
        tone="danger"
        title="Couldn't load instance settings"
        action={
          <Button
            variant="outline"
            size="sm"
            onClick={() => void settings.refetch()}
          >
            Retry
          </Button>
        }
      />
    );
  if (!settings.data) return <p aria-busy="true">Loading…</p>;
  const server = settings.data;
  const name = draft.name ?? server.name;
  const visibility = draft.defaultVisibility ?? server.defaultVisibility;
  const patch: Partial<Settings> = {};
  const trimmed = name.trim();
  const nameOk = trimmed.length >= 1 && trimmed.length <= NAME_MAX;
  if (draft.name !== undefined && trimmed !== server.name) patch.name = trimmed;
  if (
    draft.defaultVisibility !== undefined &&
    draft.defaultVisibility !== server.defaultVisibility
  )
    patch.defaultVisibility = draft.defaultVisibility;
  const outsideSharing = server.outsideSharing;
  const canEditOutsideSharing = owner && outsideSharing !== undefined;
  if (
    canEditOutsideSharing &&
    draft.outsideSharing !== undefined &&
    draft.outsideSharing !== outsideSharing
  )
    patch.outsideSharing = draft.outsideSharing;
  const dirty = Object.keys(patch).length > 0;
  const valid = nameOk && SettingsSchema.partial().safeParse(patch).success;
  const save = () => {
    setSaving(true);
    // Success or failure, drop the draft: the cache now holds the response or the rollback.
    update.mutate(patch, {
      onSettled: () => {
        setSaving(false);
        setDraft({});
      },
    });
  };
  if (redesign) {
    return (
      <Card className={CARD} data-workspace-details-card="">
        <form
          data-reload-guard={dirty ? "draft" : undefined}
          className="contents"
          onSubmit={(e) => {
            e.preventDefault();
            if (dirty && valid) save();
          }}
        >
          <CardContent className={`grid min-w-0 gap-4 ${INSET}`}>
            <WriteLock>
              <div className="oa-sr-card-head">
                <div className="grid gap-0.5">
                  <h2 className="m-0 text-[length:var(--oa-text-sm)] font-semibold text-foreground">
                    Workspace details
                  </h2>
                  <p className="m-0 text-[length:var(--oa-text-xs)] text-muted-foreground">
                    Shown in the workspace switcher, invite emails, and shared
                    links.
                  </p>
                </div>
                <Button
                  type="submit"
                  size="sm"
                  className="text-[length:var(--oa-text-sm)]"
                  disabled={!dirty || !valid || saving}
                >
                  Save
                </Button>
              </div>
              {settings.isError && (
                <Notice tone="warning" title="Couldn't refresh settings.">
                  Showing the last loaded values. Your edits are kept.
                </Notice>
              )}
              <div className="oa-sr-field-grid">
                <div className="grid min-w-0 content-start gap-1.5">
                  <Label htmlFor="oa-inst-name" className={LABEL}>
                    Workspace name
                  </Label>
                  <Input
                    id="oa-inst-name"
                    value={name}
                    maxLength={NAME_MAX}
                    disabled={saving}
                    aria-describedby={nameOk ? undefined : "oa-inst-name-err"}
                    placeholder="e.g. Northwind Eng"
                    aria-invalid={!nameOk || undefined}
                    className="h-[34px] text-[length:var(--oa-text-sm)]"
                    onChange={(e) =>
                      setDraft({ ...draft, name: e.target.value })
                    }
                  />
                  {!nameOk && (
                    <p className={errorText} id="oa-inst-name-err" role="alert">
                      Name must be 1 to {NAME_MAX} characters.
                    </p>
                  )}
                </div>
                <div className="grid min-w-0 content-start gap-1.5">
                  <Label htmlFor="oa-inst-vis" className={LABEL}>
                    Default artifact visibility
                  </Label>
                  <select
                    id="oa-inst-vis"
                    className="oa-sr-select"
                    disabled={saving}
                    value={visibility}
                    onChange={(e) =>
                      setDraft({
                        ...draft,
                        defaultVisibility: e.target
                          .value as Settings["defaultVisibility"],
                      })
                    }
                  >
                    {visibilityOptions(server.name || "this instance").map(
                      (o) => (
                        <option key={o.value} value={o.value}>
                          {o.label}
                        </option>
                      ),
                    )}
                  </select>
                  <p className={muted}>{HELP[visibility]}</p>
                </div>
              </div>
              {canEditOutsideSharing && (
                <div className="flex items-center justify-between gap-4 border-t border-border pt-3.5">
                  <div className="grid gap-0.5">
                    <Label htmlFor="oa-inst-outside" className={LABEL}>
                      Allow outside sharing links
                    </Label>
                    <p id="oa-inst-outside-help" className={muted}>
                      Members can share pages with people who aren&apos;t on
                      your team. Turning this off immediately removes access for
                      guests who joined through a shared page.
                    </p>
                  </div>
                  <Switch
                    id="oa-inst-outside"
                    label="Allow outside sharing links"
                    describedBy="oa-inst-outside-help"
                    checked={draft.outsideSharing ?? outsideSharing}
                    disabled={saving}
                    onChange={(outsideSharing) =>
                      setDraft({ ...draft, outsideSharing })
                    }
                  />
                </div>
              )}
            </WriteLock>
          </CardContent>
        </form>
      </Card>
    );
  }
  return (
    <Card className={CARD}>
      <form
        data-reload-guard={dirty ? "draft" : undefined}
        className="contents"
        onSubmit={(e) => {
          e.preventDefault();
          if (dirty && valid) save();
        }}
      >
        <CardContent className={`grid min-w-0 ${INSET}`}>
          <WriteLock>
            {settings.isError && (
              <div className="pb-[var(--oa-space-3)]">
                <Notice tone="warning" title="Couldn't refresh settings.">
                  Showing the last loaded values. Your edits are kept.
                </Notice>
              </div>
            )}
            <div className={FIELD}>
              <div className={HINT}>
                <Label htmlFor="oa-inst-name" className={LABEL}>
                  {redesign ? "Workspace name" : "Instance name"}
                </Label>
                <p className={muted}>
                  Shown in the sidebar, page titles, and on the login page.
                </p>
              </div>
              <div className="grid min-w-0 gap-[var(--oa-space-1)]">
                <Input
                  id="oa-inst-name"
                  value={name}
                  maxLength={NAME_MAX}
                  disabled={saving}
                  aria-describedby={nameOk ? undefined : "oa-inst-name-err"}
                  placeholder="e.g. Northwind Eng"
                  aria-invalid={!nameOk || undefined}
                  className="h-[30px] text-[length:var(--oa-text-sm)]"
                  onChange={(e) => setDraft({ ...draft, name: e.target.value })}
                />
                {!nameOk && (
                  <p className={errorText} id="oa-inst-name-err" role="alert">
                    Name must be 1 to {NAME_MAX} characters.
                  </p>
                )}
              </div>
            </div>
            <div className={FIELD}>
              <div className={HINT}>
                <span id="oa-inst-vis" className={LABEL}>
                  Default visibility
                </span>
                <p className={muted}>
                  For new artifacts from agents and uploads. "Anyone with the
                  link" is always chosen per artifact.
                </p>
              </div>
              <div className="grid min-w-0 justify-items-start gap-[var(--oa-space-1)]">
                <ToggleGroup
                  type="single"
                  variant="outline"
                  size="sm"
                  aria-label="Default visibility"
                  disabled={saving}
                  value={visibility}
                  // Single toggle groups can deselect; keep one chosen.
                  onValueChange={(v) =>
                    v &&
                    setDraft({
                      ...draft,
                      defaultVisibility: v as Settings["defaultVisibility"],
                    })
                  }
                >
                  {visibilityOptions(server.name || "this instance").map(
                    (o) => (
                      <ToggleGroupItem
                        key={o.value}
                        value={o.value}
                        className="h-[30px] px-[var(--oa-space-3)] text-[length:var(--oa-text-sm)]"
                      >
                        {o.label}
                      </ToggleGroupItem>
                    ),
                  )}
                </ToggleGroup>
                <p className={muted}>{HELP[visibility]}</p>
              </div>
            </div>
            {canEditOutsideSharing && (
              <div className={FIELD}>
                <div className={HINT}>
                  <Label htmlFor="oa-inst-outside" className={LABEL}>
                    Sharing with people outside your team
                  </Label>
                  <p id="oa-inst-outside-help" className={muted}>
                    Members can share pages with people who aren't on your team.
                    Turning this off immediately removes access for guests who
                    joined through a shared page.
                  </p>
                </div>
                <Switch
                  id="oa-inst-outside"
                  label="Sharing with people outside your team"
                  describedBy="oa-inst-outside-help"
                  checked={draft.outsideSharing ?? outsideSharing}
                  disabled={saving}
                  onChange={(outsideSharing) =>
                    setDraft({ ...draft, outsideSharing })
                  }
                />
              </div>
            )}
          </WriteLock>
        </CardContent>
        <CardFooter
          className={`justify-end gap-[var(--oa-space-2)] border-t ${INSET} [.border-t]:pt-[var(--oa-space-5)] max-[600px]:[.border-t]:pt-[var(--oa-space-4)]`}
        >
          <WriteLock>
            <Button
              variant="ghost"
              type="button"
              size="sm"
              className="text-[length:var(--oa-text-sm)]"
              disabled={!Object.keys(draft).length || saving}
              onClick={() => setDraft({})}
            >
              Discard
            </Button>
            <Button
              type="submit"
              size="sm"
              className="text-[length:var(--oa-text-sm)]"
              disabled={!dirty || !valid || saving}
            >
              Save changes
            </Button>
          </WriteLock>
        </CardFooter>
      </form>
    </Card>
  );
}

/** Label and hint beside the control; stacked at <= 600px. Rows are divided
    by a hairline and 16px above and below it. */
const FIELD =
  "grid grid-cols-[minmax(0,1fr)_minmax(0,1.4fr)] items-start gap-x-[var(--oa-space-6)] gap-y-[var(--oa-space-3)] border-0 border-b border-border py-[var(--oa-space-4)] first:pt-0 last:border-b-0 last:pb-0 max-[600px]:grid-cols-1";
const HINT = "grid gap-[2px]";
const LABEL = "text-[length:var(--oa-text-sm)] font-medium";
