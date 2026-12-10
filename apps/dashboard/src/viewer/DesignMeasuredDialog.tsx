import { type DesignSource, projectDesignComponents } from "@oa/shared";
import {
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "@oa/ui/shadcn";
import type { CSSProperties } from "react";
import { ArtboardContent } from "./ArtboardContent";
import type { ArtboardSize } from "./designGeometry";
import type { MeasuredPreview } from "./designMeasuredPreview";
import type { DesignIntent } from "./useDesignCommit";

export type MeasuredDraft = {
  title: string;
  state?: MeasuredPreview;
  intent?: DesignIntent;
  size?: ArtboardSize;
  error?: string;
};

export function DesignMeasuredDialog({
  measured,
  source,
  version,
  artifactId,
  imageVersion,
  imageBase,
  saving,
  failure,
  retryable,
  cancel,
  save,
}: {
  measured: MeasuredDraft;
  source: DesignSource;
  version: number;
  artifactId?: string;
  imageVersion?: number;
  imageBase?: string;
  saving: boolean;
  failure?: string;
  retryable?: boolean;
  cancel: () => void;
  save: () => void;
}) {
  return (
    <Dialog
      open={true}
      onOpenChange={(open) => {
        if (!open && !saving) cancel();
      }}
    >
      {measured && (
        <DialogContent className="sm:max-w-2xl">
          <DialogTitle>{measured.title}</DialogTitle>
          <DialogDescription>
            {measured.state
              ? "Review the resulting layout before saving."
              : measured.error
                ? "No changes were saved."
                : "Measuring the proposed layout."}
          </DialogDescription>
          {measured.state &&
            measured.size &&
            (() => {
              const state = measured.state;
              const projected = projectDesignComponents(state.native);
              const size = measured.size;
              const scale = Math.min(1, 510 / size.width, 300 / size.height);
              return (
                <>
                  {(state.freeFallback ||
                    state.rearranged ||
                    state.convertedFlow) && (
                    <p className="text-sm text-muted-foreground">
                      {state.freeFallback
                        ? state.edit.kind === "group"
                          ? "Group as Free preserves the measured member positions. "
                          : "Free placement preserves the measured member positions. "
                        : ""}
                      {state.edit.kind === "align" && state.convertedFlow
                        ? "Flow layers that move switch to Free. "
                        : ""}
                      {state.rearranged
                        ? "Surrounding layers may move or overlap after this edit."
                        : ""}
                    </p>
                  )}
                  <div
                    className="overflow-auto"
                    inert
                    style={{ height: size.height * scale }}
                  >
                    <div
                      style={
                        {
                          width: size.width,
                          transform: `scale(${scale})`,
                          transformOrigin: "top left",
                          "--oa-board-gap": `${source.fields["token.spacing"].value}px`,
                          "--oa-board-corner": `${source.fields["component.button.corner"].value}px`,
                        } as CSSProperties
                      }
                    >
                      <ArtboardContent
                        artboard={{
                          ...state.board,
                          elements: projected
                            .board(state.board.id)
                            .map(({ layer }) => layer),
                        }}
                        height={size.height}
                        elements={state.native.elements}
                        projection={projected}
                        appearance={state.native.appearance}
                        styles={state.native.styles}
                        artifactId={artifactId}
                        imageVersion={imageVersion}
                        imageBase={imageBase}
                        version={version}
                        onSelect={() => {}}
                        onOpenArtboard={() => {}}
                      />
                    </div>
                  </div>
                </>
              );
            })()}
          {(measured.error || failure) && (
            <p role="alert" className="text-sm text-destructive">
              {measured.error || failure}
            </p>
          )}
          <div className="flex gap-2">
            <Button
              type="button"
              disabled={!measured.intent || saving || (!!failure && !retryable)}
              onClick={() => void save()}
            >
              {failure && retryable ? "Retry" : "Save"}
            </Button>
            <Button
              type="button"
              variant="outline"
              disabled={saving}
              onClick={cancel}
            >
              Cancel
            </Button>
          </div>
        </DialogContent>
      )}
    </Dialog>
  );
}
