// #2520, Settings > Login (owners and admins): how people log in, who can get
// in (invites, and the domain join), and what members and guests are. Design's
// screens A and B. The data is PROVISIONAL (api/loginSettings.ts).
import type { Me } from "@oa/shared";
import { Badge, Button, Input, Label } from "@oa/ui/shadcn";
import { type ReactNode, useEffect, useState } from "react";
import { useAuthProviders } from "../api/auth";
import {
  type LoginSettings,
  putSeatLimit,
  useLoginSettings,
  useSetLoginSettings,
} from "../api/loginSettings";
import { useMe } from "../auth/useMe";
import { LoadError } from "../layout/LoadError";
import { Notice } from "../layout/Notice";
import { useDocumentTitle } from "../layout/useDocumentTitle";
import { ConfirmDialog } from "./ConfirmDialog";
import { joinBody, useDomainJoin } from "./domainJoin";
import {
  AUTH_DOMAINS_DOC,
  DOMAIN_OFF,
  DOMAIN_ON,
  domainList,
  LOGIN,
  SEAT_LIMIT,
  saveLine,
  seatPrice,
} from "./loginCopy";
import { Switch } from "./spaces/Switch";
import { errorText, muted, SettingsCard, STACK } from "./ui";

const TONE = {
  ok: "border-transparent bg-[var(--oa-success-soft)] text-[var(--oa-success)]",
  warn: "border-transparent bg-[var(--oa-warning-soft)] text-[var(--oa-warning)]",
  plain: "text-muted-foreground",
} as const;

export function Pill({
  tone,
  children,
}: {
  tone: keyof typeof TONE;
  children: string;
}) {
  return (
    <Badge variant="outline" className={`flex-none ${TONE[tone]}`}>
      {children}
    </Badge>
  );
}

/** The domain, as a chip; muted while the join is off. Long names wrap. */
export function DomainChip({
  name,
  muted: dim,
}: {
  name: string;
  muted?: boolean;
}) {
  return (
    <span
      className={`inline-block max-w-full rounded-sm border border-border px-[6px] py-[1px] font-mono text-[length:var(--oa-text-xs)] [overflow-wrap:anywhere] ${dim ? "text-muted-foreground" : "bg-secondary text-foreground"}`}
    >
      {name}
    </span>
  );
}

/** Title and lines on the left, the pill or switch at the right edge (phones too). */
function Row({
  id,
  title,
  children,
  end,
}: {
  id: string;
  title: string;
  children?: ReactNode;
  end?: ReactNode;
}) {
  return (
    <div
      data-row={id}
      className="flex items-start justify-between gap-[var(--oa-space-3)] border-0 border-t border-border pt-[var(--oa-space-3)] first:border-t-0 first:pt-0"
    >
      <div className="grid min-w-0 gap-[2px]">
        <b
          id={`oa-login-${id}`}
          className="text-[length:var(--oa-text-sm)] font-medium"
        >
          {title}
        </b>
        {children}
      </div>
      {end && <div className="flex flex-none items-center pt-[1px]">{end}</div>}
    </div>
  );
}

const Line = ({ children, id }: { children: ReactNode; id?: string }) => (
  <p id={id} className={`m-0 ${muted}`}>
    {children}
  </p>
);

/** What the page shows, derived from the settings and what the app knows. */
export type LoginView = {
  scope: "team" | "solo" | "self_hosted";
  methods: { google: boolean; email: boolean };
  /** The domain the switch is about; null when there is none (a Gmail owner). */
  domain: string | null;
  /** #2580: what one member adds a month ("$10", Business "$25"). */
  price: string;
};

export const loginView = (
  s: LoginSettings,
  me: Me,
  providers: readonly string[],
): LoginView => ({
  scope: !s.editable
    ? "self_hosted"
    : me.instance.billing?.tier === "solo"
      ? "solo"
      : "team",
  methods: {
    google: providers.includes("google"),
    email: providers.includes("email"),
  },
  domain: s.provable ?? s.domains[0] ?? null,
  price: seatPrice(me.instance.billing?.tier),
});

