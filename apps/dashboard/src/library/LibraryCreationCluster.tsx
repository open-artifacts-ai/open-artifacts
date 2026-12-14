import { FolderPlus } from "lucide-react";
import type { HTMLAttributes, ReactNode } from "react";
import "./libraryHeaderV2.css";

/**
 * #4507: Row 1 creation cluster (New folder, ↑ Upload, + New ▾) shared by
 * Library and FolderView (Design of Record 5qXBmHGMEiRrwBzY). Each surface
 * supplies the upload and + New elements (their targets differ); the New
 * folder button and the cluster layout are drawn here once. A read-only or
 * sealed folder passes nothing, and the cluster renders no children.
 */
export function LibraryCreationCluster({
  canCreateFolder,
  onNewFolder,
  upload,
  menu,
  ...rest
}: {
  canCreateFolder: boolean;
  onNewFolder: () => void;
  upload?: ReactNode;
  menu?: ReactNode;
} & Omit<HTMLAttributes<HTMLDivElement>, "children">) {
  return (
    <div {...rest} className="libv2-actions" data-library-creation-cluster="">
      {canCreateFolder && (
        <button
          type="button"
          className="libv2-btn libv2-btn-mob-icon"
          aria-label="New folder"
          onClick={onNewFolder}
        >
          <FolderPlus className="size-[14px]" aria-hidden="true" />
          <span className="libv2-mob-hide">New folder</span>
        </button>
      )}
      {upload}
      {menu}
    </div>
  );
}
