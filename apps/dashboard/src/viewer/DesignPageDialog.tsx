import {
  Button,
  Dialog,
  DialogContent,
  DialogTitle,
  DialogTrigger,
  Input,
} from "@oa/ui/shadcn";
import { useId, useState } from "react";

export function DesignPageDialog({
  name,
  disabled,
  save,
}: {
  name?: string;
  disabled: boolean;
  save: (name: string) => Promise<boolean>;
}) {
  const inputId = useId();
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const title = name === undefined ? "Add page" : "Rename page";
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (busy) return;
        if (next) {
          setDraft(name ?? "");
          setFailed(false);
        }
        setOpen(next);
      }}
    >
      <DialogTrigger asChild>
        <Button size="sm" variant="outline" disabled={disabled}>
          {title}
        </Button>
      </DialogTrigger>
      <DialogContent>
        <DialogTitle>{title}</DialogTitle>
        <form
          className="grid gap-4"
          onSubmit={async (event) => {
            event.preventDefault();
            if (!draft.trim() || busy) return;
            setBusy(true);
            setFailed(false);
            try {
              if (await save(draft.trim())) setOpen(false);
              else setFailed(true);
            } finally {
              setBusy(false);
            }
          }}
        >
          <label htmlFor={inputId} className="grid gap-2 text-sm">
            Page name
            <Input
              id={inputId}
              value={draft}
              maxLength={160}
              disabled={busy}
              onChange={(event) => setDraft(event.target.value)}
            />
          </label>
          {failed && (
            <p role="alert" className="text-sm text-destructive">
              Couldn't save the page. Your name is kept. Try again.
            </p>
          )}
          <Button type="submit" disabled={busy || !draft.trim()}>
            {busy ? "Saving…" : title}
          </Button>
        </form>
      </DialogContent>
    </Dialog>
  );
}
