import {
  type DesignApplyComponentSchema,
  DesignCommitSchema,
  type DesignFieldApply,
  designPath,
} from "@oa/shared";
import { useQueryClient } from "@tanstack/react-query";
import { useRef, useState } from "react";
import type { z } from "zod";
import { ApiClientError, api } from "../api/client";

export type DesignTarget = {
  page?: string;
  artboard?: string;
  ids?: readonly string[];
  operation?:
    | "add-page"
    | "rename-page"
    | "geometry"
    | "measured-edit"
    | "layer-geometry"
    | "add-layer"
    | "component-insert"
    | "html-inline-text"
    | "html-source";
};
type Command =
  | Omit<DesignFieldApply, "requestId">
  | Omit<z.infer<typeof DesignApplyComponentSchema>, "requestId">
  | { version: number };
export type DesignIntent = {
  command: Command;
  requestId: string;
  source: "canvas" | "properties";
  target: DesignTarget;
};
export function retryableDesignError(error: unknown) {
  return (
    !(error instanceof ApiClientError) ||
    error.status === 0 ||
    error.status === 429 ||
    error.status >= 500
  );
}

export type DesignSave = {
  status: "idle" | "dirty" | "saving" | "saved" | "error" | "conflict";
  intent?: DesignIntent;
  error?: string;
  retryable?: boolean;
  errorDetails?: unknown;
  minimumSourceVersion?: number;
  saved?: z.infer<typeof DesignCommitSchema> & {
    undoable: boolean;
    target: DesignTarget;
  };
};

export function designIntent(
  command: Command,
  source: DesignIntent["source"],
  target: DesignTarget,
): DesignIntent {
  return { command, source, target, requestId: crypto.randomUUID() };
}

export function useDesignCommitState() {
  return {
    state: useState<DesignSave>({ status: "idle" }),
    lock: useRef(false),
    minimumSourceVersion: useRef(0),
  };
}

export function useDesignCommit(
  id: string,
  mode: "current" | "read-only" | "pinned",
  dirty: boolean,
  store: ReturnType<typeof useDesignCommitState>,
  uploading: boolean,
  sourceVersion: number | undefined,
  refresh: () => void,
) {
  const queryClient = useQueryClient();
  const [state, setState] = store.state;
  const { lock, minimumSourceVersion } = store;
  const writable = mode === "current" && state.status !== "saving";
  const sourceReady =
    sourceVersion !== undefined &&
    sourceVersion >= (state.minimumSourceVersion ?? 0);
  const canSubmit = writable && sourceReady;
  const submit = async (intent: DesignIntent) => {
    const undo = "version" in intent.command;
    // The receipt can arrive before React paints a loading state or fetches the
    // new source. Check the synchronously recorded version for old callbacks.
    if (
      !writable ||
      lock.current ||
      (!undo &&
        (sourceVersion === undefined ||
          sourceVersion < minimumSourceVersion.current))
    )
      throw new Error("Editing is unavailable while the Design updates.");
    lock.current = true;
    setState((previous) => ({
      ...previous,
      status: "saving",
      intent,
      error: undefined,
      retryable: undefined,
      errorDetails: undefined,
    }));
    try {
      const result = await api.send(
        "POST",
        `${designPath(id)}${undo ? "/undo" : ""}`,
        { ...intent.command, requestId: intent.requestId },
        DesignCommitSchema,
      );
      minimumSourceVersion.current = Math.max(
        minimumSourceVersion.current,
        result.version,
      );
      const saved = { ...result, target: intent.target, undoable: !undo };
      setState({
        status: "saved",
        saved,
        minimumSourceVersion: minimumSourceVersion.current,
      });
      return result;
    } catch (error) {
      if (
        error instanceof ApiClientError &&
        error.code === "version_conflict"
      ) {
        const details = error.details;
        if (
          details &&
          typeof details === "object" &&
          "currentVersion" in details &&
          typeof details.currentVersion === "number" &&
          Number.isSafeInteger(details.currentVersion)
        ) {
          minimumSourceVersion.current = Math.max(
            minimumSourceVersion.current,
            details.currentVersion,
          );
        }
      }
      setState((previous) => ({
        ...previous,
        status:
          error instanceof ApiClientError && error.code === "version_conflict"
            ? "conflict"
            : "error",
        retryable: retryableDesignError(error),
        minimumSourceVersion: minimumSourceVersion.current,
        errorDetails:
          error instanceof ApiClientError ? error.details : undefined,
        error:
          error instanceof Error
            ? error.message
            : "Couldn't save Design changes.",
      }));
      throw error;
    } finally {
      lock.current = false;
      void queryClient.invalidateQueries({ queryKey: ["design", id] });
      refresh();
    }
  };
  const clearError = (source: DesignIntent["source"]) => {
    if (lock.current) return;
    setState((previous) =>
      previous.intent?.source === source
        ? {
            status: previous.saved ? "saved" : "idle",
            saved: previous.saved,
            minimumSourceVersion: previous.minimumSourceVersion,
          }
        : previous,
    );
  };
  const status =
    dirty && (state.status === "idle" || state.status === "saved")
      ? "dirty"
      : state.status;
  const undoDisabledReason =
    mode !== "current"
      ? "This version is read only"
      : state.status === "saving" ||
          dirty ||
          uploading ||
          (state.error && state.intent?.source === "canvas")
        ? "Finish the pending change first"
        : !state.saved?.undoable
          ? "No saved change to undo"
          : state.status === "conflict" &&
              state.intent &&
              "version" in state.intent.command
            ? "A newer edit prevents Undo"
            : undefined;
  const undo = () => {
    const saved = state.saved;
    if (undoDisabledReason || !saved) return;
    const command = { version: saved.version };
    const intent =
      state.intent &&
      "version" in state.intent.command &&
      state.intent.command.version === command.version
        ? state.intent
        : designIntent(command, "properties", saved.target);
    return submit(intent);
  };
  return {
    ...state,
    status,
    mode,
    canSubmit,
    submit,
    clearError,
    undo,
    undoDisabledReason,
  };
}

export type DesignCommitController = ReturnType<typeof useDesignCommit>;
