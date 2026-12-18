import type { ReactNode } from "react";
import { displayConfigPath } from "../connector-outcomes.ts";

/**
 * A connector note with its config file path set as code. The note may name
 * the path in full or in its short `~/…` form.
 */
export function renderNoteWithCodePath(
  note: string,
  configPath: string | null,
): ReactNode {
  if (!configPath) return note;
  for (const path of [configPath, displayConfigPath(configPath)]) {
    const idx = note.indexOf(path);
    if (idx === -1) continue;
    return (
      <>
        {note.slice(0, idx)}
        <code>{path}</code>
        {note.slice(idx + path.length)}
      </>
    );
  }
  return note;
}
