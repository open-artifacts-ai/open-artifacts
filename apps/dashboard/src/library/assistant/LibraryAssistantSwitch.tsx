import { LIBRARY_THREAD_FLAG } from "@oa/shared";
import type { ComponentProps } from "react";
import { useFlag } from "../../api/useFlag";
import { LibraryAssistant as OneShotAssistant } from "./LibraryAssistant";
import { LibraryThreadAssistant } from "./LibraryThreadAssistant";

/** #5948: the lasting conversation behind `ai.library_thread`, else #5425's panel. */
export function LibraryAssistant(
  props: ComponentProps<typeof OneShotAssistant>,
) {
  return useFlag(LIBRARY_THREAD_FLAG) ? (
    <LibraryThreadAssistant {...props} />
  ) : (
    <OneShotAssistant {...props} />
  );
}
