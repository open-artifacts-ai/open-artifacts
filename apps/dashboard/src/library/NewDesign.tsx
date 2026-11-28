import { DESIGN_CREATE_PATH, DesignCommitSchema } from "@oa/shared";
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

export function NewDesign({ spaceId }: { spaceId?: string }) {
  const navigate = useNavigate();
  const qc = useQueryClient();
  const [open, setOpen] = useState(false);
  const [title, setTitle] = useState("");
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const pending = useRef(false);
  const lastRequest = useRef<{
    title: string;
    spaceId?: string;
    requestId: string;
  }>(undefined);
  const create = async () => {
    if (pending.current || !title.trim()) return;
    pending.current = true;
    setBusy(true);
    setError(undefined);
    const name = title.trim();
    const previous = lastRequest.current;
    const request =
      previous?.title === name && previous.spaceId === spaceId
        ? previous
        : { title: name, spaceId, requestId: crypto.randomUUID() };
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
        search: { panel: "open", tab: "properties" },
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
  return (
    <Dialog
      open={open}
      onOpenChange={(value) => {
        if (!busy) setOpen(value);
      }}
    >
      <DialogTrigger asChild>
        <Button variant="outline">New Design</Button>
      </DialogTrigger>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>New Design</DialogTitle>
          <DialogDescription>
            Start with two boards that share a button component and a spacing
            token.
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
          {error && (
            <p role="alert" className="text-sm text-destructive">
              {error}
            </p>
          )}
          <DialogFooter>
            <Button type="submit" disabled={!title.trim() || busy}>
              {busy ? "Creating…" : "Create Design"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
