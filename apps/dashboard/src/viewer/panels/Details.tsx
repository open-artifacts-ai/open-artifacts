import type { ArtifactSummary } from "@oa/shared";
import { Button, Input, Textarea } from "@oa/ui/shadcn";
import { useNavigate } from "@tanstack/react-router";
import { useState } from "react";
import { ApiClientError } from "../../api/client";
import {
  useDeleteArtifact,
  usePatchArtifact,
  useVersionInfo,
} from "../../api/queries";
import { useKnownViewer } from "../../api/useFlag";
import { useSingleFlight } from "../../api/useSingleFlight";
import { sharedRoots, useCan, useHosted } from "../../auth/permissions";
import { ConflictNote, isConflict } from "../../layout/ConflictNote";
import { personName, personNameAtStart } from "../../layout/person";
import { toast } from "../../layout/toast";
import { ConfirmDialog } from "../../settings/ConfirmDialog";
import { MoveDialog, useMoveTargets } from "../../spaces/MoveDialog";
import { VisibilityBadge } from "../ui";
import { useOfferUndo } from "../useOfferUndo";
import { versionDate } from "../versionDate";

const fmtSize = (n: number) =>
  n < 1024
    ? `${n} B`
    : n < 1024 * 1024
      ? `${(n / 1024).toFixed(1)} KB`
      : `${(n / 1024 / 1024).toFixed(1)} MB`;
const fail = (e: unknown, fallback: string) =>
  toast({
    title: e instanceof ApiClientError ? e.message : fallback,
    tone: "danger",
  });

