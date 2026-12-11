// A labelled single-choice select (shadcn/Radix), for value/label options.
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@oa/ui/shadcn";

import type { ReactNode } from "react";

export function OptionSelect({
  label,
  value,
  options,
  placeholder,
  disabled,
  onChange,
  size = "sm",
}: {
  label: string;
  value: string | null;
  options: { value: string; label: string; content?: ReactNode }[];
  placeholder?: string;
  disabled?: boolean;
  onChange: (value: string) => void;
  /** "default" is 36px, the upload dialog's field height (#4329 DoR). */
  size?: "sm" | "default";
}) {
  return (
    <Select value={value ?? ""} disabled={disabled} onValueChange={onChange}>
      <SelectTrigger
        aria-label={label}
        size={size}
        className="w-full text-[length:var(--oa-text-sm)]"
      >
        <SelectValue placeholder={placeholder} />
      </SelectTrigger>
      <SelectContent position="popper">
        {options.map((o) => (
          <SelectItem
            key={o.value}
            value={o.value}
            textValue={o.label}
            className="text-[length:var(--oa-text-sm)]"
          >
            {o.content ?? o.label}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}
