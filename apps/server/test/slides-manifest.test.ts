import { SLIDES_LIMITS } from "@oa/shared";
import { expect, it, vi } from "vitest";
import { consumeSlidesManifest } from "../src/services/slides.js";

it.each([false, true])(
  "cancels an oversized unread R2 body even if cancel rejects (%s)",
  async (reject) => {
    const cancel = reject
      ? vi.fn().mockRejectedValue(new Error("closed"))
      : vi.fn().mockResolvedValue(undefined);
    const arrayBuffer = vi.fn();
    const obj = {
      size: SLIDES_LIMITS.manifestBytes + 1,
      body: { cancel },
      arrayBuffer,
    } as unknown as R2ObjectBody;
    await expect(consumeSlidesManifest(obj)).rejects.toMatchObject({
      code: "too_large",
    });
    expect(cancel).toHaveBeenCalledExactlyOnceWith();
    expect(arrayBuffer).not.toHaveBeenCalled();
  },
);

it("consumes and validates a bounded manifest without cancelling a consumed body", async () => {
  const deck = {
    schemaVersion: 1,
    assets: [],
    slides: [{ id: "cover", title: "Cover", text: "", alt: [] }],
  };
  const bytes = new TextEncoder().encode(JSON.stringify(deck));
  const cancel = vi.fn();
  const obj = {
    size: bytes.length,
    body: { cancel },
    arrayBuffer: vi.fn().mockResolvedValue(bytes.buffer),
  } as unknown as R2ObjectBody;
  await expect(consumeSlidesManifest(obj)).resolves.toEqual(deck);
  expect(cancel).not.toHaveBeenCalled();
});
