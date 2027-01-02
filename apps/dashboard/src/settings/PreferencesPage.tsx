// #6175: Settings > Preferences when `settings.redesign` is ON (DoR widakdCKUc6oJrxy v8).
// Always visible to every signed-in non-guest member. Holds Appearance (Light / Dark / System),
// Opening links (Desktop app handoff when available), Capture (Email capture + Browser extension),
// and Keyboard shortcuts.

import {
  APP_COMMAND_PALETTE_FLAG,
  isMacPlatform,
  SETTINGS_REDESIGN_FLAG,
} from "@oa/shared";
import { useRef, useState, useSyncExternalStore } from "react";
import { useFlag } from "../api/useFlag";
import {
  Preferences as LegacyPreferences,
  OpeningLinksSection,
  usePreferencesAvailable,
} from "../handoff/Handoff";
import { setShortcutsEnabled, useShortcutsEnabled } from "../layout/shortcuts";
import { useDocumentTitle } from "../layout/useDocumentTitle";
import { saveTheme, type ThemePreference, themePreference } from "../theme";
import { BrowserClipCard } from "./BrowserClipCard";
import { EmailCaptureCard } from "./EmailCaptureCard";
import { Switch } from "./spaces/Switch";
import { errorText, SettingsCard, SettingsPageHead, STACK } from "./ui";

const THEME_CHOICES = ["light", "dark", "system"] as const;
const THEME_LABELS: Record<ThemePreference, string> = {
  light: "Light",
  dark: "Dark",
  system: "System",
};

function subscribeTheme(update: () => void) {
  const observer = new MutationObserver(update);
  observer.observe(document.documentElement, {
    attributeFilter: ["data-theme"],
  });
  return () => observer.disconnect();
}

function AppearanceCard() {
  const selected = useSyncExternalStore(subscribeTheme, themePreference);
  const [failed, setFailed] = useState<ThemePreference | null>(null);
  const group = useRef<HTMLDivElement>(null);

  function choose(next: ThemePreference) {
    const saved = next === selected || saveTheme(next);
    setFailed(saved ? null : next);
    group.current
      ?.querySelectorAll("button")
      [THEME_CHOICES.indexOf(saved ? next : selected)]?.focus({
        preventScroll: true,
      });
  }

  return (
    <SettingsCard
      id="oa-pref-appearance"
      title="Appearance"
      subtitle="Choose how Open Artifacts renders on this device."
      action={
        <div
          className="oa-sr-seg-group"
          role="radiogroup"
          aria-label="Appearance"
          ref={group}
          onKeyDown={(event) => {
            const index = THEME_CHOICES.indexOf(selected);
            let next: ThemePreference;
            switch (event.key) {
              case "Home":
                next = THEME_CHOICES[0];
                break;
              case "End":
                next = THEME_CHOICES[THEME_CHOICES.length - 1];
                break;
              case "ArrowUp":
              case "ArrowLeft":
                next =
                  THEME_CHOICES[
                    (index + THEME_CHOICES.length - 1) % THEME_CHOICES.length
                  ];
                break;
              case "ArrowDown":
              case "ArrowRight":
                next = THEME_CHOICES[(index + 1) % THEME_CHOICES.length];
                break;
              default:
                return;
            }
            event.preventDefault();
            choose(next);
          }}
        >
          {THEME_CHOICES.map((choice) => (
            // biome-ignore lint/a11y/useSemanticElements: segmented theme radio group with roving tabindex
            <button
              key={choice}
              type="button"
              role="radio"
              className="oa-sr-seg-btn"
              aria-checked={selected === choice}
              tabIndex={selected === choice ? 0 : -1}
              onClick={() => choose(choice)}
            >
              {THEME_LABELS[choice]}
            </button>
          ))}
        </div>
      }
    >
      <p className="m-0 text-[length:var(--oa-text-xs)] text-muted-foreground">
        {selected === "system"
          ? "Follows your system appearance."
          : "Overrides your system appearance."}{" "}
        Only on this browser.
      </p>
      {failed && (
        <div role="alert" className={`flex items-center gap-2 ${errorText}`}>
          <span>
            Couldn’t save appearance. Your last choice is still active.
          </span>
          <button
            type="button"
            className="underline"
            onClick={() => choose(failed)}
          >
            Retry
          </button>
        </div>
      )}
    </SettingsCard>
  );
}

function getShortcuts() {
  const mod = isMacPlatform() ? "⌘" : "Ctrl";
  return [
    { label: "Open command palette", keys: [mod, "K"] },
    { label: "Go to Inbox", keys: ["G", "I"] },
    { label: "Go to Library", keys: ["G", "L"] },
    { label: "Copy link to selected item", keys: ["C"] },
  ] as const;
}

function KeyboardShortcutsCard() {
  const rollout = useFlag(APP_COMMAND_PALETTE_FLAG);
  const enabled = useShortcutsEnabled();
  const [failed, setFailed] = useState(false);

  if (!rollout) return null;
  const toggle = () => setFailed(!setShortcutsEnabled(!enabled));
  const shortcuts = getShortcuts();

  return (
    <SettingsCard
      id="oa-pref-shortcuts"
      title="Keyboard shortcuts"
      subtitle="Turn on Cmd/Ctrl+K for the command palette, G chords for navigation, and single-key actions. Esc always works."
      action={
        <Switch
          label="Keyboard shortcuts"
          checked={enabled}
          onChange={toggle}
        />
      }
    >
      {failed && (
        <div role="alert" className={`flex items-center gap-2 ${errorText}`}>
          <span>
            Couldn’t save shortcuts. Your previous setting is still active.
          </span>
          <button type="button" className="underline" onClick={toggle}>
            Retry
          </button>
        </div>
      )}
      <div className="divide-y divide-[var(--oa-divider)]">
        {shortcuts.map((s) => (
          <div
            key={s.label}
            className="flex items-center justify-between gap-3 py-2.5 first:pt-0 last:pb-0"
          >
            <span className="text-[length:var(--oa-text-sm)] font-medium text-foreground">
              {s.label}
            </span>
            <span className="flex items-center gap-1.5">
              {s.keys.map((k) => (
                <span key={k} className="oa-sr-kbd">
                  {k}
                </span>
              ))}
            </span>
          </div>
        ))}
      </div>
    </SettingsCard>
  );
}

export function PreferencesPage() {
  const redesign = useFlag(SETTINGS_REDESIGN_FLAG);
  const handoffAvailable = usePreferencesAvailable();
  useDocumentTitle(redesign ? "Preferences" : null);

  if (!redesign) return <LegacyPreferences />;

  return (
    <div className={STACK} data-preferences-redesign="">
      <SettingsPageHead
        title="Preferences"
        subtitle="Personal display settings, keyboard navigation, link handling, and capture tools."
      />
      <AppearanceCard />
      {handoffAvailable && (
        <SettingsCard
          id="oa-pref-links"
          title="Opening links"
          subtitle="Control whether artifact links open in your browser or the Desktop app."
        >
          <OpeningLinksSection />
        </SettingsCard>
      )}
      <EmailCaptureCard />
      <BrowserClipCard />
      <KeyboardShortcutsCard />
    </div>
  );
}
