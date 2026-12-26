import type { ReactNode } from "react";

/**
 * "This account can't open Acme" (#5958, dq3Yp4PywsnN2wrB v8). `email` is the
 * account the server just refused; without one that sentence is left out.
 */
export function NoAccessScreen({
  name,
  email,
  action,
}: {
  name: string;
  email?: string;
  action: ReactNode;
}) {
  return (
    <>
      <h1>This account can't open {name}</h1>
      <p className="lead">
        {email && (
          <>
            You logged in as <b>{email}</b>.{" "}
          </>
        )}
        Ask an admin to invite you, or use the account your invite went to.
      </p>
      <div className="stack">{action}</div>
    </>
  );
}
