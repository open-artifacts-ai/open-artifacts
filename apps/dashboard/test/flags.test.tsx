import { DEFAULT_RUNTIME_FLAGS, type Me } from "@oa/shared";
import { fixtures } from "@oa/shared/mocks";
import { renderHook } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { qk } from "../src/api/queries";
import { useFlag } from "../src/api/useFlag";
import { installHarness, lastClient, wrapper } from "./harness";

installHarness();

describe("useFlag (#3947)", () => {
  it("defaults to the compiled default (off) before /me loads", () => {
    const { result } = renderHook(() => useFlag("folders.enabled"), {
      wrapper,
    });
    expect(result.current).toBe(false);
    const { result: chat } = renderHook(() => useFlag("comments.page_chat"), {
      wrapper,
    });
    expect(chat.current).toBe(false);
  });

  it("reads me.flags", () => {
    lastClient.setQueryData<Me>(qk.me, {
      ...fixtures.me,
      flags: { ...DEFAULT_RUNTIME_FLAGS, "folders.enabled": true },
    });
    const { result } = renderHook(() => useFlag("folders.enabled"), {
      wrapper,
    });
    expect(result.current).toBe(true);
    const { result: chat } = renderHook(() => useFlag("comments.page_chat"), {
      wrapper,
    });
    expect(chat.current).toBe(false);
  });

  it("falls back per key when a flag is missing from me.flags", () => {
    lastClient.setQueryData<Me>(qk.me, {
      ...fixtures.me,
      flags: {
        "folders.enabled": true,
        "comments.page_chat": false,
        "comments.ask_cards_v2": false,
        // agents.consolidated_view intentionally absent
      } as Me["flags"],
    });
    const { result } = renderHook(() => useFlag("agents.consolidated_view"), {
      wrapper,
    });
    expect(result.current).toBe(false);
  });
});
