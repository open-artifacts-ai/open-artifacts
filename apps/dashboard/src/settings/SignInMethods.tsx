import {
  type Me,
  SIGN_IN_PAGE,
  type SignInMethod,
  type SignInMethodProvider,
} from "@oa/shared";
import { Badge, Button } from "@oa/ui/shadcn";
import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import {
  qkSignInMethods,
  removeMethodFailure,
  useRemoveSignInMethod,
  useSignInMethods,
} from "../api/signInMethods";
import { useSingleFlight } from "../api/useSingleFlight";
import { PROVIDER_LABEL, ProviderIcon } from "../auth/ProviderIcon";
import { useRedirect } from "../auth/redirect";
import { clearDisplayNameSkips } from "../auth/signOut";
import { Notice } from "../layout/Notice";
import { toast } from "../layout/toast";
import { ConfirmDialog } from "./ConfirmDialog";
import { formatDate } from "./date";
import { muted, SettingsCard } from "./ui";

function methodDetail(method: SignInMethod, email: string): string {
  const parts: string[] = [email];
  if (method.provider === "email") {
    parts.push("Sent on demand");
  } else if (method.linkedAt) {
    const date = formatDate(method.linkedAt);
    if (date) parts.push(`Linked ${date}`);
    if (!method.removable && method.provider === "google") {
      parts.push("Managed by your organization");
    }
  } else if (method.provider === "access") {
    parts.push("Managed by Cloudflare Access");
  }
  return parts.join(" · ");
}

/**
 * Settings › Profile: the caller's linked sign-in methods (#3087 slice 3A).
 * Lists every method reported by GET /api/v1/me/sign-in-methods and lets the
 * caller remove any removable link when another usable sign-in method remains.
 */
