// The "Folder" select in the upload dialog (#4329, Design of Record
// q5NbEZHpfhNp6wfz v1): the space's root first, then every folder of the
// space, nested ones indented under their parent. A space with no folders
// shows its root, disabled, with a plain note.
import {
  Select,
  SelectContent,
  SelectItem,
  SelectSeparator,
  SelectTrigger,
  SelectValue,
} from "@oa/ui/shadcn";
import { Folder as FolderIcon, LayoutGrid } from "lucide-react";
import { useId } from "react";
import type { FolderPickerOption } from "../api/folders";

/** Radix Select reserves "": the root row's value. */
const ROOT = "__root__";

/** DoR `.sel-trig[aria-expanded="true"]`: accent border and a 2px accent ring while open. */
const TRIGGER =
  "w-full min-w-0 *:data-[slot=select-value]:min-w-0 *:data-[slot=select-value]:overflow-hidden text-[length:var(--oa-text-sm)] data-[state=open]:border-[var(--oa-accent)] data-[state=open]:shadow-[0_0_0_2px_color-mix(in_srgb,var(--oa-accent)_32%,transparent)]";

/** Let the item text shrink beside its icon. Only the selected value truncates. */
const ITEM =
  "*:[span]:last:min-w-0 *:[span]:last:flex-1 *:[span]:last:overflow-hidden py-[7px] text-[length:var(--oa-text-sm)] data-[state=checked]:bg-[var(--oa-accent-soft)] data-[state=checked]:font-semibold data-[state=checked]:text-[var(--oa-accent-fg)] data-[state=checked]:[&_svg]:text-[var(--oa-accent-fg)]";

export function FolderPicker({
  value,
  onChange,
  options,
  rootLabel,
  spaceName,
  pending,
  help,
  note,
  disabled,
}: {
  /** The chosen folder; undefined for the space's root. */
  value: string | undefined;
  onChange: (id: string | undefined) => void;
  options: FolderPickerOption[];
  /** "None (Library root)" or "None (<Space> root)". */
  rootLabel: string;
  /** Names the space in the no-folders note. */
  spaceName: string;
  /** The folder list is still loading (or failed): root only, no note. */
  pending?: boolean;
  /** Shown under the select when there is no note. */
  help?: string;
  /** "Folder reset to <Space> root." after a space change. */
  note?: string;
  disabled?: boolean;
}) {
  const id = useId();
  const empty = !pending && options.length === 0;
  const current = options.find((o) => o.id === value);
  const helpText = empty
    ? `No folders in ${spaceName} yet. Artifacts will be saved at the root.`
    : (note ?? help);
  return (
    <div data-upload-folder-picker="" className="min-w-0">
      <span
        id={`${id}-label`}
        className="up-entry-label mb-1 block text-[length:var(--oa-text-sm)] font-medium"
      >
        Folder
      </span>
      <Select
        value={current ? current.id : ROOT}
        onValueChange={(v) => onChange(v === ROOT ? undefined : v)}
        disabled={disabled || empty || pending}
      >
        <SelectTrigger aria-labelledby={`${id}-label`} className={TRIGGER}>
          <SelectValue />
        </SelectTrigger>
        <SelectContent
          position="popper"
          className="max-h-[224px] w-[var(--radix-select-trigger-width)] max-w-[var(--radix-select-trigger-width)] [&_[data-radix-select-viewport]]:min-w-0"
        >
          <SelectItem value={ROOT} textValue={rootLabel} className={ITEM}>
            <LayoutGrid aria-hidden="true" />
            <span className="min-w-0 whitespace-normal [overflow-wrap:anywhere] in-data-[slot=select-value]:truncate">
              {rootLabel}
            </span>
          </SelectItem>
          {options.length > 0 && <SelectSeparator className="mx-1 my-[3px]" />}
          {options.map((o) => (
            <SelectItem
              key={o.id}
              value={o.id}
              textValue={o.name}
              title={o.path}
              className={ITEM}
              style={{ paddingLeft: `${o.indent ? 10 + o.indent * 14 : 8}px` }}
            >
              <FolderIcon aria-hidden="true" />
              <span className="min-w-0 whitespace-normal [overflow-wrap:anywhere] in-data-[slot=select-value]:truncate">
                {o.name}
              </span>
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      {helpText && (
        <small
          data-reset-note={note && !empty ? "" : undefined}
          className="up-help mt-1.5 block text-[length:var(--oa-text-xs)] text-[var(--oa-text-muted)] [overflow-wrap:anywhere]"
        >
          {helpText}
        </small>
      )}
    </div>
  );
}
