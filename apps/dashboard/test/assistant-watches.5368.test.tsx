import { R } from "@oa/shared";
import { act, renderHook, waitFor } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { expect, it } from "vitest";
import {
  type AssistantWatch,
  useAssistantWatches,
  type WatchRequest,
} from "../src/api/assistantWatches";
import { installHarness, server, wrapper } from "./harness";

installHarness();

const request: WatchRequest = {
  operation: "op1",
  destination: "dest",
  thread: "thread",
  request: "prompt",
  source: "dest",
  event: "comment",
  hours: 1,
  credits: 4,
};
const initial: AssistantWatch = {
  id: "one",
  operation: "op1",
  state: "watching",
  event: "comment",
  created: 1,
  expires: 3600001,
  used: 1,
  reserved: 0,
  cap: 4,
  prompt: "Watch this",
};
const list = (watches: AssistantWatch[]) =>
  HttpResponse.json({ tasks: [], pages: [], repos: [], watches });

it("keeps the operation across a lost response and deduplicates save retries", async () => {
  const bodies: unknown[] = [];
  server.use(
    http.get(`*${R.aiWatches}`, () => list(bodies.length ? [initial] : [])),
    http.post(`*${R.aiWatches}`, async ({ request: req }) => {
      bodies.push(await req.json());
      return bodies.length === 1
        ? HttpResponse.error()
        : HttpResponse.json(initial);
    }),
  );
  const { result } = renderHook(() => useAssistantWatches("owner"), {
    wrapper,
  });
  await waitFor(() => expect(result.current.query.data?.watches).toEqual([]));
  await act(async () => {
    await expect(
      result.current.start.mutateAsync(request),
    ).rejects.toBeDefined();
  });
  expect(bodies).toEqual([request]);
  for (let i = 0; i < 2; ++i)
    await act(async () => {
      await result.current.start.mutateAsync(request);
    });
  expect(bodies).toEqual([request, request, request]);
  await waitFor(() =>
    expect(result.current.query.data?.watches).toEqual([initial]),
  );
});

it("rejects a mismatched receipt and reconciles only the confirmed watch", async () => {
  const second = { ...initial, id: "two" };
  let confirmed = false;
  server.use(
    http.get(`*${R.aiWatches}`, () =>
      list([{ ...initial, state: confirmed ? "stopped" : "watching" }, second]),
    ),
    http.post(`*${R.aiWatchStop("one")}`, () =>
      HttpResponse.json({ id: confirmed ? "one" : "two", state: "stopped" }),
    ),
  );
  const { result } = renderHook(() => useAssistantWatches("owner"), {
    wrapper,
  });
  await waitFor(() =>
    expect(result.current.query.data?.watches).toEqual([initial, second]),
  );
  await act(async () => {
    await expect(result.current.stop.mutateAsync("one")).rejects.toBeDefined();
  });
  expect(result.current.query.data?.watches).toEqual([initial, second]);
  confirmed = true;
  await act(async () => {
    await result.current.stop.mutateAsync("one");
  });
  await waitFor(() =>
    expect(result.current.query.data?.watches).toEqual([
      { ...initial, state: "stopped" },
      second,
    ]),
  );
});

it("never displays the previous member's task while loading the next member", async () => {
  let owner = "first";
  server.use(
    http.get(`*${R.aiWatches}`, () => list(owner === "first" ? [initial] : [])),
  );
  const { result, rerender } = renderHook(() => useAssistantWatches(owner), {
    wrapper,
  });
  await waitFor(() =>
    expect(result.current.query.data?.watches).toEqual([initial]),
  );
  owner = "second";
  rerender();
  expect(result.current.query.data).toBeUndefined();
  await waitFor(() => expect(result.current.query.data?.watches).toEqual([]));
});
