import { expect, it } from "vitest";
import { siteVideos, timecode } from "../src/lib/videos";

const launch = {
  title: "From a chat to a picnic",
  themes: ["light", "dark"],
  cues: [
    { start: 0, end: 5, voice: "We’re planning a picnic." },
    { start: 5, end: 85, voice: "Can you spot what we forgot?" },
  ],
};

it("does not advertise private review cuts or an unpublished destination", () => {
  for (const base of [
    undefined,
    "",
    "  ",
    "//other.test",
    "/media/../private",
    "https://other.test/cuts",
    "/media?token=abcd",
  ]) {
    expect(siteVideos({ launch }, base).size).toBe(0);
  }
  expect(siteVideos({}, "/videos").size).toBe(0);
});

it("limits the six cuts to the approved destinations and uses the actual edit", () => {
  const placements = [
    ["launch", "/"],
    ["setup", "get-started"],
    ["comments", "asks-and-comments"],
    ["formats", "formats"],
    ["memory", "memory"],
    ["sharing", "sharing"],
  ];
  const entries = Object.fromEntries(placements.map(([id]) => [id, launch]));
  const videos = siteVideos({ ...entries, download: launch }, "/media/v1/");
  expect(videos.size).toBe(6);
  for (const [id, page] of placements) {
    expect(videos.get(page)).toEqual({
      id,
      title: launch.title,
      cues: launch.cues,
      duration: 85,
      light: `/media/v1/light/${id}`,
      dark: `/media/v1/dark/${id}`,
    });
  }
  expect([0, 5, 59, 60, 75, 85].map(timecode)).toEqual([
    "0:00",
    "0:05",
    "0:59",
    "1:00",
    "1:15",
    "1:25",
  ]);
});

it("uses the only complete theme and omits malformed or incomplete neighbors", () => {
  const videos = siteVideos(
    {
      launch: { ...launch, themes: [] },
      setup: { ...launch, title: "" },
      comments: { ...launch, themes: ["../unreleased"] },
      formats: { ...launch, cues: [] },
      memory: { ...launch, cues: [launch.cues[1]] },
      sharing: { ...launch, themes: ["dark"] },
    },
    "/videos",
  );
  expect([...videos.keys()]).toEqual(["sharing"]);
  expect(videos.get("sharing")).toMatchObject({
    light: "/videos/dark/sharing",
    dark: "/videos/dark/sharing",
  });
});
