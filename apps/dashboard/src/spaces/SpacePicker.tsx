// Copy and Upload offer Personal first, then writable shared roots by name.
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectLabel,
  SelectTrigger,
  SelectValue,
} from "@oa/ui/shadcn";
import { useId } from "react";
import { canPublishTo, useHosted } from "../auth/permissions";
import { sharedSpaceName } from "./label";

export function SpacePicker({
  value,
  onChange,
  label = "Folder",
  help,
  disabled,
  size = "sm",
}: {
  value: string | undefined;
  onChange: (id: string) => void;
  label?: string;
  help?: string;
  disabled?: boolean;
  /** "default" is 36px, the upload dialog's field height (#4329 DoR). */
  size?: "sm" | "default";
}) {
  const { spaces, personalSpaceId, cap } = useHosted();
  const id = useId();
  const personal =
    personalSpaceId && canPublishTo({ kind: "personal", myRole: null }, cap);
  const shared = spaces
    .filter((s) => s.kind === "shared" && canPublishTo(s, cap))
    .sort((a, b) => a.name.localeCompare(b.name));
  const helpText =
    help ??
    (value && value === personalSpaceId
      ? "Only you can see it until you share it or move it to a shared folder."
      : "People in this shared folder get access by their role.");
  return (
    <div>
      <span
        id={`${id}-label`}
        className="up-entry-label mb-1 block text-[length:var(--oa-text-sm)] font-medium"
      >
        {label}
      </span>
      <Select value={value ?? ""} onValueChange={onChange} disabled={disabled}>
        <SelectTrigger
          aria-labelledby={`${id}-label`}
          size={size}
          className="w-full text-[length:var(--oa-text-sm)]"
        >
          <SelectValue placeholder="Choose a folder" />
        </SelectTrigger>
        <SelectContent position="popper">
          {personal && (
            <SelectItem
              value={personalSpaceId}
              className="text-[length:var(--oa-text-sm)]"
            >
              Personal
            </SelectItem>
          )}
          {shared.length > 0 && (
            <SelectGroup>
              <SelectLabel className="font-medium">Shared folders</SelectLabel>
              {shared.map((s) => (
                <SelectItem
                  key={s.id}
                  value={s.id}
                  className="text-[length:var(--oa-text-sm)]"
                >
                  {sharedSpaceName(s.name)}
                </SelectItem>
              ))}
            </SelectGroup>
          )}
        </SelectContent>
      </Select>
      <small
        id={`${id}-help`}
        className="up-help mt-1.5 block text-[length:var(--oa-text-xs)] text-[var(--oa-text-muted)]"
      >
        {helpText}
      </small>
    </div>
  );
}

/** Where an upload starts: the open space when you can publish there, else Personal. */
export const useUploadSpace = (current: string | undefined) => {
  const { spaces, personalSpaceId, cap } = useHosted();
  if (current && current === personalSpaceId) return personalSpaceId;
  const s = current ? spaces.find((x) => x.id === current) : undefined;
  return s && canPublishTo(s, cap) ? s.id : (personalSpaceId ?? undefined);
};
