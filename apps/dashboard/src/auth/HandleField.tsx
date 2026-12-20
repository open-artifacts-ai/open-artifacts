import { HandleAvailabilitySchema, PersonHandleSchema, R } from "@oa/shared";
import { Input, Label } from "@oa/ui/shadcn";
import { useQuery } from "@tanstack/react-query";
import { useId } from "react";
import { api } from "../api/client";

/** The form and field must validate the same draft, including a conflict
 * returned by PATCH /me after a successful availability check. */
export function useHandleField(
  value: string,
  saved?: string | null,
  enabled = true,
) {
  const parsed = PersonHandleSchema.safeParse(value);
  const handle = parsed.success ? parsed.data : "";
  const check = useQuery({
    queryKey: ["handle-availability", handle],
    enabled: enabled && Boolean(handle && handle !== saved),
    retry: false,
    queryFn: ({ signal }) =>
      api.get(
        `${R.meHandle}?handle=${encodeURIComponent(handle)}`,
        HandleAvailabilitySchema,
        signal,
      ),
  });
  const result = handle && handle !== saved ? check.data : undefined;
  return {
    value,
    saved,
    handle,
    result,
    invalid: !parsed.success || result?.available === false,
  };
}

export function HandleField({
  field,
  onChange,
}: {
  field: ReturnType<typeof useHandleField>;
  onChange: (value: string) => void;
}) {
  const id = useId();
  const { value, saved, handle, result, invalid } = field;
  const suggestion = result?.suggestion;
  return (
    <div className="grid gap-1.5">
      <Label htmlFor={id}>Handle</Label>
      <div className="relative">
        <span
          aria-hidden="true"
          className="absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground"
        >
          @
        </span>
        <Input
          id={id}
          value={value}
          autoCapitalize="none"
          spellCheck={false}
          className="pl-7"
          aria-invalid={invalid || undefined}
          aria-describedby={`${id}-help ${id}-status`}
          onChange={(e) => onChange(e.target.value.toLowerCase())}
        />
      </div>
      <p id={`${id}-help`} className="text-xs text-muted-foreground">
        {saved && saved === handle
          ? `People and agents use @${handle} to mention you. Old mentions still work after a change.`
          : "2 to 30 letters, numbers, dots, dashes or underscores."}
      </p>
      <div id={`${id}-status`} aria-live="polite" className="text-xs">
        {result &&
          (result.available ? (
            <span className="text-[var(--oa-success-fg)]">
              @{handle} is available
            </span>
          ) : (
            <span className="text-destructive">
              @{handle} is taken.
              {suggestion && (
                <>
                  {" "}
                  Try{" "}
                  <button
                    type="button"
                    className="rounded-[var(--oa-radius-sm)] underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--oa-focus)]"
                    onClick={() => onChange(suggestion)}
                  >
                    @{suggestion}
                  </button>
                </>
              )}
            </span>
          ))}
      </div>
    </div>
  );
}
