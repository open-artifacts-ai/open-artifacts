import {
  type Me,
  PersonHandleSchema,
  SETTINGS_REDESIGN_FLAG,
  suggestedHandle,
} from "@oa/shared";
import {
  Button,
  Card,
  CardContent,
  CardFooter,
  Input,
  Label,
} from "@oa/ui/shadcn";
import { useState } from "react";
import { useUpdateMe } from "../api/queries";
import { useFlag } from "../api/useFlag";
import { useSingleFlight } from "../api/useSingleFlight";
import {
  NAME_MAX,
  nameLength,
  nameOk,
  saveError,
  TOO_LONG,
} from "../auth/displayName";
import { HandleField, useHandleField } from "../auth/HandleField";
import { useSignOut } from "../auth/signOut";
import { useMe } from "../auth/useMe";
import { toast } from "../layout/toast";
import { useDocumentTitle } from "../layout/useDocumentTitle";
import { SharingSettings } from "../sharing/SharingSettings";
import { Appearance } from "./Appearance";
import { GetStartedRow } from "./GetStartedRow";
import { KeyboardShortcuts } from "./KeyboardShortcuts";
import { SignInMethodsCard } from "./SignInMethods";
import { SupportAccessCard } from "./SupportAccessCard";
import { CARD, INSET, SettingsCard, SettingsPageHead, STACK } from "./ui";

function initialsFor(name: string, email: string): string {
  const source = name.trim() || email.split("@")[0] || "U";
  const parts = source.split(/[\s._-]+/).filter(Boolean);
  if (parts.length >= 2) {
    return `${parts[0][0] ?? ""}${parts[1][0] ?? ""}`.toUpperCase();
  }
  return source.slice(0, 2).toUpperCase();
}

export function Profile() {
  useDocumentTitle("Profile");
  const state = useMe();
  const redesign = useFlag(SETTINGS_REDESIGN_FLAG);
  const signOut = useSignOut();
  if (state.status !== "authed") return null;
  if (redesign) {
    return (
      <div className={STACK}>
        <SettingsPageHead
          title="Profile"
          subtitle="Manage your personal identity and sign-in email for this workspace."
        />
        <ProfileForm key={state.me.user.id} me={state.me} redesign />
        <SettingsCard
          id="oa-profile-session"
          title="Email & session"
          subtitle="Your verified sign-in address and current browser session."
        >
          <div className="grid gap-3.5">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="grid gap-0.5">
                <span className="flex flex-wrap items-center gap-2 text-[length:var(--oa-text-sm)] font-medium text-foreground">
                  {state.me.user.email}
                  <span className="oa-sr-pill ok">Verified</span>
                </span>
                <span className="text-[length:var(--oa-text-xs)] text-muted-foreground">
                  Primary sign-in address managed by workspace sign-in rules.
                </span>
              </div>
            </div>
            <SignInMethodsCard
              key={`signin-${state.me.user.id}`}
              me={state.me}
              embedded
            />
            <div className="flex flex-wrap items-center justify-between gap-3 border-t border-border pt-3.5">
              <div className="grid gap-0.5">
                <span className="text-[length:var(--oa-text-sm)] font-medium">
                  Sign out
                </span>
                <span className="text-[length:var(--oa-text-xs)] text-muted-foreground">
                  End this session on the current browser.
                </span>
              </div>
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="border-[color-mix(in_srgb,var(--oa-danger)_40%,var(--oa-border))] text-[var(--oa-danger)] hover:bg-[var(--oa-danger-soft)] hover:text-[var(--oa-danger)]"
                onClick={signOut}
              >
                Sign out
              </Button>
            </div>
          </div>
        </SettingsCard>
        <SharingSettings me={state.me} />
      </div>
    );
  }
  return (
    <div className={`${STACK} max-w-[560px]`}>
      <ProfileForm key={state.me.user.id} me={state.me} />
      <Appearance />
      <KeyboardShortcuts />
      <SharingSettings me={state.me} />
      <SignInMethodsCard key={`signin-${state.me.user.id}`} me={state.me} />
      <SupportAccessCard key={`support-${state.me.user.id}`} me={state.me} />
    </div>
  );
}

