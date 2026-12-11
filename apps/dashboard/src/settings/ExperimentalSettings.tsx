// Settings > Experimental (#4308): Owners and Admins turn curated beta
// features on for the whole workspace. Design of Record: KYp9xQ6zYJd1Jscu v2
// (https://artifacts.leourbina.com/a/KYp9xQ6zYJd1Jscu), its markup and copy
// ported here; experimental.css carries its styles.

import {
  type EarlyAccessFeature,
  type EarlyAccessPatch,
  ESIGNING_FLAG,
  INLINE_EDIT_FLAG,
  isRuntimeFlagKey,
  MEMORY_FLAG,
  RUNTIME_FLAG_CATALOG,
  SLIDES_MANUAL_EDIT_FLAG,
} from "@oa/shared";
import { Button, Card, CardContent, Skeleton } from "@oa/ui/shadcn";
import {
  CircleAlert,
  CircleCheckBig,
  FlaskConical,
  Lock,
  MessageSquare,
  ShieldCheck,
} from "lucide-react";
import { type ReactNode, useState } from "react";
import {
  dependentsOf,
  useEarlyAccess,
  useEarlyAccessPatch,
} from "../api/earlyAccess";
import { useMe } from "../auth/useMe";
import { Notice } from "../layout/Notice";
import { SUPPORT_EMAIL } from "../layout/PlanBanner";
import { useDocumentTitle } from "../layout/useDocumentTitle";
import { Switch } from "./spaces/Switch";
import { CARD, GAP, INSET, STACK } from "./ui";
import "./experimental.css";

const ICON = { strokeWidth: 1.8, "aria-hidden": true } as const;

/** What stays behind when a feature goes off, as the design names it. */
const KEPT: Record<string, string> = {
  "design.enabled": "canvas items",
  [MEMORY_FLAG]: "saved memories",
  [INLINE_EDIT_FLAG]: "edited pages",
  "slides.enabled": "slide decks",
  [SLIDES_MANUAL_EDIT_FLAG]: "slide decks",
  [ESIGNING_FLAG]: "signed documents",
  "folders.enabled": "folders",
};
const kept = (key: string) =>
  KEPT[key] ? `Existing ${KEPT[key]} stay` : "Existing work stays";

/** A flag's name when the list doesn't carry it (a paused or GA parent). */
function titleOf(key: string, features: readonly EarlyAccessFeature[]) {
  const listed = features.find((f) => f.key === key);
  if (listed) return listed.title;
  if (!isRuntimeFlagKey(key)) return key;
  const entry = RUNTIME_FLAG_CATALOG[key];
  return entry.tier === "beta" ? entry.title : key;
}

const feedbackHref = (title: string) =>
  `mailto:${SUPPORT_EMAIL}?subject=${encodeURIComponent(`Feedback: ${title} (Experimental)`)}`;

type Failure = { label: string; patch: EarlyAccessPatch; key: string };
type TurnedOff = { key: string; message: string; restore: string[] };

