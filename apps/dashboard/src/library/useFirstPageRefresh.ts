import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef } from "react";
import { fk } from "../api/folders";

/** An agent can publish into a new folder while Library is open. Refresh
 * both lists on the checklist's first unpublished → published transition. */
export function useFirstPageRefresh(live: boolean, published: boolean) {
  const qc = useQueryClient();
  const waiting = useRef(false);
  useEffect(() => {
    if (waiting.current && live && published) {
      void qc.invalidateQueries({ queryKey: ["artifacts"] });
      void qc.invalidateQueries({ queryKey: fk.top() });
    }
    waiting.current = live && !published;
  }, [live, published, qc]);
}
