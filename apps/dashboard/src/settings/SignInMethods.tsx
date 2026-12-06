import {
  type Me,
  SIGN_IN_PAGE,
  type SignInMethod,
  type SignInMethodProvider,
} from "@oa/shared";
import { Badge, Button } from "@oa/ui/shadcn";
import { useQueryClient } from "@tanstack/react-query";
import { KeyRound, Mail } from "lucide-react";
import { type ReactNode, useState } from "react";
import {
  qkSignInMethods,
  removeMethodFailure,
  useRemoveSignInMethod,
  useSignInMethods,
} from "../api/signInMethods";
import { useFrozen } from "../auth/permissions";
import { useRedirect } from "../auth/redirect";
import { clearDisplayNameSkips } from "../auth/signOut";
import { Notice } from "../layout/Notice";
import { toast } from "../layout/toast";
import { ConfirmDialog } from "./ConfirmDialog";
import { formatDate } from "./date";
import { muted, SettingsCard } from "./ui";

const PROVIDER_LABEL: Record<SignInMethodProvider, string> = {
  google: "Google",
  microsoft: "Microsoft",
  github: "GitHub",
  apple: "Apple",
  email: "Email code",
  access: "Cloudflare Access",
};

function ProviderIcon({ provider }: { provider: SignInMethodProvider }) {
  const icon: ReactNode = (() => {
    switch (provider) {
      case "google":
        return (
          <svg
            aria-hidden="true"
            viewBox="0 0 24 24"
            className="size-4"
            fill="none"
          >
            <path
              fill="#4285F4"
              d="M22.56 12.25c0-.78-.07-1.53-.2-2.25H12v4.26h5.92a5.06 5.06 0 0 1-2.21 3.31v2.77h3.57c2.08-1.92 3.28-4.74 3.28-8.09Z"
            />
            <path
              fill="#34A853"
              d="M12 23c2.97 0 5.46-.98 7.28-2.66l-3.57-2.77c-.98.66-2.23 1.06-3.71 1.06-2.86 0-5.29-1.93-6.16-4.53H2.18v2.84C3.99 20.53 7.7 23 12 23Z"
            />
            <path
              fill="#FBBC05"
              d="M5.84 14.09c-.22-.66-.35-1.36-.35-2.09s.13-1.43.35-2.09V7.07H2.18A10.96 10.96 0 0 0 1 12c0 1.77.42 3.45 1.18 4.93l3.66-2.84Z"
            />
            <path
              fill="#EA4335"
              d="M12 5.38c1.62 0 3.06.56 4.21 1.64l3.15-3.15C17.45 2.09 14.97 1 12 1 7.7 1 3.99 3.47 2.18 7.07l3.66 2.84c.87-2.6 3.3-4.53 6.16-4.53Z"
            />
          </svg>
        );
      case "microsoft":
        return (
          <svg
            aria-hidden="true"
            viewBox="0 0 21 21"
            className="size-4"
            fill="none"
          >
            <rect x="1" y="1" width="9" height="9" fill="#F25022" />
            <rect x="11" y="1" width="9" height="9" fill="#7FBA00" />
            <rect x="1" y="11" width="9" height="9" fill="#00A4EF" />
            <rect x="11" y="11" width="9" height="9" fill="#FFB900" />
          </svg>
        );
      case "github":
        return (
          <svg
            aria-hidden="true"
            viewBox="0 0 24 24"
            className="size-4 fill-current"
          >
            <path
              fillRule="evenodd"
              clipRule="evenodd"
              d="M12 2C6.477 2 2 6.484 2 12.017c0 4.425 2.865 8.18 6.839 9.504.5.092.682-.217.682-.483 0-.237-.008-.868-.013-1.703-2.782.605-3.369-1.343-3.369-1.343-.454-1.158-1.11-1.466-1.11-1.466-.908-.62.069-.608.069-.608 1.003.07 1.53 1.032 1.53 1.032.892 1.53 2.341 1.088 2.91.832.092-.647.35-1.088.636-1.338-2.22-.253-4.555-1.113-4.555-4.951 0-1.093.39-1.988 1.029-2.688-.103-.253-.446-1.272.098-2.65 0 0 .84-.27 2.75 1.026A9.564 9.564 0 0 1 12 6.844a9.59 9.59 0 0 1 2.504.337c1.909-1.296 2.747-1.027 2.747-1.027.546 1.379.202 2.398.1 2.651.64.7 1.028 1.595 1.028 2.688 0 3.848-2.339 4.695-4.566 4.943.359.309.678.92.678 1.855 0 1.338-.012 2.419-.012 2.747 0 .268.18.58.688.482A10.02 10.02 0 0 0 22 12.017C22 6.484 17.522 2 12 2Z"
            />
          </svg>
        );
      case "apple":
        return (
          <svg
            aria-hidden="true"
            viewBox="0 0 24 24"
            className="size-4 fill-current"
          >
            <path d="M16.365 1.43c0 1.14-.493 2.27-1.177 3.08-.744.9-1.99 1.57-2.987 1.57-.12 0-.23-.02-.3-.03-.01-.06-.04-.22-.04-.39 0-1.15.572-2.27 1.206-2.98.804-.94 2.142-1.64 3.248-1.68.03.13.05.28.05.43Zm4.565 15.71c-.03.07-.463 1.58-1.518 3.12-.945 1.34-1.94 2.71-3.43 2.71-1.517 0-1.9-.88-3.63-.88-1.698 0-2.302.91-3.67.91-1.377 0-2.332-1.26-3.428-2.8-1.287-1.82-2.323-4.63-2.323-7.28 0-4.28 2.797-6.55 5.552-6.55 1.448 0 2.675.95 3.6.95.865 0 2.222-1.01 3.902-1.01.613 0 2.886.06 4.374 2.19-.13.09-2.383 1.37-2.383 4.19 0 3.26 2.854 4.42 2.955 4.45Z" />
          </svg>
        );
      case "email":
        return <Mail aria-hidden="true" className="size-4" />;
      case "access":
        return <KeyRound aria-hidden="true" className="size-4" />;
    }
  })();
  return (
    <span className="flex size-8 flex-none items-center justify-center rounded-md border border-border bg-muted/50 text-foreground">
      {icon}
    </span>
  );
}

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
export function SignInMethodsCard({ me }: { me: Me }) {
  const isGuest = me.user.role === "guest";
  const frozen = useFrozen();
  const readOnly = me.auth?.readOnly === true || frozen;
  const query = useSignInMethods(!isGuest);
  const remove = useRemoveSignInMethod();
  const qc = useQueryClient();
  const redirect = useRedirect();

  const [confirming, setConfirming] = useState<SignInMethod | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [reauth, setReauth] = useState<{
    provider: SignInMethodProvider;
    url: string | null;
  } | null>(null);

  if (isGuest) return null;

  const methods = query.data?.methods ?? [];

  const handleConfirmRemove = () => {
    if (!confirming || remove.isPending) return;
    const target = confirming;
    const label = PROVIDER_LABEL[target.provider];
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
          setActionError("You cannot remove your only active sign-in method.");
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
    });
  };

  return (
    <>
      <SettingsCard
        id="oa-profile-signin-methods"
        title="Sign-in methods"
        subtitle="Ways you can sign in to your account."
      >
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

        {readOnly && (
          <p role="status" className={`m-0 ${muted}`}>
            Sign-in methods are read-only in this session.
          </p>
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
          <p className={`m-0 ${muted}`}>No sign-in methods found.</p>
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
                      {isLastUsable && !readOnly && (
                        <span id={lastNoteId} className={muted}>
                          Your only active sign-in method. Add another way in
                          before removing it.
                        </span>
                      )}
                    </div>
                  </div>
                  {!readOnly && method.removable && (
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
      </SettingsCard>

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
            <>
              <p className="m-0">
                You will no longer be able to sign in with{" "}
                {PROVIDER_LABEL[confirming.provider]}. Removing a sign-in method
                signs you out of all browser sessions.
              </p>
              {confirming.current && (
                <p className="m-0 text-muted-foreground">
                  Because you signed in with this method, you will be redirected
                  to sign in again.
                </p>
              )}
            </>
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
