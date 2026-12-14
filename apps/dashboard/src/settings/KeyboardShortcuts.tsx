import { APP_COMMAND_PALETTE_FLAG } from "@oa/shared";
import { useState } from "react";
import { useFlag } from "../api/useFlag";
import { setShortcutsEnabled, useShortcutsEnabled } from "../layout/shortcuts";
import "./keyboardShortcuts.css";

export function KeyboardShortcuts() {
  const rollout = useFlag(APP_COMMAND_PALETTE_FLAG);
  const enabled = useShortcutsEnabled();
  const [failed, setFailed] = useState(false);
  if (!rollout) return null;
  const toggle = () => setFailed(!setShortcutsEnabled(!enabled));
  return (
    <section className="oa-shortcut">
      <div>
        <strong id="keys-name">Keyboard shortcuts</strong>
        <p id="keys-note">
          When off, keys like J and sequences like G then I stop working. Their
          hints disappear from Inbox and the command palette. Cmd/Ctrl+K and Esc
          still work.
        </p>
      </div>
      <button
        type="button"
        className="keySwitch"
        role="switch"
        aria-checked={enabled}
        aria-labelledby="keys-name"
        aria-describedby="keys-note"
        onClick={toggle}
      >
        <i />
      </button>
      {failed && (
        <div role="alert" className="warnA">
          Couldn’t save shortcuts. Your previous setting is still active.
          <button type="button" onClick={toggle}>
            Retry
          </button>
        </div>
      )}
    </section>
  );
}
