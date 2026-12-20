import { Button } from "@oa/ui/shadcn";
import { artifactPermissions, useHosted } from "../auth/permissions";
import { useMe } from "../auth/useMe";
import { useDocumentTitle } from "../layout/useDocumentTitle";
import { ArtifactRow, LibraryListHeader } from "./ArtifactRow";
import { H1, LIST, PAGE } from "./ui";
import { useArchive } from "./useArchive";
import { uniqueItems, useSentinel } from "./useInfinite";
import { useLibraryQuery } from "./useLibraryQuery";

export function Archived() {
  useDocumentTitle("Archived");
  const me = useMe();
  const meId = me.status === "authed" ? me.me.user.id : undefined;
  const hosted = useHosted();
  const query = useLibraryQuery({ scope: "all", archived: true });
  const items = uniqueItems(query.data?.pages);
  const sentinel = useSentinel(query);
  const restore = useArchive(false);
  return (
    <section className={PAGE}>
      <h1 className={H1}>Archived</h1>
      {query.isPending && <p role="status">Loading archived artifacts…</p>}
      {query.isError && (
        <p role="alert">
          Couldn’t load archived artifacts.{" "}
          <Button size="sm" onClick={() => void query.refetch()}>
            Retry
          </Button>
        </p>
      )}
      {query.isSuccess && !items.length && <p>No archived artifacts.</p>}
      <div className={LIST}>
        {items.length > 0 && (
          <LibraryListHeader showSpace controlsSlot="button" />
        )}
        {items.map((a) => (
          <ArtifactRow
            key={a.id}
            artifact={a}
            meId={meId}
            showSpace
            controlsSlot="button"
            controls={
              artifactPermissions(a, hosted).delete && (
                <Button
                  className="relative z-[1]"
                  size="sm"
                  variant="outline"
                  disabled={restore.isPending}
                  onClick={() => restore.mutate([a])}
                >
                  Unarchive
                </Button>
              )
            }
          />
        ))}
      </div>
      <div ref={sentinel} className="h-px" />
    </section>
  );
}
