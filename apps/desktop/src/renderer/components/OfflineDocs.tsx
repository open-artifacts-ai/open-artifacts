import {
  type ReactNode,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import type { CachedDoc } from "../../preload/chrome-bridge.ts";
import "./offline-docs.css";

// Launch Offline (Edge States §7), using the companion's offline card and
// the shell's Doc column. Text only: no links, HTML or external resources.
export function OfflineDocs({
  children,
}: {
  children: (list: ReactNode) => ReactNode;
}) {
  const [docs, setDocs] = useState<CachedDoc[]>([]);
  const [selected, setSelected] = useState<CachedDoc>();
  const [body, setBody] = useState<string | null>();
  const reader = useRef<HTMLElement>(null);
  const opener = useRef<HTMLButtonElement>(null);

  useLayoutEffect(() => {
    if (selected) reader.current?.focus();
    else opener.current?.focus();
  }, [selected]);

  useEffect(() => {
    const bridge = window.oaDesktop;
    if (!bridge?.app.cachedDocs) return;
    let active = true;
    const list = async () => {
      const rows = await bridge.app.cachedDocs?.().catch(() => []);
      if (!active) return;
      setDocs(rows ?? []);
      setSelected((previous) =>
        rows?.some((row) => row.artifactId === previous?.artifactId)
          ? previous
          : undefined,
      );
    };
    void list();
    const unsubscribe = bridge.events?.onStateChanged(() => void list());
    return () => {
      active = false;
      unsubscribe?.();
    };
  }, []);

  useEffect(() => {
    if (!selected) return;
    let active = true;
    void window.oaDesktop?.app
      .readCachedDoc?.(selected.artifactId)
      .then((text) => {
        if (active) setBody(text);
      })
      .catch(() => {
        if (active) setBody(null);
      });
    return () => {
      active = false;
    };
  }, [selected]);

  const list = docs.length > 0 && (
    <section aria-label="Synced Docs" className="oa-offline-list">
      {docs.map((doc) => (
        <button
          type="button"
          className="oa-rec-detail"
          key={doc.artifactId}
          onClick={(event) => {
            opener.current = event.currentTarget;
            setBody(undefined);
            setSelected(doc);
          }}
        >
          <span>
            <strong>{doc.name}</strong>
            <br />
            {doc.folder}
          </span>
          <span className="oa-pill">Read-only</span>
        </button>
      ))}
    </section>
  );

  // Keep the recovery chrome, list scroll position and originating button.
  return (
    <>
      <div className="oa-offline-home" hidden={!!selected}>
        {children(list)}
      </div>
      {selected && (
        <section className="oa-offline-doc" aria-label="Offline Doc">
          <div className="oa-offline-col oa-banner warn" role="status">
            <span>Offline · Read-only · Last synced copy</span>
            <button
              type="button"
              className="oa-btn sm"
              onClick={() => setSelected(undefined)}
            >
              Back to Home
            </button>
          </div>
          <article
            className="oa-offline-scroll"
            aria-label={selected.name}
            ref={reader}
            tabIndex={-1}
          >
            <div className="oa-offline-col">
              <h2>{selected.name}</h2>
              <div className="oa-offline-text">
                {body === undefined
                  ? "Opening…"
                  : body === ""
                    ? "This Doc is empty."
                    : (body ?? "This copy is no longer available.")}
              </div>
            </div>
          </article>
        </section>
      )}
    </>
  );
}
