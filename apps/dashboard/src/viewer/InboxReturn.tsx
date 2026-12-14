import { useRouter } from "@tanstack/react-router";
import { ArrowLeft } from "lucide-react";
import type { ReactNode } from "react";
import { inboxVisit } from "../inbox/inboxHistory";
import "./inboxReturn.css";

export function InboxReturn({ children }: { children?: ReactNode }) {
  const history = useRouter({ warn: false })?.history;
  if (!history) return children ?? null;
  const visit = inboxVisit(history);
  if (!visit) return children ?? null;
  return (
    <>
      <a
        className="oa-inbox-return"
        href={visit.href}
        onClick={(event) => {
          if (
            event.button ||
            event.metaKey ||
            event.ctrlKey ||
            event.shiftKey ||
            event.altKey
          )
            return;
          event.preventDefault();
          history.go(visit.index - history.location.state.__TSR_index);
        }}
      >
        <ArrowLeft size={15} strokeWidth={1.85} aria-hidden="true" /> Inbox
      </a>
      {!children && <span className="oa-inbox-separator" aria-hidden="true" />}
    </>
  );
}
