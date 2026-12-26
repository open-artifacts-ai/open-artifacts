import { AUTH, AUTH_V10_SCREENS_FLAG } from "@oa/shared";
import { useNavigate } from "@tanstack/react-router";
import { useEffect } from "react";
import { useAuthProviders } from "../api/auth";
import { SIGN_IN_PAGE } from "../api/contract";
import { useSignOut } from "../auth/signOut";
import { useMe } from "../auth/useMe";
import { useDocumentTitle, useInstanceName } from "../layout/useDocumentTitle";
import { Loading, QuietShell } from "./auth/AuthShell";
import { NoAccessScreen } from "./auth/NoAccessScreen";
import { useRefused } from "./auth/screens";

export function NoAccess() {
  useDocumentTitle("No access");
  const signOut = useSignOut();
  const me = useMe();
  const navigate = useNavigate();
  const providers = useAuthProviders();
  const name = useInstanceName();
  // #5958: fail closed when `auth.v10_screens` is off. Authenticated visitors
  // carry their flags on `/api/v1/me`; signed-out Access visitors probe
  // `/auth/refused`, which 404s (null) while the flag is off.
  const v10Probe =
    me.status === "authed"
      ? me.me.flags[AUTH_V10_SCREENS_FLAG] === true
      : me.status !== "loading";
  const refused = useRefused(v10Probe);
  // Hosted direct mode never lands here: every refusal is /sign-in?error=.
  const direct = providers.data?.mode === "direct";
  // For the footer: unknown until the server says.
  const hosted = providers.data ? (providers.data.hosted ?? false) : null;
  useEffect(() => {
    if (!direct) return;
    void navigate({
      to: SIGN_IN_PAGE as string,
      search: { error: "no_access" },
      replace: true,
    });
  }, [direct, navigate]);
  if (direct) return null;
  if (refused.isLoading)
    return (
      <QuietShell hosted={hosted}>
        <Loading />
      </QuietShell>
    );
  if (refused.data) {
    const email =
      me.status === "authed" ? me.me.user.email : refused.data.email;
    return (
      <QuietShell hosted={hosted}>
        <NoAccessScreen
          name={name}
          email={email}
          action={
            me.status === "authed" ? (
              <button type="button" className="b pri" onClick={signOut}>
                Try another account
              </button>
            ) : (
              // Access keeps its own session: ask it to authenticate again.
              <a className="b pri" href={`${AUTH.login}?reauth=1`}>
                Try another account
              </a>
            )
          }
        />
      </QuietShell>
    );
  }
  return (
    <QuietShell hosted={hosted}>
      <h1>You're logged in, but there's nothing here for you yet</h1>
      <p className="lead">
        This account isn't a member of this workspace, and no artifacts have
        been shared with it.
      </p>
      <p className="lead">
        If you expected access, ask the person who sent you the link to share it
        with this email, or ask an admin to invite you.
      </p>
      {me.status === "authed" && (
        <p className="who">
          <span>
            Logged in as <b>{me.me.user.email}</b>
          </span>
        </p>
      )}
      <div className="stack">
        <a className="b pri" href={AUTH.login}>
          Log in as someone else
        </a>
        <button type="button" className="b sec" onClick={signOut}>
          Log out
        </button>
      </div>
    </QuietShell>
  );
}