export function Login() {
  useDocumentTitle("Login");
  const state = useMe();
  const me = state.status === "authed" ? state.me : null;
  const q = useLoginSettings(!!me);
  const providers = useAuthProviders(!!me);
  if (!me) return null;
  if (q.isError)
    return (
      <LoadError
        title="Couldn't load login settings."
        error={q.error}
        onRetry={() => void q.refetch()}
        busy={q.isFetching}
      />
    );
  if (!q.data || !providers.data) return null;
  const s = q.data;
  const v = loginView(
    s,
    me,
    providers.data.providers.map((p) => p.id),
  );
  // A capped owner acts as an admin, as on Members.
  const owner = me.user.role === "owner" && me.auth?.cap == null;
  return (
    <div className={STACK}>
      <Methods v={v} instance={me.instance.name} />
      {v.scope !== "solo" && <Who s={s} v={v} owner={owner} />}
      {v.scope !== "solo" && <Roles />}
    </div>
  );
}

function Methods({ v, instance }: { v: LoginView; instance: string }) {
  const pill = (on: boolean) => (
    <Pill tone={on ? "ok" : "plain"}>{on ? LOGIN.pillOn : LOGIN.pillOff}</Pill>
  );
  return (
    <SettingsCard
      id="oa-login-methods"
      title={LOGIN.methodsTitle}
      subtitle={LOGIN.methodsSub(instance, v.methods)}
    >
      <Row id="google" title={LOGIN.google} end={pill(v.methods.google)}>
        <Line>{LOGIN.googleLine}</Line>
      </Row>
      <Row id="email" title={LOGIN.email} end={pill(v.methods.email)}>
        <Line>{LOGIN.emailLine}</Line>
      </Row>
      <p className={`m-0 ${muted}`}>{LOGIN.methodsNote}</p>
    </SettingsCard>
  );
}

function Who({
  s,
  v,
  owner,
}: {
  s: LoginSettings;
  v: LoginView;
  owner: boolean;
}) {
  return (
    <SettingsCard
      id="oa-login-who"
      title={LOGIN.whoTitle}
      subtitle={LOGIN.whoSub}
    >
      <Row
        id="invited"
        title={LOGIN.invited}
        end={<Pill tone="ok">{LOGIN.pillAlways}</Pill>}
      >
        <Line>{LOGIN.invitedLine(v.methods)}</Line>
      </Row>
      <DomainRow s={s} v={v} owner={owner} />
    </SettingsCard>
  );
}

