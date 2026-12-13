import type { Me } from "@oa/shared";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { z } from "zod";
import { ApiClientError, api } from "../api/client";
import { useFlag } from "../api/useFlag";
import { useRedirect } from "../auth/redirect";
import { sameOriginUrl } from "../auth/webauthn";
import { base, host, inboxKey, networkKey, networkList, revoke } from "./api";
import { Loading, Retry } from "./Pieces";

const moveSchema = z.object({
  installId: z.string().regex(/^i[a-z0-9]{11}$/),
  generation: z.coerce.number().int().positive(),
  appHost: z
    .string()
    .max(253)
    .regex(
      /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/,
    ),
});
type Move = z.infer<typeof moveSchema>;
const storageKey = "oa.sharing.confirm";
// Carry the choice through a same-tab reauthentication. Never post
// automatically, including on return from sign-in.
export function readMove(uid: string, hash: string) {
  const fragment = new URLSearchParams(hash.slice(1));
  if (fragment.has("installId")) {
    const parsed = moveSchema.safeParse(Object.fromEntries(fragment));
    return parsed.success ? parsed.data : null;
  }
  try {
    const saved = JSON.parse(sessionStorage.getItem(storageKey) ?? "null");
    if (
      saved?.uid !== uid ||
      !Number.isFinite(saved.until) ||
      saved.until <= Date.now()
    )
      return null;
    return moveSchema.parse(saved.move);
  } catch {
    return null;
  }
}
function NetworkSettings({ uid }: { uid: string }) {
  const client = useQueryClient();
  const key = networkKey(uid);
  const list = useQuery({
    queryKey: key,
    queryFn: ({ signal }) => networkList(signal),
    retry: false,
    gcTime: 0,
  });
  const remove = useMutation({
    mutationFn: revoke,
    onSuccess: async (_, id) => {
      await client.cancelQueries({ queryKey: key });
      client.setQueryData<typeof list.data>(
        key,
        (old) => old && { items: old.items.filter((x) => x.id !== id) },
      );
      void client.invalidateQueries({ queryKey: inboxKey(uid) });
    },
  });
  if (list.error instanceof ApiClientError && list.error.status === 404)
    return null;
  return (
    <section className="s-card" aria-labelledby="net-allow-h">
      <div className="s-card-bd">
        <div>
          <h2 id="net-allow-h" className="s-title">
            Outbound network for remote sharers
          </h2>
          <p className="s-sub">
            Pages shared from other instances run with outbound network off by
            default. Sharers you explicitly allowed appear here.
          </p>
        </div>
        {list.isPending ? (
          <Loading />
        ) : list.isError ? (
          <Retry
            title="Couldn’t load network preferences."
            detail="Check your connection and try again."
            retry={() => void list.refetch()}
          />
        ) : list.data.items.length === 0 ? (
          <div className="notice-box">
            No remote sharers are allowed outbound network access right now.
          </div>
        ) : (
          <div className="list-card">
            {list.data.items.map((row) => (
              <div key={row.id} className="list-row">
                <div className="row-info">
                  <bdi className="row-title">{row.sender}</bdi>
                  <span className="row-meta">
                    <code>{host(row.issuer)}</code>
                  </span>
                </div>
                {remove.isError && remove.variables === row.id ? (
                  <Retry
                    title="Couldn’t revoke permission."
                    detail="The preference is unchanged. External media remains blocked."
                    retry={() => remove.mutate(row.id)}
                  />
                ) : (
                  <button
                    type="button"
                    className="btn sm"
                    disabled={remove.isPending}
                    onClick={() => remove.mutate(row.id)}
                  >
                    Revoke
                  </button>
                )}
              </div>
            ))}
          </div>
        )}
      </div>
    </section>
  );
}