export function ExperimentalSettings() {
  useDocumentTitle("Experimental");
  const state = useMe();
  const me = state.status === "authed" ? state.me : null;
  // A parent the list doesn't carry: GA (on in /me) or paused (off).
  const outside = (key: string) =>
    isRuntimeFlagKey(key) && me?.flags[key] === true;
  const q = useEarlyAccess();
  const patch = useEarlyAccessPatch(outside);
  const [saving, setSaving] = useState<ReadonlySet<string>>(new Set());
  const [failure, setFailure] = useState<Failure | null>(null);
  const [turnedOff, setTurnedOff] = useState<TurnedOff | null>(null);

  const run = (key: string, label: string, body: EarlyAccessPatch) => {
    setFailure(null);
    setSaving((s) => new Set(s).add(key));
    patch
      .mutateAsync(body)
      .catch(() => {
        setFailure({ key, label, patch: body });
        setTurnedOff((t) => (t?.key === key ? null : t));
      })
      .finally(() =>
        setSaving((s) => {
          const next = new Set(s);
          next.delete(key);
          return next;
        }),
      );
  };

  if (q.isError && !q.data)
    return (
      <Notice
        tone="danger"
        title="Couldn't load experimental features"
        icon={<CircleAlert {...ICON} />}
        action={
          <Button variant="outline" size="sm" onClick={() => void q.refetch()}>
            Retry
          </Button>
        }
      />
    );
  if (!q.data)
    return (
      <div className={STACK} aria-busy="true">
        <span className="sr-only">Loading…</span>
        <Skeleton className="h-[96px] rounded-xl" />
        <Skeleton className="h-[280px] rounded-xl" />
      </div>
    );

  const { autoEnroll, features } = q.data;
  const active = features.filter((f) => f.enabled).length;
  const parentOn = (key: string) => {
    const parent = features.find((f) => f.key === key);
    return parent ? parent.enabled : outside(key);
  };

  const toggleAuto = (next: boolean) => {
    setTurnedOff(null);
    run("auto", "Auto-enroll", { autoEnroll: next });
  };

  const toggle = (f: EarlyAccessFeature, next: boolean) => {
    if (next) {
      if (turnedOff?.key === f.key) setTurnedOff(null);
    } else {
      const deps = dependentsOf(features, f.key)
        .map((k) => features.find((x) => x.key === k))
        .filter((d): d is EarlyAccessFeature =>
          Boolean(d?.enabled && d.lockedBy === null),
        );
      setTurnedOff({
        key: f.key,
        restore: [f.key, ...deps.map((d) => d.key)],
        message: deps.length
          ? `Turned off ${f.title} and ${deps.map((d) => d.title).join(", ")}. ${kept(f.key)} safe and readable.`
          : `Turned off for your workspace. ${kept(f.key)} safe and readable.`,
      });
    }
    run(f.key, f.title, { flags: { [f.key]: next } });
  };

  const undo = (t: TurnedOff) => {
    setTurnedOff(null);
    run(t.key, titleOf(t.key, features), {
      flags: Object.fromEntries(t.restore.map((k) => [k, true])),
    });
  };

  const errorNotice = failure && (
    <Notice
      tone="danger"
      title="Couldn't save experimental setting"
      icon={<CircleAlert {...ICON} />}
      action={
        <Button
          variant="outline"
          size="sm"
          onClick={() => run(failure.key, failure.label, failure.patch)}
        >
          Retry
        </Button>
      }
    >
      Couldn't save your change for {failure.label}. Your previous setting was
      kept.
    </Notice>
  );

  return (
    <>
      <div className="xp-intro">
        <p>
          Try experimental features early for everyone in your workspace.
          Features here may change.
        </p>
        {features.length > 0 && (
          <span className="xp-active-count">
            <span className="xp-active-dot" />
            <span>
              {active} of {features.length} active
            </span>
          </span>
        )}
      </div>
      <div className={STACK}>
        <XpCard labelledBy="xp-auto-title">
          <div className="xp-auto-row">
            <div className="xp-auto-left">
              <span className="xp-auto-ico" aria-hidden="true">
                <FlaskConical {...ICON} />
              </span>
              <div className="xp-head-text">
                <h2 id="xp-auto-title" className="xp-card-title">
                  Auto-enroll in new experimental features
                </h2>
                <p id="xp-auto-help" className="xp-card-sub">
                  Turn on new previews automatically for your workspace as they
                  launch. You can still turn off any individual feature below.
                </p>
                {autoEnroll && (
                  <div className="xp-auto-note">
                    <CircleCheckBig {...ICON} />
                    <span>
                      Auto-enroll is on. New experimental features will activate
                      automatically.
                    </span>
                  </div>
                )}
              </div>
            </div>
            <span className="xp-switch">
              <Switch
                label="Auto-enroll in new experimental features"
                labelledBy="xp-auto-title"
                describedBy="xp-auto-help"
                checked={autoEnroll}
                disabled={saving.has("auto")}
                onChange={toggleAuto}
              />
            </span>
          </div>
        </XpCard>

        {features.length === 0 ? (
          <>
            {errorNotice}
            <XpCard labelledBy="xp-empty-title">
              <div className="xp-empty">
                <span className="xp-empty-ico" aria-hidden="true">
                  <CircleCheckBig {...ICON} />
                </span>
                <h3 id="xp-empty-title">
                  All current features are now generally available
                </h3>
                <p>
                  There are no experimental features open right now. Keep
                  Auto-enroll on above to try the next wave automatically when
                  it launches.
                </p>
              </div>
            </XpCard>
          </>
        ) : (
          <XpCard labelledBy="xp-list-title">
            <div className="xp-head-text">
              <h2 id="xp-list-title" className="xp-card-title">
                Available features
              </h2>
              <p className="xp-card-sub">
                Changes apply to everyone in{" "}
                {me?.instance.name ?? "your workspace"} right away. Turning a
                feature off never deletes existing work.
              </p>
            </div>
            {errorNotice}
            <div className="xp-list">
              {features.map((f) => (
                <FeatureRow
                  key={f.key}
                  f={f}
                  autoEnroll={autoEnroll}
                  saving={saving.has(f.key)}
                  missingParent={f.requires.find((p) => !parentOn(p)) ?? null}
                  parentListed={(p) => features.some((x) => x.key === p)}
                  titleOf={(k) => titleOf(k, features)}
                  turnedOff={turnedOff?.key === f.key ? turnedOff : null}
                  onToggle={(next) => toggle(f, next)}
                  onUndo={undo}
                />
              ))}
            </div>
          </XpCard>
        )}
      </div>
    </>
  );
}

