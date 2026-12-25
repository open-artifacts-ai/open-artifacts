import { readFileSync } from "node:fs";
import { z } from "astro/zod";

// The review pipeline also names social, Download and Agent bus destinations.
// Only these placements belong to the site player.
const placements = {
  launch: "/",
  setup: "get-started",
  comments: "asks-and-comments",
  formats: "formats",
  memory: "memory",
  sharing: "sharing",
};

const film = z.object({
  title: z.string().trim().min(1),
  themes: z.array(z.enum(["light", "dark"])).min(1),
  cues: z
    .array(
      z.object({
        start: z.int().nonnegative(),
        end: z.int().positive(),
        voice: z.string().trim().min(1),
      }),
    )
    .min(1),
});

export function timecode(seconds: number) {
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

export type SiteVideo = {
  id: string;
  title: string;
  duration: number;
  cues: z.infer<typeof film>["cues"];
  light: string;
  dark: string;
};

// A manifest describes verified local cuts. Publication is a separate step.
// Require a same-origin path for the public copy under the site's media CSP.
export function siteVideos(
  manifest: Record<string, unknown>,
  baseUrl?: string,
) {
  const videos = new Map<string, SiteVideo>();
  const root = baseUrl?.trim().replace(/\/$/, "");
  if (!root || !/^(?:\/[\w-][\w.-]*)+$/.test(root)) return videos;

  for (const [id, page] of Object.entries(placements)) {
    const result = film.safeParse(manifest[id]);
    if (!result.success) continue;
    const { title, themes, cues } = result.data;
    if (
      cues.some(
        ({ start, end }, i) =>
          start !== (cues[i - 1]?.end ?? 0) || end <= start,
      )
    )
      continue;
    const directory = (theme: "light" | "dark") =>
      `${root}/${themes.includes(theme) ? theme : themes[0]}/${id}`;
    videos.set(page, {
      id,
      title,
      duration: cues[cues.length - 1].end,
      cues,
      light: directory("light"),
      dark: directory("dark"),
    });
  }
  return videos;
}

function readManifest(path?: string): Record<string, unknown> {
  const target = path?.trim();
  if (!target) return {};
  try {
    return JSON.parse(readFileSync(target, "utf8")) ?? {};
  } catch {
    console.warn(
      "Could not read LANDING_VIDEO_MANIFEST. Omitting video slots.",
    );
    return {};
  }
}

export const videos = siteVideos(
  readManifest(import.meta.env.LANDING_VIDEO_MANIFEST),
  import.meta.env.LANDING_VIDEO_BASE_URL,
);
