import { LIBRARY_THREAD_FLAG } from "@oa/shared";
import type { ComponentProps } from "react";
import { useFlag } from "../../api/useFlag";
import { LibraryAssistant as OneShotAssistant } from "./LibraryAssistant";
import { LibraryThreadAssistant } from "./LibraryThreadAssistant";

/** #5948: the lasting conversation behind `ai.library_thread`, else #5425's panel. */
export function LibraryAssistant({
  selectedPages,
  sendTimeoutMs,
  stallTimeoutMs,
  ...props
}: ComponentProps<typeof OneShotAssistant> & {
  selectedPages?: { id: string; title: string }[];
  sendTimeoutMs?: number;
  stallTimeoutMs?: number;
}) {
  return useFlag(LIBRARY_THREAD_FLAG) ? (
    <LibraryThreadAssistant
      {...props}
      selectedPages={selectedPages}
      sendTimeoutMs={sendTimeoutMs}
      stallTimeoutMs={stallTimeoutMs}
    />
  ) : (
    <OneShotAssistant {...props} />
  );
}
