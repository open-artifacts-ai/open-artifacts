import {
  EntityTimelineHeaderBack,
  EntityTimelineView,
} from "../viewer/connections/ConnectionsPanel";
import "../viewer/connections/connections.css";

export function EntityTimelinePage({ entityId }: { entityId: string }) {
  return (
    <main className="oa-entity-page" data-entity-timeline-page="">
      <EntityTimelineHeaderBack />
      <div className="oa-entity-page-card">
        <div className="oa-conn-head">
          <h2>Entity timeline</h2>
        </div>
        <EntityTimelineView entityRef={entityId} />
      </div>
    </main>
  );
}