export function Details({
  artifact,
  version = artifact.currentVersion,
  flat = false,
}: {
  artifact: ArtifactSummary;
  version?: number;
  flat?: boolean;
}) {
  const { id } = artifact;
  const can = useCan(artifact);
  const hosted = useHosted();
  const { personalSpaceId } = hosted;
  const hasSharedRoots = sharedRoots(hosted).length > 0;
  const targets = useMoveTargets(artifact);
  const canMove = hasSharedRoots && can.move && targets.length > 0;
  const [moving, setMoving] = useState(false);
  const knownViewer = useKnownViewer();
  const info = useVersionInfo(id, version).data;
  const format =
    info?.format ??
    (version === artifact.currentVersion ? artifact.format : undefined);
  const patch = usePatchArtifact(id);
  const del = useDeleteArtifact(id);
  const offerUndo = useOfferUndo();
  const saveOnce = useSingleFlight();
  const removeOnce = useSingleFlight();
  const navigate = useNavigate();
  const [titleDraft, setTitle] = useState<string | null>(null);
  const [descDraft, setDesc] = useState<string | null>(null);
  const [confirm, setConfirm] = useState(false);
  // A 409: the artifact changed under the edit. The edits stay; Save is the retry.
  const [conflict, setConflict] = useState(false);
  // Keep typed drafts independent of optimistic cache writes and 409 rollbacks.
  const title = titleDraft ?? artifact.title;
  const desc = descDraft ?? artifact.description ?? "";
  const t = title.trim();
  const valid = t.length >= 1 && t.length <= 200 && desc.length <= 2000;
  const dirty = t !== artifact.title || desc !== (artifact.description ?? "");
  const composing =
    title !== artifact.title ||
    desc !== (artifact.description ?? "") ||
    patch.isPending ||
    conflict;

  const saveProps = {
    type: "submit",
    "aria-busy": patch.isPending,
    disabled: !valid || !dirty || patch.isPending,
  } as const;

  const save = () =>
    saveOnce((done) =>
      patch.mutate(
        {
          ...(t !== artifact.title && { title: t }),
          ...(desc !== (artifact.description ?? "") && { description: desc }),
        },
        {
          onSuccess: () => {
            setConflict(false);
            setTitle((current) => (current === title ? null : current));
            setDesc((current) => (current === desc ? null : current));
          },
          onError: (e) => {
            if (isConflict(e)) return setConflict(true);
            setTitle(null);
            setDesc(null);
            fail(e, "Couldn't save");
          },
          onSettled: done,
        },
      ),
    );
  const remove = () =>
    removeOnce((done) =>
      del.mutate(undefined, {
        onSuccess: () => {
          setConfirm(false);
          void navigate({ to: "/" });
          offerUndo(id);
        },
        onError: (e) => {
          setConfirm(false);
          fail(e, "Couldn't delete");
        },
        onSettled: done,
      }),
    );

  return (
    <div className="oa-details">
      {can.edit && (
        <form
          data-oa-composing={composing ? "" : undefined}
          onSubmit={(e) => {
            e.preventDefault();
            if (valid && dirty) save();
          }}
        >
          <div>
            <span id="oa-d-title">Title</span>
            <Input
              aria-labelledby="oa-d-title"
              value={title}
              maxLength={200}
              onChange={(e) => {
                setTitle(e.target.value);
                setConflict(false);
              }}
            />
          </div>
          <div>
            <span id="oa-d-desc">Description</span>
            <Textarea
              aria-labelledby="oa-d-desc"
              value={desc}
              maxLength={2000}
              onChange={(e) => {
                setDesc(e.target.value);
                setConflict(false);
              }}
            />
          </div>
          {conflict && <ConflictNote />}
          {flat ? (
            <div className="info-save">
              <button className="btn-sm pri" {...saveProps}>
                {patch.isPending ? "Saving" : "Save"}
              </button>
            </div>
          ) : (
            <Button {...saveProps}>Save</Button>
          )}
        </form>
      )}
      <dl className="oa-dl">
        <dt>Format</dt>
        <dd>
          {format === "slides" ? (knownViewer ? "Slides" : "html") : format}
        </dd>
        {flat ? (
          <>
            {(artifact.folder || artifact.folderBreadcrumb?.length) && (
              <>
                <dt>Folder</dt>
                <dd>
                  {artifact.folder?.name ??
                    artifact.folderBreadcrumb?.at(-1)?.name}
                </dd>
              </>
            )}
            <dt>Visibility</dt>
            <dd>
              <VisibilityBadge visibility={artifact.visibility} />
            </dd>
          </>
        ) : (
          <>
            <dt>Entry</dt>
            <dd>{info?.entry ?? "…"}</dd>
          </>
        )}
        <dt>Files</dt>
        <dd>
          <ul>
            {(info?.files ?? []).map((f) => (
              <li key={f.path}>
                {f.path} <span className="oa-muted">{fmtSize(f.size)}</span>
              </li>
            ))}
          </ul>
        </dd>
        {flat ? (
          <>
            <dt>Updated</dt>
            <dd>
              {versionDate(info?.createdAt ?? artifact.updatedAt)} (v{version})
            </dd>
          </>
        ) : (
          <>
            <dt>Created</dt>
            <dd>{new Date(artifact.createdAt).toLocaleString()}</dd>
          </>
        )}
        <dt>{artifact.space?.kind === "shared" ? "Created by" : "Owner"}</dt>
        <dd>{personName(artifact.owner)}</dd>
        {hasSharedRoots && artifact.space && (
          <>
            <dt>Folder</dt>
            <dd>
              {artifact.space.kind === "shared"
                ? artifact.space.name
                : artifact.space.id === personalSpaceId
                  ? "Personal"
                  : `${personNameAtStart(artifact.owner)}'s personal folder`}
            </dd>
          </>
        )}
      </dl>
      {flat ? (
        (canMove || can.delete) && (
          <div className="info-actions">
            {canMove && (
              <button
                type="button"
                className="btn-sm"
                onClick={() => setMoving(true)}
              >
                Move
              </button>
            )}
            {can.delete && (
              <button
                type="button"
                className="btn-sm info-trash"
                onClick={() => setConfirm(true)}
              >
                Move to trash
              </button>
            )}
          </div>
        )
      ) : (
        <>
          {canMove && (
            <Button variant="outline" onClick={() => setMoving(true)}>
              Move
            </Button>
          )}
          {can.delete && (
            <Button variant="destructive" onClick={() => setConfirm(true)}>
              Delete artifact
            </Button>
          )}
        </>
      )}
      {/* Outside the gate: a finished move can leave no targets. */}
      {hasSharedRoots && moving && (
        <MoveDialog artifact={artifact} onClose={() => setMoving(false)} />
      )}
      {can.delete && (
        <ConfirmDialog
          open={confirm}
          onClose={() => setConfirm(false)}
          title="Delete artifact?"
          body={<p>"{artifact.title}" will be recoverable for 30 days.</p>}
          confirm="Delete"
          danger
          pending="Deleting…"
          busy={del.isPending}
          onConfirm={remove}
        />
      )}
    </div>
  );
}
