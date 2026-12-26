import { AUTH } from "@oa/shared";
import { useNavigate } from "@tanstack/react-router";
import { useEffect } from "react";
import { useAuthProviders } from "../api/auth";
import { SIGN_IN_PAGE } from "../api/contract";
import { useSignOut } from "../auth/signOut";
import { useMe } from "../auth/useMe";
import { useDocumentTitle } from "../layout/useDocumentTitle";
import { QuietShell } from "./auth/AuthShell";

export function NoAccess() {
  useDocumentTitle("No access");
  const signOut = useSignOut();
  const me = useMe();
  const navigate = useNavigate();
  const providers = useAuthProviders();
  // Hosted direct mode never lands here: every refusal is /sign-in?error=.
  const hosted = providers.data?.mode === "direct";
  useEffect(() => {
    if (!hosted) return;
    void navigate({
      to: SIGN_IN_PAGE as string,
      search: { error: "no_access" },
      replace: true,
    });
  }, [hosted, navigate]);
  if (hosted) return null;
  return (
    <QuietShell hosted={null}>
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
