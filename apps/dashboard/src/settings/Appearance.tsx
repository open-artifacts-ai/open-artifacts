import { useRef, useState, useSyncExternalStore } from "react";
import { saveTheme, type ThemePreference, themePreference } from "../theme";
import "./appearance.css";

const choices = ["system", "light", "dark"] as const;
const labels = { system: "System", light: "Light", dark: "Dark" };

// Both the palette and other tabs change the same root attribute the viewer observes.
function subscribe(update: () => void) {
  const observer = new MutationObserver(update);
  observer.observe(document.documentElement, {
    attributeFilter: ["data-theme"],
  });
  return () => observer.disconnect();
}

function Mini({ dark = false }: { dark?: boolean }) {
  return (
    <span aria-hidden="true" className={dark ? "mini dark" : "mini"}>
      <i>
        <u />
        <u />
        <u />
      </i>
      <em>
        <u />
        <u />
        <u />
        <u />
      </em>
    </span>
  );
}

export function Appearance() {
  const selected = useSyncExternalStore(subscribe, themePreference);
  const [failed, setFailed] = useState<ThemePreference | null>(null);
  const group = useRef<HTMLDivElement>(null);

  function choose(next: ThemePreference) {
    const saved = next === selected || saveTheme(next);
    setFailed(saved ? null : next);
    group.current
      ?.querySelectorAll("button")
      [choices.indexOf(saved ? next : selected)]?.focus({
        preventScroll: true,
      });
  }

  return (
    <section className="oa-appearance">
      <h3>Appearance</h3>
      <div
        className="themes"
        role="radiogroup"
        aria-label="Appearance"
        ref={group}
        onKeyDown={(event) => {
          const index = choices.indexOf(selected);
          let next: ThemePreference;
          switch (event.key) {
            case "Home":
              next = "system";
              break;
            case "End":
              next = "dark";
              break;
            case "ArrowUp":
            case "ArrowLeft":
              next = choices[(index + choices.length - 1) % choices.length];
              break;
            case "ArrowDown":
            case "ArrowRight":
              next = choices[(index + 1) % choices.length];
              break;
            default:
              return;
          }
          event.preventDefault();
          choose(next);
        }}
      >
        {choices.map((choice) => (
          // biome-ignore lint/a11y/useSemanticElements: v1 radio tiles contain the split preview and use roving focus.
          <button
            type="button"
            key={choice}
            role="radio"
            aria-checked={selected === choice}
            tabIndex={selected === choice ? 0 : -1}
            onClick={() => choose(choice)}
          >
            <span className={`pre ${choice}`}>
              {choice !== "dark" && <Mini />}
              {choice !== "light" && <Mini dark />}
            </span>
            <span className="tileTitle">{labels[choice]}</span>
          </button>
        ))}
      </div>
      <p className="note">
        {selected === "system"
          ? "Follows your system."
          : "Overrides your system."}{" "}
        Only on this browser.
      </p>
      {failed && (
        <div role="alert" className="warnA">
          Couldn’t save appearance. Your last choice is still active.
          <button type="button" onClick={() => choose(failed)}>
            Retry
          </button>
        </div>
      )}
    </section>
  );
}