function Home({ me }: { me: Me }) {
  const uid = me.user.id;
  const redirect = useRedirect();
  const [move, setMove] = useState<Move | null>(() =>
    readMove(uid, location.hash),
  );
  const current = host(me.instance.appUrl);
  const signup = current.endsWith(".open-artifacts-staging.app")
    ? "https://signup.open-artifacts-staging.app/sharing"
    : "https://signup.open-artifacts.app/sharing";
  const clear = () => {
    try {
      sessionStorage.removeItem(storageKey);
    } catch {
      /* Storage can be disabled. */
    }
    history.replaceState(
      history.state,
      "",
      location.pathname + location.search,
    );
  };
  const confirm = useMutation({
    mutationFn: (choice: Move) =>
      api.send("POST", `${base}/home/confirm`, choice),
    onSuccess: clear,
    onError: (err, choice) => {
      if (!(err instanceof ApiClientError) || err.code !== "reauth_required")
        return;
      const url = sameOriginUrl(
        (err.details as { reauthUrl?: unknown })?.reauthUrl,
      );
      if (!url) return;
      try {
        sessionStorage.setItem(
          storageKey,
          JSON.stringify({ move: choice, uid, until: Date.now() + 300000 }),
        );
      } catch {
        return;
      }
      redirect(url);
    },
  });
  const sent = confirm.isSuccess;
  return (
    <div className="xshare">
      <div className="settings-col">
        <section
          className="s-card hm"
          ref={(el) => {
            if (move && el) el.scrollIntoView?.({ block: "nearest" });
          }}
        >
          <div className="s-card-bd">
            <div>
              <h2 className="s-title">
                {!move
                  ? "Where shares from other instances land"
                  : sent
                    ? "Confirmation sent"
                    : "Confirm a change to your sharing home"}
              </h2>
              <p className="s-sub">
                {!move
                  ? "Choose the workspace that receives new shares for your email address. Sign in again on Open Artifacts to review your choices."
                  : sent
                    ? "Return to Open Artifacts and finish within five minutes. Your sharing home stays the same until the change is saved."
                    : "Only confirm if you started this move. You’ll finish saving on Open Artifacts."}
              </p>
            </div>
            {move && (
              <dl className="hm-path">
                <div>
                  <dt>Current home</dt>
                  <dd>{current}</dd>
                </div>
                <div>
                  <dt>New home</dt>
                  <dd>{move.appHost}</dd>
                </div>
              </dl>
            )}
            {confirm.isPending && (
              <div aria-live="polite" aria-busy="true">
                <span className="x-wait">Sending confirmation</span>
              </div>
            )}
            {confirm.isError && (
              <div className="x-feedback" role="alert">
                Couldn’t send confirmation. Try again from your current home.
              </div>
            )}
          </div>
          {!confirm.isPending && (
            <div className="s-card-ft">
              {!move ? (
                <a
                  className="btn sm dark"
                  referrerPolicy="no-referrer"
                  href={signup}
                >
                  Manage sharing home
                </a>
              ) : sent ? (
                <a
                  className="btn sm dark"
                  referrerPolicy="no-referrer"
                  href={`${signup}#finish`}
                >
                  Return to signup
                </a>
              ) : (
                <>
                  <button
                    type="button"
                    className="btn sm"
                    onClick={() => {
                      clear();
                      setMove(null);
                      confirm.reset();
                    }}
                  >
                    Cancel
                  </button>
                  <button
                    type="button"
                    className="btn sm dark"
                    onClick={() => confirm.mutate(move)}
                  >
                    {confirm.isError ? "Retry" : "Confirm move"}
                  </button>
                </>
              )}
            </div>
          )}
        </section>
        {!move && <NetworkSettings uid={uid} />}
      </div>
    </div>
  );
}

export function SharingSettings({ me }: { me: Me }) {
  const enabled = useFlag("sharing.cross_instance");
  return enabled &&
    me.user.role !== "guest" &&
    me.instance.outsideSharing !== false ? (
    <Home me={me} key={me.user.id} />
  ) : null;
}
