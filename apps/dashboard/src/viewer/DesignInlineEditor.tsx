import { Button, Input } from "@oa/ui/shadcn";
import { type FormEvent, useEffect, useRef } from "react";

export function DesignInlineEditor({
  label,
  value,
  onChange,
  onSave,
  onCancel,
  busy,
  error,
  review,
  copy,
}: {
  label: string;
  value: string;
  onChange: (text: string) => void;
  onSave: () => void;
  onCancel: () => void;
  busy: boolean;
  error?: string;
  review?: () => void;
  copy?: boolean;
}) {
  const input = useRef<HTMLInputElement>(null);
  const sequence = useRef({ composing: false, guardedEnd: false });
  useEffect(() => {
    input.current?.focus({ preventScroll: true });
    input.current?.select();
  }, []);
  const submit = (event: FormEvent) => event.preventDefault();
  return (
    <form
      className="grid min-w-52 gap-2 rounded-md border border-border bg-card p-2 text-card-foreground shadow-sm"
      aria-label={`Edit ${label}`}
      onSubmit={submit}
    >
      <Input
        ref={input}
        aria-label="Inline layer text"
        value={value}
        aria-invalid={!!error}
        disabled={busy}
        onChange={(event) => onChange(event.currentTarget.value)}
        onPaste={(event) => {
          const plain = event.clipboardData.getData("text/plain");
          if (!/[\r\n]/.test(plain)) return;
          event.preventDefault();
          const value = plain.replace(/[\r\n]+/g, " ");
          const control = event.currentTarget;
          const start = control.selectionStart ?? control.value.length;
          const end = control.selectionEnd ?? start;
          onChange(
            control.value.slice(0, start) + value + control.value.slice(end),
          );
          requestAnimationFrame(() =>
            input.current?.setSelectionRange(
              start + value.length,
              start + value.length,
            ),
          );
        }}
        onCompositionStart={() => {
          sequence.current.composing = true;
          sequence.current.guardedEnd = false;
        }}
        onCompositionEnd={(event) => {
          sequence.current.composing = false;
          sequence.current.guardedEnd = true;
          onChange(event.currentTarget.value);
        }}
        onKeyDown={(event) => {
          if (event.key !== "Enter" && event.key !== "Escape") return;
          event.stopPropagation();
          if (
            sequence.current.composing ||
            event.nativeEvent.isComposing ||
            event.keyCode === 229
          )
            return;
          event.preventDefault();
          if (sequence.current.guardedEnd || event.repeat || busy) return;
          if (event.key === "Enter") onSave();
          else onCancel();
        }}
        onKeyUp={(event) => {
          if (event.key === "Enter" || event.key === "Escape") {
            event.stopPropagation();
            if (!sequence.current.composing)
              sequence.current.guardedEnd = false;
          }
        }}
      />
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
      <div className="flex flex-wrap gap-2">
        <Button
          type="button"
          disabled={busy}
          onClick={() => {
            if (!sequence.current.composing) onSave();
          }}
        >
          Save
        </Button>
        <Button
          type="button"
          disabled={busy}
          variant="outline"
          onClick={() => {
            if (!sequence.current.composing) onCancel();
          }}
        >
          Cancel
        </Button>
        {copy && (
          <Button
            type="button"
            variant="outline"
            disabled={busy}
            onClick={async () => {
              try {
                await navigator.clipboard.writeText(value);
              } catch {
                input.current?.focus({ preventScroll: true });
                input.current?.select();
              }
            }}
          >
            Copy draft
          </Button>
        )}
        {review && (
          <Button
            type="button"
            disabled={busy}
            variant="outline"
            onClick={review}
          >
            Use current version
          </Button>
        )}
      </div>
    </form>
  );
}
