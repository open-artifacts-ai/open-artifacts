import type { McpServer } from "@modelcontextprotocol/server";
import { ApiError } from "../../http/errors.js";
import { streamsOn } from "../../streams/flag.js";
import { streamHubStub } from "../../streams/hub.js";
import { guard, ok, type ToolEnv } from "../server.js";
import { toolConfig } from "../tool-defs.js";

export function registerStreamTools(server: McpServer, t: ToolEnv): void {
  server.registerTool("stream_health", toolConfig("stream_health"), (input) =>
    guard(async () => {
      if (!(await streamsOn(t.env, t.caller, t.exec))) {
        throw new ApiError(
          "not_found",
          "Live telemetry streams are disabled on this instance",
        );
      }
      const stub = streamHubStub(t.env, t.user.id, input.stream);
      if (!stub) {
        throw new ApiError(
          "not_found",
          "Live telemetry streams are disabled on this instance",
        );
      }
      const health = await stub.health(input.stream);
      const status = health.producerConnected ? "connected" : "offline";
      return ok(
        `Stream "${health.stream}": producer ${status}, ${health.activeViewers} active viewer(s), ${health.acceptedFrames} accepted frame(s), ${health.refusedFrames} refused frame(s), ${health.bufferedFrames} buffered.`,
        { ...health },
      );
    }),
  );
}
