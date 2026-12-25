import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  MAX_PREFIX_LENGTH,
  parsePublishArgs,
  planR2Uploads,
  publishToR2,
  validateBucket,
  validatePrefix,
} from "./publish-r2.ts";
import { films } from "./storyboards.ts";
import { captions, timeline } from "./timeline.ts";

const temps: string[] = [];

function makeDist(
  cuts: Array<{ id: keyof typeof films; themes: Array<"light" | "dark"> }>,
) {
  const dir = mkdtempSync(join(tmpdir(), "oa-video-r2-"));
  temps.push(dir);
  const manifest: Record<string, unknown> = {};
  for (const { id, themes } of cuts) {
    const film = films[id];
    const shots = timeline(film);
    manifest[id] = {
      title: film.title,
      themes,
      cues: shots.map(({ start, end, voice }) => ({ start, end, voice })),
    };
    for (const theme of themes) {
      const cutDir = join(dir, theme, id);
      mkdirSync(cutDir, { recursive: true });
      writeFileSync(join(cutDir, "video.mp4"), `mp4-${theme}-${id}`);
      writeFileSync(join(cutDir, "poster.png"), `png-${theme}-${id}`);
      writeFileSync(join(cutDir, "captions.en.vtt"), captions(film));
    }
  }
  writeFileSync(join(dir, "landing.json"), JSON.stringify(manifest, null, 2));
  return dir;
}

afterEach(() => {
  for (const dir of temps.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("publish-r2", () => {
  it("plans deterministic R2 keys, MIME types, and immutable cache headers", () => {
    const distDir = makeDist([
      { id: "launch", themes: ["dark", "light"] },
      { id: "setup", themes: ["light"] },
    ]);

    const plan = planR2Uploads({ distDir, prefix: "/v1/" });
    expect(plan.prefix).toBe("v1");
    expect(plan.baseUrl).toBe("/videos/v1");
    expect(plan.films).toEqual(["launch", "setup"]);
    expect(
      plan.uploads.map((u) => [u.key, u.contentType, u.cacheControl]),
    ).toEqual([
      [
        "v1/light/launch/video.mp4",
        "video/mp4",
        "public, max-age=31536000, immutable",
      ],
      [
        "v1/light/launch/poster.png",
        "image/png",
        "public, max-age=31536000, immutable",
      ],
      [
        "v1/light/launch/captions.en.vtt",
        "text/vtt; charset=utf-8",
        "public, max-age=31536000, immutable",
      ],
      [
        "v1/dark/launch/video.mp4",
        "video/mp4",
        "public, max-age=31536000, immutable",
      ],
      [
        "v1/dark/launch/poster.png",
        "image/png",
        "public, max-age=31536000, immutable",
      ],
      [
        "v1/dark/launch/captions.en.vtt",
        "text/vtt; charset=utf-8",
        "public, max-age=31536000, immutable",
      ],
      [
        "v1/light/setup/video.mp4",
        "video/mp4",
        "public, max-age=31536000, immutable",
      ],
      [
        "v1/light/setup/poster.png",
        "image/png",
        "public, max-age=31536000, immutable",
      ],
      [
        "v1/light/setup/captions.en.vtt",
        "text/vtt; charset=utf-8",
        "public, max-age=31536000, immutable",
      ],
      ["v1/landing.json", "application/json", "public, max-age=300"],
    ]);
    expect(plan.totalBytes).toBeGreaterThan(0);
  });

  it("executes zero commands in --dry-run and exact wrangler r2 put args otherwise", () => {
    const distDir = makeDist([{ id: "setup", themes: ["light"] }]);
    const runner = vi.fn();

    const dry = publishToR2(
      {
        bucket: "open-artifacts-videos",
        prefix: "v1",
        distDir,
        dryRun: true,
        remote: true,
      },
      runner,
    );
    expect(dry.dryRun).toBe(true);
    expect(dry.uploaded).toBe(0);
    expect(dry.uploads).toHaveLength(4);
    expect(runner).not.toHaveBeenCalled();

    const live = publishToR2(
      {
        bucket: "open-artifacts-videos",
        prefix: "v1",
        distDir,
        dryRun: false,
        remote: true,
      },
      runner,
    );
    expect(live.uploaded).toBe(4);
    expect(runner).toHaveBeenCalledTimes(4);
    expect(runner).toHaveBeenNthCalledWith(1, "pnpm", [
      "--filter",
      "@oa/landing",
      "exec",
      "wrangler",
      "r2",
      "object",
      "put",
      "open-artifacts-videos/v1/light/setup/video.mp4",
      "--file",
      join(distDir, "light/setup/video.mp4"),
      "--content-type",
      "video/mp4",
      "--cache-control",
      "public, max-age=31536000, immutable",
      "--remote",
    ]);
    expect(runner).toHaveBeenNthCalledWith(3, "pnpm", [
      "--filter",
      "@oa/landing",
      "exec",
      "wrangler",
      "r2",
      "object",
      "put",
      "open-artifacts-videos/v1/light/setup/captions.en.vtt",
      "--file",
      join(distDir, "light/setup/captions.en.vtt"),
      "--content-type",
      "text/vtt; charset=utf-8",
      "--cache-control",
      "public, max-age=31536000, immutable",
      "--remote",
    ]);
  });

  it("rejects unsafe prefixes, invalid bucket names, empty manifests, and missing assets", () => {
    for (const bad of [
      "",
      "..",
      "v1/../x",
      "UPPER",
      "v1?a=1",
      "v1/..",
      "a".repeat(MAX_PREFIX_LENGTH + 1),
    ]) {
      expect(() => validatePrefix(bad), bad).toThrow(/Invalid R2 key prefix/);
    }
    expect(validatePrefix("a".repeat(MAX_PREFIX_LENGTH))).toBe(
      "a".repeat(MAX_PREFIX_LENGTH),
    );
    for (const bad of ["", "AB", "bad_bucket", "-leading", "a"]) {
      expect(() => validateBucket(bad), bad).toThrow(/Invalid R2 bucket name/);
    }

    const emptyDir = mkdtempSync(join(tmpdir(), "oa-video-empty-"));
    temps.push(emptyDir);
    writeFileSync(join(emptyDir, "landing.json"), "{}");
    expect(() => planR2Uploads({ distDir: emptyDir, prefix: "v1" })).toThrow(
      /No verified video cuts/,
    );

    const missingFileDir = makeDist([{ id: "launch", themes: ["light"] }]);
    rmSync(join(missingFileDir, "light/launch/poster.png"));
    expect(() =>
      planR2Uploads({ distDir: missingFileDir, prefix: "v1" }),
    ).toThrow(/Missing or empty video asset/);
  });

  it("parses CLI arguments and env defaults cleanly", () => {
    expect(
      parsePublishArgs(
        [
          "--",
          "--bucket",
          "oa-videos",
          "--prefix",
          "v2",
          "--dry-run",
          "--local",
        ],
        {},
      ),
    ).toEqual({
      bucket: "oa-videos",
      prefix: "v2",
      distDir: "dist",
      dryRun: true,
      remote: false,
      json: false,
    });
    expect(
      parsePublishArgs([], {
        OA_VIDEOS_R2_BUCKET: "from-env",
        OA_VIDEOS_R2_PREFIX: "v3",
      }),
    ).toMatchObject({ bucket: "from-env", prefix: "v3", remote: true });
    expect(() => parsePublishArgs(["--nope"], {})).toThrow(/Unknown argument/);
  });
});
