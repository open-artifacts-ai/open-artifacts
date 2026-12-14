import type { ReactNode } from "react";
import type { DesktopOs, DesktopTheme } from "../types.ts";
import { OaMark } from "./Icons.tsx";

export interface SoloShellProps {
  os: DesktopOs;
  theme: DesktopTheme;
  /** Accessible name of the screen. */
  label: string;
  /** Extra class on the shell, to scope a screen's own rules. */
  className?: string;
  /** 540px card instead of 440px. */
  wide?: boolean;
  /** 740px card for onboarding. */
  full?: boolean;
  /** Extra class on the card, for a screen's own card width. */
  cardClassName?: string;
  /**
   * Draws the regular title bar with this name in it, on both systems, in
   * place of the seamless bar (the full-window recovery cards, DoR v11 #7).
   */
  barTitle?: string;
  titlebarAccessory?: ReactNode;
  panel?: boolean;
  onBack?: () => void;
  children: ReactNode;
  onWindowMinimize?: () => void;
  onWindowMaximize?: () => void;
  onWindowClose?: () => void;
}

/**
 * Full-window shell for the screens that show one centered card (Sign-In and
 * the 1-Click Connect onboarding, with or without detected apps), ported from
 * Edge-States Companion DoR v5 and v7 (`8JEC9LSv77PPVd8a`).
 *
 * The real OS window already has its own buttons, so the card carries no
 * title bar of its own. The shell keeps one seamless 40px bar across the top
 * as the drag region: empty beside the macOS buttons, and on Windows a small
 * mark and name on the left with the caption controls on the right.
 */
export function SoloShell({
  os,
  theme,
  label,
  className,
  wide = false,
  full = false,
  cardClassName,
  barTitle,
  titlebarAccessory,
  panel,
  onBack,
  children,
  onWindowMinimize,
  onWindowMaximize,
  onWindowClose,
}: SoloShellProps) {
  return (
    <section
      className={`oa-win oa-solo-shell${className ? ` ${className}` : ""}`}
      data-os={os}
      data-theme={theme}
      aria-label={label}
    >
      <header className={`oa-titlebar ${barTitle ? "titled" : "seamless"}`}>
        <div className="oa-tb-left">
          <div className="oa-mac-lights" aria-hidden="true">
            <span className="oa-ml r" />
            <span className="oa-ml y" />
            <span className="oa-ml g" />
          </div>
          {barTitle ? (
            <span className="oa-solo-title">
              {panel &&
                (onBack ? (
                  <button
                    type="button"
                    aria-label="Back to workspace"
                    title="Back to workspace"
                    onClick={onBack}
                  >
                    <OaMark size={15} />
                  </button>
                ) : (
                  <OaMark size={15} />
                ))}
              {panel ? <strong>{barTitle}</strong> : barTitle}
            </span>
          ) : (
            os === "win" && (
              <span className="oa-solo-brand">
                <OaMark size={14} />
                <span>Open Artifacts</span>
              </span>
            )
          )}
        </div>
        {titlebarAccessory}
        <div className="oa-win-ctl">
          <button
            type="button"
            aria-label="Minimize window"
            disabled={!onWindowMinimize}
            onClick={onWindowMinimize}
          >
            &#8722;
          </button>
          <button
            type="button"
            aria-label="Maximize window"
            disabled={!onWindowMaximize}
            onClick={onWindowMaximize}
          >
            &#9633;
          </button>
          <button
            type="button"
            aria-label="Close window"
            disabled={!onWindowClose}
            onClick={onWindowClose}
          >
            &#10005;
          </button>
        </div>
      </header>
      {panel ? (
        children
      ) : (
        <div className="oa-solo-stage">
          <div
            className={`oa-solo-card${full ? " onboard-full" : wide ? " wide" : ""}${cardClassName ? ` ${cardClassName}` : ""}`}
          >
            {children}
          </div>
        </div>
      )}
    </section>
  );
}
