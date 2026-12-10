import {
  DesignAppearanceSchema,
  type DesignComponentOp,
  type DesignDefinitionNode,
  DesignDefinitionNodeSchema,
  type DesignLayout,
  DesignSnapshotResponseSchema,
  type DesignSource,
  designAppearanceField,
  designElementField,
  designPath,
} from "@oa/shared";
import { Button } from "@oa/ui/shadcn";
import { useEffect, useRef, useState } from "react";
import { api } from "../api/client";
import type { CommentsApi } from "./comments/useComments";
import { DesignCanvas } from "./DesignCanvas";
import type { Camera } from "./designGeometry";
import { designMainMeasuredIntent } from "./designMainMeasuredIntent";
import { rebaseDesignMain, sameMainValue } from "./designMainRebase";
import type { DesignSelection } from "./designSelection";
import { DesignProperties } from "./panels/DesignProperties";
import type { DesignEditorState, Snapshot } from "./panels/designPropertyDraft";
import {
  type DesignCommitController,
  type DesignIntent,
  designIntent,
} from "./useDesignCommit";

type Native = NonNullable<DesignSource["native"]>;

export function DesignMainWorkspace({
  artifactId,
  definitionId,
  source,
  native,
  version,
  imageBase,
  commit,
  comments,
  onClose,
}: {
  artifactId: string;
  definitionId: string;
  source: DesignSource;
  native: Native;
  version: number;
  imageBase?: string;
  commit: DesignCommitController;
  comments: CommentsApi;
  onClose: (
    readyVersion?: number,
    survivingNodes?: ReadonlySet<string>,
  ) => void;
}) {
  const definition = native.components?.value?.definitions[definitionId];
  const [base, setBase] = useState(() => ({ version, native }));
  const [rebasing, setRebasing] = useState(false);
  const [rebaseError, setRebaseError] = useState<string>();
  const [original] = useState(() => definition);
  const [nodes, setNodes] = useState<DesignDefinitionNode[]>(() =>
    original ? structuredClone(original.nodes) : [],
  );
  const [name, setName] = useState(original?.name ?? "");
  const [keys] = useState(() => ({
    page: crypto.randomUUID(),
    board: crypto.randomUUID(),
  }));
  const [draftVersion, setDraftVersion] = useState(1);
  const [selection, setSelection] = useState<DesignSelection>(() => ({
    page: keys.page,
    artboard: keys.board,
    element: original?.nodes[0].id,
  }));
  const [editor, setEditor] = useState<DesignEditorState>({ draft: {} });
  const [uploads, setUploads] = useState<Record<string, string>>({});
  const [imageFiles, setImageFiles] = useState<Readonly<Record<string, File>>>(
    {},
  );
  const [imagePreviews, setImagePreviews] = useState<Record<string, string>>(
    {},
  );
  useEffect(() => {
    const urls = Object.fromEntries(
      Object.entries(imageFiles).map(([path, file]) => [
        path,
        URL.createObjectURL(file),
      ]),
    );
    setImagePreviews(urls);
    return () => {
      for (const url of Object.values(urls)) URL.revokeObjectURL(url);
    };
  }, [imageFiles]);
  const [localSaved, setLocalSaved] =
    useState<DesignCommitController["saved"]>();
  const cameras = useState<Record<string, Camera | undefined>>({});
  const retry = useRef<DesignIntent>(undefined);
  const confirmedVersion = useRef(version);
  const root = nodes[0];
  const propertyDraft = Object.keys(editor.draft).length > 0;
  const previous = base.native.components?.value?.definitions[definitionId];
  const unsaved = !sameMainValue({ name: name.trim(), nodes }, previous);
  const uploading = Object.values(editor.imageSelections ?? {}).some(
    (selection) => selection?.busy,
  );
  const pending = commit.status === "saving" || rebasing;
  const measuredSourceBlocked = unsaved
    ? "Save or cancel your current Main changes before measuring the saved definition."
    : !commit.canSubmit
      ? "Wait for the current Design to load before measuring Main."
      : base.version < version
        ? "Use current version as base before measuring Main."
        : undefined;
  if (!root || !original)
    return (
      <section className="p-4">
        <p>The component is unavailable.</p>
        <Button variant="outline" onClick={() => onClose()}>
          Back to design
        </Button>
      </section>
    );
  // The definition draft uses an isolated local canvas. All property edits
  // stay in this tree until the single updateDefinition request.
  const revision = base.native.components?.revision ?? native.layout.revision;
  const state = <T,>(value: T) => ({ value, revision });
  const layout: DesignLayout = [
    {
      id: keys.page,
      name: "Main component",
      boards: [
        {
          id: keys.board,
          name: name || original.name,
          device: "desktop",
          mode: "authoring",
          background: "#ffffff",
          elements: nodes.map(
            ({ label: _label, appearance: _appearance, ...layer }) => layer,
          ),
        },
      ],
    },
  ];
  const draftNative: Native = {
    layout: state(layout),
    styles: base.native.styles,
    elements: Object.fromEntries(
      nodes.map(({ id, label }) => [id, state(label)]),
    ),
    appearance: Object.fromEntries(
      nodes.flatMap(({ id, appearance }) =>
        appearance ? [[id, state(appearance)]] : [],
      ),
    ),
  };
  const localSource: Snapshot = {
    ...source,
    native: draftNative,
    version: draftVersion,
  };
  const localCommit: DesignCommitController = {
    status: propertyDraft ? "dirty" : "idle",
    mode: pending ? "read-only" : "current",
    canSubmit: !pending,
    saved: localSaved,
    undoDisabledReason: "Cancel Main to discard the draft.",
    clearError: () => undefined,
    undo: () => undefined,
    submit: async (intent) => {
      if (!("changes" in intent.command))
        throw new Error("Only ordinary layer changes belong to Main.");
      const byField = new Map(
        intent.command.changes.map((change) => [change.field, change]),
      );
      const nextLayout = (byField.get("layout")?.value ??
        layout) as DesignLayout;
      const board = nextLayout[0]?.boards[0];
      if (board?.id !== keys.board || board.elements[0]?.id !== root.id)
        throw new Error("The Main root cannot be moved or removed.");
      const next = board.elements.map((layer) => {
        const prior = nodes.find(({ id }) => id === layer.id);
        const label =
          byField.get(designElementField(layer.id))?.value ?? prior?.label;
        const change = byField.get(designAppearanceField(layer.id));
        const look = change
          ? change.merge
            ? {
                ...prior?.appearance,
                ...DesignAppearanceSchema.parse(change.value),
              }
            : DesignAppearanceSchema.nullable().parse(change.value)
          : prior?.appearance;
        return DesignDefinitionNodeSchema.parse({
          ...layer,
          label,
          ...(look && { appearance: look }),
        });
      });
      const boardIds = new Set(
        native.layout.value.flatMap(({ boards }) => boards.map(({ id }) => id)),
      );
      const nodeIds = new Set<string>();
      const containers = new Set<string>();
      for (const [index, node] of next.entries()) {
        if (
          nodeIds.has(node.id) ||
          (index === 0
            ? node.kind !== "container" ||
              node.parentId !== undefined ||
              node.placement !== undefined
            : !node.parentId || !containers.has(node.parentId))
        )
          throw new Error(
            "Keep every Main layer in the ordinary container tree.",
          );
        if (
          node.targetBoardId &&
          (node.kind !== "button" || !boardIds.has(node.targetBoardId))
        )
          throw new Error("A prototype link must target an existing Artboard.");
        nodeIds.add(node.id);
        if (node.kind === "container") containers.add(node.id);
      }
      setNodes(next);
      if (editor.imageFiles)
        setImageFiles((previous) => ({ ...previous, ...editor.imageFiles }));
      setUploads((prior) => ({
        ...prior,
        ...("uploads" in intent.command ? intent.command.uploads : undefined),
      }));
      retry.current = undefined;
      const nextVersion = draftVersion + 1;
      setDraftVersion(nextVersion);
      const result = {
        id: artifactId,
        version: nextVersion,
        format: "design" as const,
        url: "",
      };
      setLocalSaved({ ...result, undoable: false, target: intent.target });
      return result;
    },
  };
  const save = async () => {
    if (!name.trim() || propertyDraft || uploading || pending || !unsaved)
      return;
    if (!previous) return;
    const existingIds = new Set(previous.nodes.map(({ id }) => id));
    const additions = nodes.filter(({ id }) => !existingIds.has(id));
    const addedLayerIdsByInstance = additions.length
      ? Object.fromEntries(
          Object.entries(base.native.components?.value?.instances ?? {})
            .filter(([, instance]) => instance.definitionId === definitionId)
            .map(([id]) => [
              id,
              Object.fromEntries(
                additions.map(({ id: nodeId }) => [
                  nodeId,
                  crypto.randomUUID(),
                ]),
              ),
            ]),
        )
      : {};
    const operation: DesignComponentOp = {
      kind: "updateDefinition",
      componentsRevision: base.native.components?.revision ?? null,
      definitionId,
      name: name.trim(),
      nodes,
      addedLayerIdsByInstance,
    };
    const needed = new Set(nodes.map(({ appearance }) => appearance?.image));
    const linkedUploads = Object.fromEntries(
      Object.entries(uploads).filter(([path]) => needed.has(path)),
    );
    const request =
      retry.current ??
      designIntent(
        {
          baseVersion: base.version,
          componentOp: operation,
          ...(Object.keys(linkedUploads).length && { uploads: linkedUploads }),
        },
        "properties",
        {},
      );
    retry.current = request;
    try {
      const result = await commit.submit(request);
      onClose(result.version, new Set(nodes.map(({ id }) => id)));
    } catch {
      // Keep the same request and layer mappings available for a retry.
    }
  };
  const rebase = async () => {
    if (!previous || pending || propertyDraft || uploading) return;
    setRebasing(true);
    setRebaseError(undefined);
    try {
      const latest = await api.get(
        designPath(artifactId),
        DesignSnapshotResponseSchema,
      );
      confirmedVersion.current = latest.version;
      const current =
        latest.native?.components?.value?.definitions[definitionId];
      if (!latest.native || !current) {
        setRebaseError(
          "Main was removed. Copy your draft values before leaving.",
        );
        return;
      }
      const result = rebaseDesignMain(
        previous,
        { name: name.trim(), nodes },
        current,
      );
      if ("conflicts" in result) {
        setRebaseError(
          `Review overlapping changes before rebasing: ${result.conflicts.join(", ")}. Your draft is still open.`,
        );
        return;
      }
      setBase({ native: latest.native, version: latest.version });
      setName(result.value.name);
      setNodes(result.value.nodes);
      if (!result.value.nodes.some(({ id }) => id === selection.element))
        setSelection({
          page: keys.page,
          artboard: keys.board,
          element: root.id,
        });
      setDraftVersion((value) => value + 1);
      retry.current = undefined;
      commit.clearError(commit.intent?.source ?? "properties");
    } catch {
      setRebaseError("The current version couldn't be loaded. Try again.");
    } finally {
      setRebasing(false);
    }
  };
  return (
    <section
      aria-label="Edit Main"
      className="absolute inset-0 flex min-h-0 flex-col bg-background"
    >
      <header className="flex shrink-0 flex-wrap items-center gap-2 border-b border-border px-3 py-2">
        <h2 className="text-sm font-semibold">Edit Main</h2>
        <label className="sr-only" htmlFor={`main-${keys.page}`}>
          Component name
        </label>
        <input
          id={`main-${keys.page}`}
          className="h-9 min-w-0 rounded-md border border-input bg-background px-2 text-sm"
          value={name}
          onChange={(event) => {
            setName(event.currentTarget.value);
            retry.current = undefined;
          }}
          maxLength={160}
          disabled={pending}
        />
        <div className="ml-auto flex gap-2">
          <Button
            type="button"
            size="sm"
            variant="ghost"
            disabled={pending || uploading}
            onClick={() => {
              const conflictVersion = (
                commit.errorDetails as { currentVersion?: unknown } | undefined
              )?.currentVersion;
              commit.clearError("properties");
              onClose(
                Math.max(
                  confirmedVersion.current,
                  typeof conflictVersion === "number" ? conflictVersion : 0,
                ),
              );
            }}
          >
            {unsaved || propertyDraft ? "Cancel" : "Back to design"}
          </Button>
          <Button
            type="button"
            size="sm"
            disabled={
              !definition ||
              !unsaved ||
              !name.trim() ||
              propertyDraft ||
              pending ||
              uploading ||
              commit.status === "conflict"
            }
            onClick={() => void save()}
          >
            Save Main
          </Button>
        </div>
        {propertyDraft && (
          <p className="basis-full text-xs text-muted-foreground">
            Save or cancel the selected layer’s properties before saving Main.
          </p>
        )}
        {!definition && (
          <p role="alert" className="basis-full text-sm text-destructive">
            Main was removed. Copy your draft values before leaving.
          </p>
        )}
        {rebaseError && (
          <p role="alert" className="basis-full text-sm text-destructive">
            {rebaseError}
          </p>
        )}
        {(commit.error || (base.version < version && !unsaved)) && (
          <div className="flex basis-full flex-wrap items-center gap-2">
            {commit.error && (
              <p role="alert" className="text-sm text-destructive">
                {commit.error}
              </p>
            )}
            {(commit.status === "conflict" || base.version < version) &&
              definition && (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={pending || uploading || propertyDraft}
                  onClick={() => void rebase()}
                >
                  Use current version as base
                </Button>
              )}
          </div>
        )}
      </header>
      <div className="relative min-h-0 flex-1">
        <DesignCanvas
          artifactId={artifactId}
          assetVersion={base.version}
          workbenchRoot={root.id}
          source={localSource}
          native={draftNative}
          version={draftVersion}
          imageBase={imageBase}
          imagePreviews={imagePreviews}
          commit={localCommit}
          propertyState={editor}
          setPropertyState={setEditor}
          definitionGeometry={{
            rootId: root.id,
            busy: pending,
            blocked: measuredSourceBlocked,
            intent: (preview) =>
              designMainMeasuredIntent(base, definitionId, preview),
            submit: async (intent) => {
              if (
                !("componentOp" in intent.command) ||
                intent.command.componentOp.kind !== "updateDefinition"
              )
                return;
              try {
                const result = await commit.submit(intent);
                onClose(
                  result.version,
                  new Set(intent.command.componentOp.nodes.map(({ id }) => id)),
                );
              } catch {
                // Keep the dialog's exact request for a transport retry.
              }
            },
            clearError: () => {
              if (commit.status !== "conflict") commit.clearError("canvas");
            },
            error:
              commit.intent?.target.operation === "measured-edit"
                ? commit.error
                : undefined,
            retryable: commit.retryable,
          }}
          selection={selection}
          onSelect={setSelection}
          cameras={cameras}
          shown
          compact={false}
          commentsOpen={false}
          comments={comments}
          properties={(creatingLayer, shapeSize) =>
            selection.element ? (
              <DesignProperties
                shapeSize={shapeSize}
                id={artifactId}
                version={draftVersion}
                editable={!pending}
                fixedVersion={false}
                state={editor}
                setState={setEditor}
                commit={localCommit}
                selection={selection}
                replaceImage={selection.replaceImage}
                creatingLayer={creatingLayer}
                localSnapshot={localSource}
                workbenchRoot={root.id}
                prototypePages={native.layout.value}
              />
            ) : undefined
          }
        />
      </div>
    </section>
  );
}
