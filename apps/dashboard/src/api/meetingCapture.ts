// #5723: API mutation hook for POST /api/v1/capture/meeting.
// Never call unless `useFlag(CAPTURE_MEETINGS_FLAG)` is true and the caller is
// an uncapped, non-guest authenticated member.
import {
  type MeetingCaptureInput,
  type MeetingCaptureResult,
  MeetingCaptureResultSchema,
  R,
} from "@oa/shared";
import { useQueryClient } from "@tanstack/react-query";
import { useCallback, useState } from "react";
import { api } from "./client";
import { fk } from "./folders";

export function useCaptureMeeting() {
  const qc = useQueryClient();
  const [isPending, setIsPending] = useState(false);

  const capture = useCallback(
    async (
      input: MeetingCaptureInput,
      signal?: AbortSignal,
    ): Promise<MeetingCaptureResult> => {
      setIsPending(true);
      try {
        const result = await api.send<MeetingCaptureResult>(
          "POST",
          R.captureMeeting,
          input,
          MeetingCaptureResultSchema,
          signal,
        );
        await Promise.all([
          qc.invalidateQueries({ queryKey: ["artifacts"] }),
          qc.invalidateQueries({ queryKey: fk.all }),
        ]);
        return result;
      } finally {
        setIsPending(false);
      }
    },
    [qc],
  );

  return { capture, isPending };
}