function DomainRow({
  s,
  v,
  owner,
}: {
  s: LoginSettings;
  v: LoginView;
  owner: boolean;
}) {
  const [asking, setAsking] = useState<"on" | "off" | null>(null);
  const join = useDomainJoin();
  // #2580: turning the join on asks for a limit, members + 10 by default.
  const [onLimit, setOnLimit] = useState(() =>
    String(s.seatLimit ?? defaultLimit(s.members)),
  );
  const onLimitN = parseLimit(onLimit);
  // Back from the login: ask again; nothing is sent until the owner confirms.
  const resume = owner && !s.autoJoin && join.resume !== null;
  useEffect(() => {
    if (resume) setAsking("on");
  }, [resume]);

  if (v.scope === "self_hosted")
    return (
      <Row
        id="domain"
        title={LOGIN.domain}
        end={<Pill tone="plain">{LOGIN.pillSetup}</Pill>}
      >
        <Line>{LOGIN.domainLine}</Line>
        <Line>{LOGIN.selfHosted}</Line>
        {s.domains.length > 0 && (
          <div className="flex flex-wrap gap-[var(--oa-space-1)]">
            {s.domains.map((d) => (
              <DomainChip key={d} name={d} />
            ))}
          </div>
        )}
        <Line>
          {LOGIN.selfHostedChange} <code>{LOGIN.selfHostedFlag}</code>{" "}
          {LOGIN.selfHostedAt}{" "}
          <a
            href={AUTH_DOMAINS_DOC}
            target="_blank"
            rel="noopener"
            className="underline"
          >
            {LOGIN.selfHostedHow}
          </a>
        </Line>
      </Row>
    );

  if (!v.domain)
    return (
      <Row
        id="domain"
        title={LOGIN.domain}
        end={
          <Switch
            label={LOGIN.domain}
            checked={false}
            disabled
            describedBy="oa-login-domain-why"
            onChange={() => {}}
          />
        }
      >
        <Line>{LOGIN.domainLine}</Line>
        <Line id="oa-login-domain-why">{LOGIN.unavailable}</Line>
      </Row>
    );

  const name = v.domain;
  const note = saveLine(join.state, join.unproven, s.provable);
  return (
    <>
      <Row
        id="domain"
        title={LOGIN.domain}
        end={
          owner ? (
            <Switch
              id="oa-login-domain-switch"
              label={LOGIN.domain}
              checked={s.autoJoin}
              // domain_unproven: turning on again would resend it.
              disabled={join.busy || (join.locked && !s.autoJoin)}
              describedBy="oa-login-domain-state"
              onChange={(next) => setAsking(next ? "on" : "off")}
            />
          ) : (
            <Pill tone={s.autoJoin ? "ok" : "plain"}>
              {s.autoJoin ? LOGIN.pillOn : LOGIN.pillOff}
            </Pill>
          )
        }
      >
        <Line>{LOGIN.domainLine}</Line>
        <div className="flex flex-wrap gap-[var(--oa-space-1)]">
          <DomainChip name={name} muted={!s.autoJoin} />
        </div>
        <Line id="oa-login-domain-state">
          {s.autoJoin ? LOGIN.domainFrom : LOGIN.domainOff}
        </Line>
        {note && (
          <p
            role={note.error ? "alert" : "status"}
            className={`m-0 ${note.error ? errorText : muted}`}
          >
            {note.text}
          </p>
        )}
        {s.autoJoin && <SeatLimitField s={s} v={v} owner={owner} />}
      </Row>
      <ConfirmDialog
        open={asking === "on"}
        onClose={() => {
          setAsking(null);
          join.dismissResume();
        }}
        title={DOMAIN_ON.title(name)}
        body={
          <>
            <p className="m-0">{DOMAIN_ON.body(name)}</p>
            <Notice tone="warning" compact>
              {DOMAIN_ON.warn}
            </Notice>
            <LimitInput
              id="oa-login-seat-limit-on"
              value={onLimit}
              onChange={setOnLimit}
              price={v.price}
              members={s.members}
            />
            <p className={`m-0 ${muted}`}>{DOMAIN_ON.again}</p>
          </>
        }
        confirm={DOMAIN_ON.confirm}
        disabled={onLimitN === null}
        onConfirm={() => {
          if (onLimitN !== null) join.change(joinBody(s, true, onLimitN));
        }}
      />
      <ConfirmDialog
        open={asking === "off"}
        onClose={() => setAsking(null)}
        title={DOMAIN_OFF.title(name)}
        body={
          <p className="m-0">
            {DOMAIN_OFF.body(
              name,
              s.joined,
              s.domains.length ? domainList(s.domains) : name,
            )}
          </p>
        }
        confirm={DOMAIN_OFF.confirm}
        onConfirm={() => join.change(joinBody(s, false))}
      />
    </>
  );
}

const LIMIT_MAX = 100_000;
/** #2580: the default limit, members now + 10 (the server's SEAT_LIMIT_HEADROOM). */
const defaultLimit = (members: number) => members + 10;
/** A whole number from 1 to LIMIT_MAX, else null. */
const parseLimit = (raw: string): number | null => {
  const t = raw.trim();
  if (!/^\d+$/.test(t)) return null;
  const n = Number(t);
  return n >= 1 && n <= LIMIT_MAX ? n : null;
};

