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
        <ProfileForm key={state.me.user.id} me={state.me} />
        <SharingSettings me={state.me} />
        <SignInMethodsCard key={`signin-${state.me.user.id}`} me={state.me} />
        <SettingsCard
          id="oa-profile-session"
          title="Session"
          subtitle="Your current browser session on this device."
        >
          <div className="flex flex-wrap items-center justify-between gap-3">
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
        </SettingsCard>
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

function ProfileForm({ me }: { me: Me }) {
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
  const dirty = trimmed !== saved || handleChanged;
  const valid =
    (trimmed === saved || nameOk(trimmed)) &&
    PersonHandleSchema.safeParse(handle).success;
  const tooLong = nameLength(trimmed) > NAME_MAX;
  const hidden = me.nameHiddenAs ?? null;
  const problem = error ?? (tooLong ? TOO_LONG : null);
  return (
    <section className="min-w-0" aria-label="Profile">
      <Card className={CARD}>
        <form
          data-reload-guard={
            (draft !== null && trimmed !== saved) ||
            (handleDraft !== null && handleChanged)
              ? "draft"
              : undefined
          }
          className="contents"
          onSubmit={(e) => {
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
                      title: handleChanged
                        ? "Handle saved"
                        : "Display name saved",
                      tone: "success",
                    });
                  },
                  onError: (err) => setError(saveError(err)),
                  onSettled: done,
                },
              ),
            );
          }}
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