function ProfileForm({ me, redesign = false }: { me: Me; redesign?: boolean }) {
  const isImpersonated = Boolean(me.auth?.impersonatedBy);
  const saved = me.displayName ?? "";
  // null: not edited, so it reads through from the server.
  const [draft, setDraft] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [justSaved, setJustSaved] = useState(false);
  const update = useUpdateMe();
  const once = useSingleFlight();
  const name = draft ?? me.displayName ?? me.suggestedName ?? "";
  const trimmed = name.trim();
  const [handleDraft, setHandleDraft] = useState<string | null>(null);
  const handle = handleDraft ?? me.handle ?? suggestedHandle(name);
  const field = useHandleField(handle, me.handle);
  const handleChanged = handle !== me.handle;
  const userEdited =
    (draft !== null && trimmed !== saved) ||
    (handleDraft !== null && handleChanged);
  const dirty = redesign ? userEdited : trimmed !== saved || handleChanged;
  const valid =
    (trimmed === saved || nameOk(trimmed)) &&
    PersonHandleSchema.safeParse(handle).success;
  const tooLong = nameLength(trimmed) > NAME_MAX;
  const hidden = me.nameHiddenAs ?? null;
  const problem = error ?? (tooLong ? TOO_LONG : null);
  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    if (isImpersonated || !dirty || !valid || update.isPending) return;
    setError(null);
    once((done) =>
      update.mutate(
        {
          ...(trimmed !== saved ? { displayName: trimmed } : {}),
          ...(handleChanged ? { handle } : {}),
        },
        {
          onSuccess: () => {
            setDraft(null);
            setHandleDraft(null);
            setJustSaved(true);
            toast({
              title: handleChanged ? "Handle saved" : "Display name saved",
              tone: "success",
            });
          },
          onError: (err) => setError(saveError(err)),
          onSettled: done,
        },
      ),
    );
  };
  if (redesign) {
    const initials = initialsFor(name, me.user.email);
    return (
      <section className="min-w-0" aria-label="Identity">
        <Card className={CARD} data-profile-identity-card="">
          <form
            data-reload-guard={userEdited ? "draft" : undefined}
            className="contents"
            onSubmit={submit}
          >
            <CardContent className={`grid gap-4 ${INSET}`}>
              <div className="oa-sr-card-head">
                <div className="grid gap-0.5">
                  <h2 className="m-0 text-[length:var(--oa-text-sm)] font-semibold text-foreground">
                    Identity
                  </h2>
                  <p className="m-0 text-[length:var(--oa-text-xs)] text-muted-foreground">
                    Shown on artifacts, comments, and review approvals.
                  </p>
                </div>
                <Button
                  type="submit"
                  size="sm"
                  disabled={
                    isImpersonated || !dirty || !valid || update.isPending
                  }
                  data-ro={isImpersonated ? "true" : undefined}
                  className={
                    isImpersonated
                      ? "opacity-45 pointer-events-none"
                      : undefined
                  }
                >
                  Save changes
                </Button>
              </div>
              <div className="flex items-center gap-3">
                <div className="oa-sr-avatar-lg" aria-hidden="true">
                  {initials}
                </div>
                <div className="grid min-w-0 gap-0.5">
                  <span className="truncate text-[length:var(--oa-text-sm)] font-medium text-foreground">
                    {trimmed || me.user.email}
                  </span>
                  {handle && (
                    <span className="truncate font-mono text-[length:var(--oa-text-xs)] text-muted-foreground">
                      @{handle}
                    </span>
                  )}
                </div>
              </div>
              <div className="oa-sr-field-grid">
                <div className="grid min-w-0 content-start gap-1.5">
                  <Label htmlFor="oa-profile-name">Display name</Label>
                  <Input
                    id="oa-profile-name"
                    value={name}
                    placeholder="Your full name"
                    autoComplete="name"
                    aria-invalid={Boolean(problem) || undefined}
                    aria-describedby={[
                      problem && "oa-profile-name-err",
                      hidden && "oa-profile-name-hidden",
                      "oa-profile-name-help",
                    ]
                      .filter(Boolean)
                      .join(" ")}
                    onChange={(e) => {
                      setDraft(e.target.value);
                      setError(null);
                      setJustSaved(false);
                    }}
                  />
                  {problem && (
                    <p
                      id="oa-profile-name-err"
                      role="alert"
                      className="text-[length:var(--oa-text-sm)] text-destructive"
                    >
                      {problem}
                    </p>
                  )}
                  {hidden && (
                    <p
                      id="oa-profile-name-hidden"
                      className="text-[length:var(--oa-text-xs)] text-muted-foreground"
                    >
                      Others see your{" "}
                      {hidden === "sso" ? "login name" : "email"} instead of
                      this name, because it looks like an agent's name. Pick a
                      different display name to show it.
                    </p>
                  )}
                  <p
                    id="oa-profile-name-help"
                    className="text-[length:var(--oa-text-xs)] text-muted-foreground"
                  >
                    Shown on invites and shared artifacts.
                  </p>
                </div>
                <div className="grid min-w-0 content-start">
                  <HandleField field={field} onChange={setHandleDraft} />
                </div>
              </div>
            </CardContent>
          </form>
        </Card>
        <GetStartedRow />
      </section>
    );
  }
  return (
    <section className="min-w-0" aria-label="Profile">
      <Card className={CARD}>
        <form
          data-reload-guard={userEdited ? "draft" : undefined}
          className="contents"
          onSubmit={submit}
        >
          <CardContent className={`grid gap-3 ${INSET}`}>
            <div className="grid gap-1.5">
              <Label htmlFor="oa-profile-name">Display name</Label>
              <Input
                id="oa-profile-name"
                value={name}
                placeholder="Your full name"
                autoComplete="name"
                aria-invalid={Boolean(problem) || undefined}
                aria-describedby={[
                  problem && "oa-profile-name-err",
                  hidden && "oa-profile-name-hidden",
                  "oa-profile-name-help",
                ]
                  .filter(Boolean)
                  .join(" ")}
                onChange={(e) => {
                  setDraft(e.target.value);
                  setError(null);
                  setJustSaved(false);
                }}
              />
              {problem && (
                <p
                  id="oa-profile-name-err"
                  role="alert"
                  className="text-[length:var(--oa-text-sm)] text-destructive"
                >
                  {problem}
                </p>
              )}
              {hidden && (
                <p
                  id="oa-profile-name-hidden"
                  className="text-[length:var(--oa-text-xs)] text-muted-foreground"
                >
                  Others see your {hidden === "sso" ? "login name" : "email"}{" "}
                  instead of this name, because it looks like an agent's name.
                  Pick a different display name to show it.
                </p>
              )}
              <p
                id="oa-profile-name-help"
                className="text-[length:var(--oa-text-xs)] text-muted-foreground"
              >
                Shown on invites and shared artifacts.
              </p>
            </div>
            <HandleField field={field} onChange={setHandleDraft} />
            <div className="grid gap-1.5">
              <Label htmlFor="oa-profile-email">Email</Label>
              <Input
                id="oa-profile-email"
                value={me.user.email}
                readOnly
                className="border-transparent bg-muted text-muted-foreground shadow-none"
              />
            </div>
          </CardContent>
          <CardFooter
            className={`justify-between border-t ${INSET} [.border-t]:pt-(--oa-space-5) max-[600px]:[.border-t]:pt-(--oa-space-4)`}
          >
            <span
              className="text-[length:var(--oa-text-xs)] text-muted-foreground"
              aria-live="polite"
            >
              {dirty ? "Unsaved changes" : justSaved ? "Saved" : ""}
            </span>
            <Button
              type="submit"
              size="sm"
              disabled={isImpersonated || !dirty || !valid || update.isPending}
              data-ro={isImpersonated ? "true" : undefined}
              className={
                isImpersonated ? "opacity-45 pointer-events-none" : undefined
              }
            >
              Save
            </Button>
          </CardFooter>
        </form>
      </Card>
      <GetStartedRow />
    </section>
  );
}
