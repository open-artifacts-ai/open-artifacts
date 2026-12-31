// An on/off switch (role="switch"): a button whose aria-checked is the state.
export function Switch({
  label,
  checked,
  disabled,
  onChange,
  describedBy,
  labelledBy,
  id,
  tone = "primary",
}: {
  id?: string;
  label: string;
  checked: boolean;
  disabled?: boolean;
  onChange: (next: boolean) => void;
  describedBy?: string;
  /** A visible label's id: the name comes from it, `label` stays the fallback. */
  labelledBy?: string;
  /** Visual track/knob palette; default "primary" keeps existing settings pages unchanged. */
  tone?: "primary" | "accent";
}) {
  const accent = tone === "accent";
  return (
    <button
      id={id}
      type="button"
      role="switch"
      aria-label={labelledBy ? undefined : label}
      aria-labelledby={labelledBy}
      aria-checked={checked}
      aria-describedby={describedBy}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      className={`group relative inline-flex h-[22px] w-[38px] flex-none cursor-pointer items-center rounded-full border border-transparent transition-colors after:pointer-events-none after:content-[''] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring disabled:cursor-not-allowed disabled:opacity-50 max-md:after:pointer-events-auto max-md:after:absolute max-md:after:-inset-x-[3px] max-md:after:-inset-y-[11px] [@media(pointer:coarse)]:after:pointer-events-auto [@media(pointer:coarse)]:after:absolute [@media(pointer:coarse)]:after:-inset-x-[3px] [@media(pointer:coarse)]:after:-inset-y-[11px] ${
        accent
          ? "bg-[#d4d8df] aria-checked:bg-[var(--oa-accent)] dark:bg-[#353b44]"
          : "bg-input aria-checked:bg-primary"
      }`}
    >
      <span
        aria-hidden="true"
        className={`inline-block size-[18px] rounded-full shadow-sm transition-transform ${
          accent
            ? "bg-white dark:bg-[#e9ebee] dark:group-aria-checked:bg-[#131518]"
            : "bg-background"
        } ${checked ? "translate-x-[17px]" : "translate-x-[1px]"}`}
      />
    </button>
  );
}
