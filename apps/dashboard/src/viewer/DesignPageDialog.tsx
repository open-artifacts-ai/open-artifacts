import {
  Button,
  Dialog,
  DialogContent,
  DialogTitle,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  Input,
} from "@oa/ui/shadcn";
import { ChevronDown } from "lucide-react";
import { useId, useRef, useState } from "react";

export function DesignPageDialog({
  rename,
  disabled,
  save,
}: {
  rename?: { name: string; save: (name: string) => Promise<boolean> };
  disabled: boolean;
  save: (name: string) => Promise<boolean>;
}) {
  const inputId = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const [mode, setMode] = useState<"add" | "rename">("add");
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const title = mode === "add" ? "Add page" : "Rename page";
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (busy) return;
        setOpen(next);
      }}
    >
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            ref={trigger}
            size="sm"
            variant="ghost"
            aria-label="Page management"
          >
            Pages <ChevronDown aria-hidden="true" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent
          align="start"
          className="data-[state=open]:animate-none!"
          onCloseAutoFocus={(event) => {
            if (open) event.preventDefault();
          }}
        >
          <DropdownMenuItem
            disabled={disabled}
            onSelect={() => {
              setMode("add");
              setDraft("");
              setFailed(false);
              setOpen(true);
            }}
          >
            Add page
          </DropdownMenuItem>
          <DropdownMenuItem
            disabled={!rename}
            onSelect={() => {
              setMode("rename");
              setDraft(rename?.name ?? "");
              setFailed(false);
              setOpen(true);
            }}
          >
            Rename page
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      <DialogContent
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          trigger.current?.focus();
        }}
      >
        <DialogTitle>{title}</DialogTitle>
        <form
          className="grid gap-4"
          onSubmit={async (event) => {
            event.preventDefault();
            if (!draft.trim() || busy) return;
            setBusy(true);
            setFailed(false);
            try {
              if (await (mode === "add" ? save : rename?.save)?.(draft.trim()))
                setOpen(false);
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
