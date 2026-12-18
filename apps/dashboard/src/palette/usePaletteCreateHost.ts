// #4513: the Library shell lends the palette its create context (see CreateHost).
import { useEffect, useRef } from "react";
import { useFlag } from "../api/useFlag";
import { type CreateHost, setCreateHost } from "./store";

export function usePaletteCreateHost(host: CreateHost) {
  const on = useFlag("app.command_palette");
  // Handlers are read at click time; only the data below re-registers.
  const latest = useRef(host);
  latest.current = host;
  const {
    docs,
    canCreateArtifacts,
    canCreateFolder,
    spaceId,
    folderId,
    folderName,
  } = host;
  const hasUpload = host.onUploadFiles !== undefined;
  const hasFolder = host.onNewFolder !== undefined;
  useEffect(() => {
    if (!on) return;
    setCreateHost({
      docs,
      canCreateArtifacts,
      canCreateFolder,
      spaceId,
      folderId,
      folderName,
      onUploadFiles: hasUpload
        ? () => latest.current.onUploadFiles?.()
        : undefined,
      onNewFolder: hasFolder ? () => latest.current.onNewFolder?.() : undefined,
    });
    return () => setCreateHost(null);
  }, [
    on,
    docs,
    canCreateArtifacts,
    canCreateFolder,
    spaceId,
    folderId,
    folderName,
    hasUpload,
    hasFolder,
  ]);
}