/** The limit's label, number box, help and member count (#2580). */
function LimitInput({
  id,
  value,
  onChange,
  price,
  members,
  disabled,
}: {
  id: string;
  value: string;
  onChange: (v: string) => void;
  price: string;
  members: number;
  disabled?: boolean;
}) {
  const bad = parseLimit(value) === null;
  return (
    <div className="grid gap-[var(--oa-space-1)]">
      <Label htmlFor={id}>{SEAT_LIMIT.label}</Label>
      <Input
        id={id}
        type="number"
        inputMode="numeric"
        min={1}
        max={LIMIT_MAX}
        step={1}
        value={value}
        disabled={disabled}
        aria-invalid={bad || undefined}
        aria-describedby={`${id}-help`}
        onChange={(e) => onChange(e.target.value)}
        className="w-[10ch]"
      />
      <p id={`${id}-help`} className={`m-0 ${muted}`}>
        {SEAT_LIMIT.help(price)} {SEAT_LIMIT.now(members)}
      </p>
      {bad && (
        <p role="alert" className={`m-0 ${errorText}`}>
          {SEAT_LIMIT.invalid}
        </p>
      )}
    </div>
  );
}

/** #2580: the limit while the join is on. The owner changes it; an admin sees it. */
function SeatLimitField({
  s,
  v,
  owner,
}: {
  s: LoginSettings;
  v: LoginView;
  owner: boolean;
}) {
  const set = useSetLoginSettings();
  // null: none saved (the join was on before #2580); the box suggests one.
  const saved = s.seatLimit;
  const [value, setValue] = useState(String(saved ?? defaultLimit(s.members)));
  const [state, setState] = useState<"idle" | "saving" | "saved" | "failed">(
    "idle",
  );
  const n = parseLimit(value);
  if (!owner)
    return (
      <Line id="oa-login-seat-limit">
        {saved === null
          ? SEAT_LIMIT.unsetAdmin
          : `${SEAT_LIMIT.label}: ${saved}.`}{" "}
        {SEAT_LIMIT.now(s.members)} {SEAT_LIMIT.ownerOnly}
      </Line>
    );
  const save = async () => {
    if (n === null) return;
    setState("saving");
    try {
      set(await putSeatLimit(n));
      setState("saved");
    } catch {
      setState("failed");
    }
  };
  return (
    <form
      className="grid gap-[var(--oa-space-2)] pt-[var(--oa-space-2)]"
      onSubmit={(e) => {
        e.preventDefault();
        void save();
      }}
    >
      {saved === null && (
        <p id="oa-login-seat-limit-unset" className={`m-0 ${muted}`}>
          {SEAT_LIMIT.unset}
        </p>
      )}
      <LimitInput
        id="oa-login-seat-limit"
        value={value}
        onChange={(x) => {
          setValue(x);
          setState("idle");
        }}
        price={v.price}
        members={s.members}
        disabled={state === "saving"}
      />
      <div className="flex items-center gap-[var(--oa-space-2)]">
        <Button
          type="submit"
          size="sm"
          variant="outline"
          disabled={n === null || n === saved || state === "saving"}
        >
          {SEAT_LIMIT.save}
        </Button>
        {state === "saved" && (
          <span role="status" className={muted}>
            {SEAT_LIMIT.saved}
          </span>
        )}
        {state === "failed" && (
          <span role="alert" className={errorText}>
            {SEAT_LIMIT.failed}
          </span>
        )}
      </div>
    </form>
  );
}

function Roles() {
  const box = (title: string, line: string) => (
    <div className="grid content-start gap-[2px] rounded-md border border-border p-[var(--oa-space-3)]">
      <b className="text-[length:var(--oa-text-sm)] font-medium">{title}</b>
      <p className={`m-0 ${muted}`}>{line}</p>
    </div>
  );
  return (
    <SettingsCard id="oa-login-roles" title={LOGIN.rolesTitle}>
      <div className="grid grid-cols-2 gap-[var(--oa-space-3)] max-[600px]:grid-cols-1">
        {box(LOGIN.member, LOGIN.memberLine)}
        {box(LOGIN.guest, LOGIN.guestLine)}
      </div>
    </SettingsCard>
  );
}