function XpCard({
  labelledBy,
  children,
}: {
  labelledBy: string;
  children: ReactNode;
}) {
  return (
    <section aria-labelledby={labelledBy} className="min-w-0">
      <Card className={CARD}>
        <CardContent className={`grid min-w-0 ${GAP} ${INSET}`}>
          {children}
        </CardContent>
      </Card>
    </section>
  );
}

function FeatureRow({
  f,
  autoEnroll,
  saving,
  missingParent,
  parentListed,
  titleOf,
  turnedOff,
  onToggle,
  onUndo,
}: {
  f: EarlyAccessFeature;
  autoEnroll: boolean;
  saving: boolean;
  /** The first required feature that is off, if any. */
  missingParent: string | null;
  parentListed: (key: string) => boolean;
  titleOf: (key: string) => string;
  turnedOff: TurnedOff | null;
  onToggle: (next: boolean) => void;
  onUndo: (t: TurnedOff) => void;
}) {
  const locked = f.lockedBy !== null;
  const blocked = !locked && missingParent !== null;
  const free = !locked && !blocked;
  const inherited = free && autoEnroll && f.choice === null;
  const optedOut = free && autoEnroll && f.choice === "off";
  const lbl = `xp-lbl-${f.key}`;
  const desc = `xp-desc-${f.key}`;

  let note: ReactNode = null;
  if (locked)
    note = (
      <div className="xp-note">
        <Lock {...ICON} />
        <span>
          {f.lockedBy === "operator"
            ? `${f.enabled ? "Enabled" : "Turned off"} by your server configuration (FLAG_OVERRIDES). Contact your operator to change.`
            : "Already on for your workspace through a staged rollout."}
        </span>
      </div>
    );
  else if (blocked && missingParent && parentListed(missingParent))
    note = (
      <div className="xp-note">
        <Lock {...ICON} />
        <span>
          Turn on <strong>{titleOf(missingParent)}</strong> above to enable this
          feature.
        </span>
      </div>
    );
  else if (blocked && missingParent)
    // The parent is off above the workspace (a kill switch), so it isn't
    // listed and can't be turned on here.
    note = (
      <div className="xp-note xp-note-warn">
        <CircleAlert {...ICON} />
        <span>
          Needs <strong>{titleOf(missingParent)}</strong>, which is temporarily
          paused.
        </span>
      </div>
    );
  else if (turnedOff)
    note = (
      <div className="xp-safe" role="status">
        <span className="xp-safe-left">
          <ShieldCheck {...ICON} />
          <span>{turnedOff.message}</span>
        </span>
        <button
          type="button"
          className="xp-link-btn"
          onClick={() => onUndo(turnedOff)}
        >
          Undo
        </button>
      </div>
    );

  return (
    <div className="xp-row" data-feature={f.key}>
      <div className="xp-top">
        <div className="xp-info">
          <div className="xp-title-line">
            <span id={lbl} className="xp-name">
              {f.title}
            </span>
            <span
              className={`xp-pill ${f.stage === "beta" ? "xp-pill-beta" : "xp-pill-preview"}`}
            >
              {f.stage === "beta" ? "Beta" : "Preview"}
            </span>
            {f.requires.map((p) => (
              <span key={p} className="xp-pill xp-pill-dep">
                Requires {titleOf(p)}
              </span>
            ))}
            {locked && (
              <span className="xp-pill xp-pill-lock">Managed by server</span>
            )}
            {optedOut && (
              <span className="xp-pill xp-pill-optout">
                Excluded from Auto-enroll
              </span>
            )}
          </div>
          <p id={desc} className="xp-desc">
            {f.description}
          </p>
          <div className="xp-meta">
            {inherited && (
              <>
                <span>Included via Auto-enroll</span>
                <span aria-hidden="true">·</span>
              </>
            )}
            <a
              href={feedbackHref(f.title)}
              className="xp-fb"
              aria-label={`Send feedback on ${f.title}`}
            >
              <MessageSquare {...ICON} />
              <span>Send feedback</span>
            </a>
          </div>
        </div>
        <div className="xp-ctrl">
          {saving && (
            <span className="xp-saving">
              <span className="xp-spin" aria-hidden="true" />
              Saving...
            </span>
          )}
          <span className="xp-switch">
            <Switch
              label={f.title}
              labelledBy={lbl}
              describedBy={desc}
              checked={f.enabled}
              disabled={locked || blocked || saving}
              onChange={onToggle}
            />
          </span>
        </div>
      </div>
      {note}
    </div>
  );
}