export function SignInMethodsCard({
  me,
  embedded = false,
}: {
  me: Me;
  embedded?: boolean;
}) {
  const isGuest = me.user.role === "guest";
  const isImpersonated = Boolean(me.auth?.impersonatedBy);
  const query = useSignInMethods(!isGuest && !isImpersonated);
  const remove = useRemoveSignInMethod();
  const once = useSingleFlight();
  const qc = useQueryClient();
  const redirect = useRedirect();

  const [confirming, setConfirming] = useState<SignInMethod | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [reauth, setReauth] = useState<{
    provider: SignInMethodProvider;
    url: string | null;
  } | null>(null);

  if (isGuest || isImpersonated) return null;

  const methods = query.data?.methods ?? [];

  const handleConfirmRemove = () => {
    if (!confirming || remove.isPending) return;
    const target = confirming;
    const label = PROVIDER_LABEL[target.provider];
    once((done) => {
      setActionError(null);
      setReauth(null);
      remove.mutate(target.provider, {
        onSuccess: (res) => {
          setConfirming(null);
          if (res.signedOut) {
            toast({
              title: `${label} sign-in removed`,
              description: "Sign in again to continue.",
              tone: "success",
            });
            clearDisplayNameSkips();
            redirect(SIGN_IN_PAGE);
            return;
          }
          toast({ title: `${label} sign-in removed`, tone: "success" });
        },
        onError: (err) => {
          setConfirming(null);
          const failure = removeMethodFailure(err);
          if (failure.why === "reauth") {
            setReauth({ provider: target.provider, url: failure.url });
            return;
          }
          if (failure.why === "last_method") {
            setActionError(
              "You cannot remove your only active sign-in method.",
            );
            void qc.invalidateQueries({ queryKey: qkSignInMethods });
            return;
          }
          if (failure.why === "directory_managed") {
            setActionError(
              "Your organization manages this Google sign-in. Ask an admin to change it.",
            );
            void qc.invalidateQueries({ queryKey: qkSignInMethods });
            return;
          }
          if (failure.why === "not_found") {
            setActionError("That sign-in method is no longer linked.");
            void qc.invalidateQueries({ queryKey: qkSignInMethods });
            return;
          }
          setActionError(failure.message);
        },
        onSettled: done,
      });
    });
  };

  const content = (
    <>
      {reauth && (
        <Notice
          tone="warning"
          title="Confirm it's you to continue"
          onDismiss={() => setReauth(null)}
          action={
            reauth.url ? (
              <Button asChild variant="outline" size="sm">
                <a href={reauth.url}>Sign in again</a>
              </Button>
            ) : undefined
          }
        >
          {reauth.url
            ? `Removing ${PROVIDER_LABEL[reauth.provider]} requires a fresh sign-in. Sign in again, then retry removing it.`
            : `Removing ${PROVIDER_LABEL[reauth.provider]} requires a fresh sign-in. Sign out and sign back in, then try again.`}
        </Notice>
      )}

      {actionError && (
        <Notice
          tone="danger"
          title="Couldn't remove sign-in method"
          onDismiss={() => setActionError(null)}
        >
          {actionError}
        </Notice>
      )}

      {query.isPending ? (
        <p role="status" className={`m-0 ${muted}`}>
          Loading sign-in methods…
        </p>
      ) : query.isError && !query.data ? (
        <Notice
          tone="danger"
          title="Couldn't load sign-in methods"
          action={
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => void query.refetch()}
            >
              Retry
            </Button>
          }
        >
          Check your connection and try again.
        </Notice>
      ) : methods.length === 0 ? (
        embedded ? null : (
          <p className={`m-0 ${muted}`}>No sign-in methods found.</p>
        )
      ) : (
        <ul
          className="m-0 grid list-none divide-y divide-border p-0"
          aria-label="Linked sign-in methods"
        >
          {methods.map((method) => {
            const label = PROVIDER_LABEL[method.provider];
            const otherUsable = methods.filter(
              (m) => m.provider !== method.provider && m.usable,
            ).length;
            const isLastUsable = method.removable && otherUsable === 0;
            const lastNoteId = `oa-signin-last-${method.provider}`;
            return (
              <li
                key={method.provider}
                className="flex items-start justify-between gap-[var(--oa-space-3)] py-[var(--oa-space-3)] first:pt-0 last:pb-0 max-[420px]:flex-col max-[420px]:items-stretch"
              >
                <div className="flex min-w-0 flex-1 items-start gap-[var(--oa-space-3)]">
                  <ProviderIcon provider={method.provider} />
                  <div className="grid min-w-0 gap-[2px]">
                    <div className="flex flex-wrap items-center gap-[var(--oa-space-2)]">
                      <span className="text-[length:var(--oa-text-sm)] font-medium text-foreground">
                        {label}
                      </span>
                      {method.current && (
                        <Badge variant="secondary">Current session</Badge>
                      )}
                      {!method.usable && (
                        <Badge variant="outline">Unavailable</Badge>
                      )}
                    </div>
                    <span className={`${muted} [overflow-wrap:anywhere]`}>
                      {methodDetail(method, me.user.email)}
                    </span>
                    {isLastUsable && (
                      <span id={lastNoteId} className={muted}>
                        Your only active sign-in method. Add another way in
                        before removing it.
                      </span>
                    )}
                  </div>
                </div>
                {method.removable && (
                  <div className="flex flex-none items-center max-[420px]:justify-end">
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={isLastUsable || remove.isPending}
                      aria-label={`Remove ${label}`}
                      aria-describedby={isLastUsable ? lastNoteId : undefined}
                      onClick={() => {
                        setActionError(null);
                        setReauth(null);
                        setConfirming(method);
                      }}
                    >
                      Remove
                    </Button>
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </>
  );

  if (
    embedded &&
    !reauth &&
    !actionError &&
    !query.isPending &&
    !query.isError &&
    methods.length === 0
  ) {
    return null;
  }

  return (
    <>
      {embedded ? (
        <div
          id="oa-profile-signin-methods"
          className="grid gap-2.5 border-t border-border pt-3.5"
        >
          <span className="text-[length:var(--oa-text-xs)] font-medium text-muted-foreground">
            Linked sign-in methods
          </span>
          {content}
        </div>
      ) : (
        <SettingsCard
          id="oa-profile-signin-methods"
          title="Sign-in methods"
          subtitle="Ways you can sign in to your account."
        >
          {content}
        </SettingsCard>
      )}

      <ConfirmDialog
        open={confirming !== null}
        onClose={() => {
          if (!remove.isPending) setConfirming(null);
        }}
        title={
          confirming
            ? `Remove ${PROVIDER_LABEL[confirming.provider]} sign-in?`
            : ""
        }
        body={
          confirming ? (
            <p className="m-0">
              You will no longer be able to sign in with{" "}
              {PROVIDER_LABEL[confirming.provider]}. Removing a sign-in method
              signs you out of all browser sessions, and you will be redirected
              to sign in again.
            </p>
          ) : null
        }
        confirm="Remove"
        pending="Removing…"
        danger
        busy={remove.isPending}
        onConfirm={handleConfirmRemove}
      />
    </>
  );
}
