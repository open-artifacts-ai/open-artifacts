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
import {
  canPublishTo,
  type Hosted,
  sharedRoots,
  useHosted,
} from "../auth/permissions";
import { sharedSpaceName } from "./label";

export function publishTargets(hosted: Hosted) {
  const { cap } = hosted;
  const personalSpaceId = canPublishTo({ kind: "personal", myRole: null }, cap)
    ? hosted.personalSpaceId
    : null;
  const shared = sharedRoots(hosted)
    .filter((s) => canPublishTo(s, cap))
    .sort((a, b) => a.name.localeCompare(b.name));
  return {
    personalSpaceId,
    shared,
    hasChoice: shared.length + Number(!!personalSpaceId) > 1,
  };
}

export function SpacePicker({
  targets,
  value,
  onChange,
  label = "Folder",
  help,
  disabled,
  size = "sm",
}: {
  targets: ReturnType<typeof publishTargets>;
  value: string | undefined;
  onChange: (id: string) => void;
  label?: string;
  help?: string;
  disabled?: boolean;
  /** "default" is 36px, the upload dialog's field height (#4329 DoR). */
  size?: "sm" | "default";
}) {
  const { personalSpaceId, shared } = targets;
  const id = useId();
  const helpText =
    help ??
    (value && value === personalSpaceId
      ? "Only you can see it until you share it or move it to a shared folder."
      : "People in this shared folder get access by their role.");
  return (
    <div className="min-w-0">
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
          className="w-full min-w-0 text-[length:var(--oa-text-sm)] *:data-[slot=select-value]:min-w-0"
        >
          <SelectValue placeholder="Choose a folder" />
        </SelectTrigger>
        <SelectContent
          position="popper"
          className="w-[var(--radix-select-trigger-width)] max-w-[var(--radix-select-trigger-width)] [&_[data-radix-select-viewport]]:min-w-0"
        >
          {personalSpaceId && (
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
                  className="text-[length:var(--oa-text-sm)] *:[span]:last:min-w-0"
                >
                  <span
                    className="min-w-0 whitespace-normal [overflow-wrap:anywhere] in-data-[slot=select-value]:truncate"
                    title={sharedSpaceName(s.name)}
                  >
                    {sharedSpaceName(s.name)}
                  </span>
                </SelectItem>
              ))}
            </SelectGroup>
          )}
        </SelectContent>
      </Select>
      <small
        id={`${id}-help`}
        className="up-help mt-1.5 block text-[length:var(--oa-text-xs)] text-[var(--oa-text-muted)] [overflow-wrap:anywhere]"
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
