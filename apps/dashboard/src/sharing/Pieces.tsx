import { shareRoleLabel } from "@oa/shared";
import type { Incoming } from "./api";
import "./sharing.css";

export function Role({ row }: { row: Incoming }) {
  return (
    <>
      <span className="pill">{shareRoleLabel(row.role)}</span>
      {row.role !== "viewer" && <span className="pill">View only for now</span>}
    </>
  );
}

export function Retry({
  title,
  detail,
  retry,
}: {
  title: string;
  detail: string;
  retry: () => void;
}) {
  return (
    <div role="alert" className="x-feedback">
      <span>
        <strong>{title}</strong>
        {detail}
      </span>
      <button type="button" className="btn sm" onClick={retry}>
        Retry
      </button>
    </div>
  );
}

export function Bars({ width }: { width: string }) {
  return (
    <span className="x-skel">
      <i className="x-bar" style={{ width }} />
      <i className="x-bar" style={{ width: "64%" }} />
    </span>
  );
}

export function Loading() {
  return (
    <div
      className="list-card"
      aria-busy="true"
      aria-label="Loading shares"
      role="status"
    >
      {["54%", "37%", "48%", "29%"].map((width) => (
        <div key={width} className="list-row">
          <span className="row-icon" />
          <Bars width={width} />
          <i className="x-bar" style={{ width: 44, height: 24 }} />
        </div>
      ))}
    </div>
  );
}
