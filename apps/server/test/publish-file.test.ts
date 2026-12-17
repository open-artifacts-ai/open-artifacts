import { env } from "cloudflare:workers";
import { LIMITS, newId, R, UploadCreatedSchema } from "@oa/shared";
import { describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import type { Env } from "../src/env.js";
import { materializeNative } from "../src/page-reads/native-capture.js";
import { materialize, type Plan } from "../src/services/manifest.js";
import { api, login } from "./helpers.js";

const e = env as unknown as Env;
const app = createApp();

for (const [format, write] of [
  ["html", materialize],
  ["design", materializeNative],
] as const) {
  const plan = (files: Plan["files"]): Plan => ({
    format,
    entry: "index.html",
    language: null,
    files,
  });

  describe(`${format} publish files`, () => {
    it("hashes UTF-8 text and only the supplied byte range when requested", async () => {
      const bytes = Uint8Array.of(42, 0, 255, 1, 128, 42).subarray(1, 5);
      const input = plan([
        { path: "index.html", source: { text: "Café 🌱 漢字", size: 17 } },
        { path: "asset.bin", source: { bytes } },
      ]);
      const { manifest } = await write(e, newId(), newId(), input, {
        digest: true,
      });
      expect(manifest).toMatchObject([
        {
          path: "index.html",
          size: 17,
          digest:
            "013fd9c8a0f4a2623616e1290d817f2f4d086aadea98f327f8f319ec8f4773a5",
        },
        {
          path: "asset.bin",
          size: 4,
          digest:
            "edc81f7e4ee358fb91e94bd9bd74079c3dcba36f40f2c8a36e7ae0567afecc8f",
        },
      ]);
      const plain = await write(e, newId(), newId(), input);
      for (const file of plain.manifest)
        expect(file).not.toHaveProperty("digest");
    });

    it("distinguishes a foreign upload from an incomplete one before writing", async () => {
      const { cookie, userId } = await login(`files-${newId()}@example.com`);
      const path = "image.png";
      const r = await api(app, R.uploads, cookie, {
        method: "POST",
        body: { path, size: 4, contentType: "image/png" },
      });
      expect(r.status).toBe(201);
      const { uploadId, artifactId } = UploadCreatedSchema.parse(
        await r.json(),
      );
      const input = plan([
        { path: "index.html", source: { text: "x", size: 1 } },
        { path, source: { uploadId } },
      ]);
      await expect(write(e, artifactId, newId(), input)).rejects.toMatchObject({
        code: "bad_request",
        details: { path, reason: "invalid_upload" },
        message:
          "This upload was already used or has expired. Create a new one with create_upload.",
      });
      await expect(write(e, artifactId, userId, input)).rejects.toMatchObject({
        code: "bad_request",
        details: { path, reason: "upload_incomplete" },
        message:
          "The bytes for this upload have not arrived. PUT the file to the upload url, then publish again.",
      });
      expect(
        (await env.FILES.list({ prefix: `files/${artifactId}/` })).objects,
      ).toHaveLength(0);
    });

    it("reports the total byte limit with the files path", async () => {
      const keep = {
        path: "large.bin",
        key: "prior",
        size: LIMITS.publishBytes,
        contentType: "application/octet-stream",
      };
      const input = plan([
        { path: keep.path, source: { keep } },
        { path: "index.html", source: { text: "x", size: 1 } },
      ]);
      await expect(write(e, newId(), newId(), input)).rejects.toMatchObject({
        code: "too_large",
        details: { path: "files", reason: "too_large" },
        message: `"files" exceeds the ${LIMITS.publishBytes}-byte limit. Split it, or publish a smaller file.`,
      });
    });
  });
}
