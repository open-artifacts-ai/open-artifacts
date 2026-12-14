import { createMemoryHistory } from "@tanstack/react-router";
import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import {
  inboxVisit,
  trackInboxVisits,
  useRestoreInboxScroll,
} from "../src/inbox/inboxHistory";
import { InboxReturn } from "../src/viewer/InboxReturn";

describe("#4659 contextual Inbox history", () => {
  const inbox = "/inbox?q=board&scope=all&sort=priority&group=page&page=2";
  const viewer = "/a/board";
  it("keeps the normal controls when rendered outside the router", () => {
    function Standalone() {
      useRestoreInboxScroll(true);
      return (
        <InboxReturn>
          <button type="button">Back</button>
        </InboxReturn>
      );
    }
    render(<Standalone />);
    expect(screen.getByRole("button", { name: "Back" })).not.toBeNull();
    expect(screen.queryByRole("link", { name: "Inbox" })).toBeNull();
  });
  it("carries the visit through replaces, versions and Forward only in its own tab", () => {
    const history = createMemoryHistory({ initialEntries: [inbox] });
    trackInboxVisits(history);
    history.push(`${viewer}?thread=one`);
    history.replace(viewer);
    history.push(`${viewer}/v/3`);
    history.push(`${viewer}/v/2`);
    expect(inboxVisit(history)).toMatchObject({ href: inbox, index: 0 });
    history.go(-3);
    expect(history.location.href).toBe(inbox);
    history.forward();
    expect(inboxVisit(history)?.href).toBe(inbox);
    history.push("/a/another");
    expect(inboxVisit(history)).toBeUndefined();
    const direct = createMemoryHistory({ initialEntries: [viewer] });
    trackInboxVisits(direct);
    expect(inboxVisit(direct)).toBeUndefined();
  });
  it.each(["/", "/folders/project"])(
    "does not reuse Inbox context after opening from %s",
    (path) => {
      const history = createMemoryHistory({ initialEntries: [inbox] });
      trackInboxVisits(history);
      history.push(viewer);
      history.back();
      history.push(path);
      history.push(viewer);
      expect(inboxVisit(history)).toBeUndefined();
    },
  );
});
