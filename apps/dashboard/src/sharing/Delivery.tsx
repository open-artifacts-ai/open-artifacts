import type { Share } from "@oa/shared";
import "./sharing.css";

export function sharingGuidance(outsideOff: boolean) {
  return outsideOff
    ? "Only workspace members can be added."
    : "People on other instances can accept in Shared with me.";
}

export function Delivery({ row }: { row: Share }) {
  const delivery = row.delivery;
  if (!delivery) return null;
  let badge = "Sent",
    detail = "Instance stays hidden until accepted",
    tone = "";
  if (delivery.state === "waiting") {
    badge = `Waiting for ${row.name || row.email.split("@")[0]} to join`;
    tone = " warn";
  } else if (delivery.state === "accepted") {
    let url: URL;
    try {
      url = new URL(delivery.origin);
    } catch {
      return null;
    }
    if (url.protocol !== "https:" || url.origin !== delivery.origin)
      return null;
    badge = `via ${url.host}`;
    detail = "Accepted in Shared with me";
    tone = " acc mono";
  }
  return (
    <span className="xshare">
      <span className="person-sub">
        <bdi className={`pill${tone}`}>{badge}</bdi>
        <span>{detail}</span>
      </span>
    </span>
  );
}

export function OutsideOff({ workspace }: { workspace: string }) {
  return (
    <div className="xshare">
      <div className="notice-box warn">
        <strong>Sharing outside {workspace} is off.</strong> Your workspace
        admin turned off outside sharing (covers guests and other Open Artifacts
        instances). Only workspace members can be added.
      </div>
    </div>
  );
}
