import type { StreamListItem, Token } from "@oa/shared";
import { HttpResponse, http, type RequestHandler } from "msw";

/**
 * Mock-only (#3998 S3a): ?mock=streams[&streams=live|empty]&flags=artifacts.streams.
 * Settings › Connections with the design of record's rows: two stream keys and a
 * read-only key in Personal access tokens, and (live) three streams under Live
 * telemetry streams: producer live, live with refused frames, and idle.
 * Dev and Playwright only.
 */
const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
const H = 3_600_000;

const readKey: Token = {
  id: "tok_read",
  label: "CI Release Script",
  createdAt: ago(14 * 24 * H),
  lastUsedAt: ago(H),
  versionsPublished: 0,
  scope: "read",
};

const streamKeys: Token[] = [
  {
    id: "sk_ci",
    label: "MacBook Pro · ci-build-logs",
    createdAt: ago(2 * H),
    lastUsedAt: ago(2_000),
    versionsPublished: 0,
    scope: "stream",
    streamName: "ci-build-logs",
  },
  {
    id: "sk_gpu",
    label: "GPU Box · gpu-train-01",
    createdAt: ago(3 * 24 * H),
    lastUsedAt: ago(18 * 60_000),
    versionsPublished: 0,
    scope: "stream",
    streamName: "gpu-train-01",
  },
];

const health = (
  stream: string,
  o: Partial<NonNullable<StreamListItem["health"]>>,
): NonNullable<StreamListItem["health"]> => ({
  stream,
  producerConnected: true,
  lastFrameAt: Date.now() - 2_000,
  acceptedFrames: 100,
  refusedFrames: 0,
  activeViewers: 0,
  bufferedFrames: 100,
  allowedActions: [],
  ...o,
});

const streams: StreamListItem[] = [
  {
    name: "ci-build-logs",
    keys: 1,
    health: health("ci-build-logs", { activeViewers: 4 }),
  },
  {
    name: "deploy-canary",
    keys: 1,
    health: health("deploy-canary", {
      activeViewers: 2,
      refusedFrames: 14,
      lastFrameAt: Date.now() - 1_000,
    }),
  },
  {
    name: "gpu-train-01",
    keys: 1,
    health: health("gpu-train-01", {
      producerConnected: false,
      lastFrameAt: Date.now() - 18 * 60_000,
    }),
  },
];

export const streamsHandlers = (empty: boolean): RequestHandler[] => [
  http.get("*/api/v1/tokens", () =>
    HttpResponse.json(empty ? [readKey] : [...streamKeys, readKey]),
  ),
  http.get("*/api/v1/streams", () => HttpResponse.json(empty ? [] : streams)),
];
