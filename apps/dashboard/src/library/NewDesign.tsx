import { DESIGN_CREATE_PATH, DesignCommitSchema } from "@oa/shared";
import { FormatIcon } from "@oa/ui";
import {
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
  Input,
} from "@oa/ui/shadcn";
import { useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { useRef, useState } from "react";
import { api } from "../api/client";
import { useFlag } from "../api/useFlag";

export function NewDesign({ spaceId }: { spaceId?: string }) {
  const enabled = useFlag("design.enabled");
  const navigate = useNavigate();
  const qc = useQueryClient();
  const [open, setOpen] = useState(false);
  const [title, setTitle] = useState("");
  const [template, setTemplate] = useState<"blank" | "sample">("blank");
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const pending = useRef(false);
  const lastRequest = useRef<{
    title: string;
    spaceId?: string;
    requestId: string;
    template: "blank" | "sample";
  }>(undefined);
  const create = async () => {
    if (!enabled || pending.current || !title.trim()) return;
    pending.current = true;
    setBusy(true);
    setError(undefined);
    const name = title.trim();
    const previous = lastRequest.current;
    const request =
      previous?.title === name &&
      previous.spaceId === spaceId &&
      previous.template === template
        ? previous
        : { title: name, spaceId, template, requestId: crypto.randomUUID() };
    lastRequest.current = request;
    try {
      const { id } = await api.send(
        "POST",
        DESIGN_CREATE_PATH,
        request,
        DesignCommitSchema,
      );
      void qc.invalidateQueries({ queryKey: ["artifacts"] });
      void navigate({
        to: `/a/${id}`,
        ...(template === "sample" && {
          search: { panel: "open", tab: "properties" },
        }),
      } as never);
      lastRequest.current = undefined;
      setOpen(false);
      setTitle("");
    } catch (e) {
      setError(e instanceof Error ? e.message : "Couldn't create Design.");
    } finally {
      pending.current = false;
      setBusy(false);
    }
  };
  if (!enabled) return null;
  return (
    <Dialog
      open={open}
      onOpenChange={(value) => {
        if (!busy) setOpen(value);
      }}
    >
      <DialogTrigger asChild>
        <Button variant="outline">
          <FormatIcon format="design" decorative />
          New Design
        </Button>
      </DialogTrigger>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>New Design</DialogTitle>
          <DialogDescription>
            Create a Canvas for your Artboards.
          </DialogDescription>
        </DialogHeader>
        <form
          className="flex flex-col gap-3"
          onSubmit={(event) => {
            event.preventDefault();
            void create();
          }}
        >
          <label
            htmlFor="oa-design-name"
            className="flex flex-col gap-1.5 text-sm"
          >
            Name
            <Input
              id="oa-design-name"
              required
              maxLength={160}
              value={title}
              disabled={busy}
              onChange={(event) => setTitle(event.target.value)}
            />
          </label>
          <label className="flex flex-col gap-1.5 text-sm">
            Template
            <select
              className="h-9 rounded-md border border-input bg-background px-2"
              value={template}
              disabled={busy}
              onChange={(event) =>
                setTemplate(
                  event.target.value === "sample" ? "sample" : "blank",
                )
              }
            >
              <option value="blank">Blank Canvas</option>
              <option value="sample">Release sample</option>
            </select>
          </label>
          {error && (
            <p role="alert" className="text-sm text-destructive">
              {error}
            </p>
          )}
          <DialogFooter>
            <Button
              type="submit"
              size="sm"
              className="[@media(max-width:640px)]:min-h-9"
              disabled={!title.trim() || busy}
            >
              {busy ? "Creating…" : "Create Design"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
