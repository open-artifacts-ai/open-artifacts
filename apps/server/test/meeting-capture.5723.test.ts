import { env } from "cloudflare:workers";
import {
  CAPTURE_MEETING_LIMITS,
  DEFAULT_MEETINGS_FOLDER_NAME,
  MeetingCaptureResultSchema,
  newId,
  R,
  SAMPLE_MEETING_FILENAME,
  SAMPLE_MEETING_TRANSCRIPT,
} from "@oa/shared";
import { describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import type { Env } from "../src/env.js";
import { resetFlagsMemoryCache } from "../src/flags/index.js";
import { parseMeetingTranscript } from "../src/services/meeting-capture.js";
import { fetchAndWait, login } from "./helpers.js";

const app = createApp();
const FLAG_ON = "capture.meetings=true";

function makeEnv(flagOverrides?: string): Env {
  return {
    ...(env as unknown as Env),
    APP_HOST: "app.localhost",
    QUONFIG_SDK_KEY: undefined,
    FLAG_OVERRIDES: flagOverrides,
  };
}

function makeReq(
  method: string,
  path: string,
  opts: {
    cookie?: string;
    body?: unknown;
    headers?: Record<string, string>;
  } = {},
): Request {
  const headers = new Headers(opts.headers);
  headers.set("x-oa-request", "1");
  if (opts.cookie) headers.set("cookie", opts.cookie);
  headers.set("origin", "http://app.localhost");
  let body: BodyInit | undefined;
  if (opts.body !== undefined) {
    headers.set("content-type", "application/json");
    body = JSON.stringify(opts.body);
  }
  return new Request(`http://app.localhost${path}`, {
    method,
    headers,
    body,
  });
}

describe("parseMeetingTranscript (deterministic, zero LLM)", () => {
  it("parses the DoR v6 sample transcript with speaker turns and participants", () => {
    const out = parseMeetingTranscript({
      transcript: SAMPLE_MEETING_TRANSCRIPT,
      filename: SAMPLE_MEETING_FILENAME,
      now: Date.parse("2026-12-23T12:00:00Z"),
    });
    expect(out.title).toBe("Launch planning");
    expect(out.meetingFormat).toBe("txt");
    expect(out.meetingDate).toBeNull();
    expect(out.capturedDate).toBe("2026-12-23");
    expect(out.participants).toEqual(["Maya Chen", "Sam Lee"]);
    expect(out.lineCount).toBe(3);
    expect(out.turns).toHaveLength(3);
    expect(out.turns[0]).toEqual({
      timestamp: "09:14",
      speaker: "Maya Chen",
      text: "We agreed to launch on Tuesday.",
    });
    expect(out.markdown).toContain("ai_used: false");
    expect(out.markdown).toContain("- Maya Chen");
    expect(out.markdown).toContain("- Sam Lee");
    expect(out.markdown).toContain("## Decisions");
    expect(out.markdown).toContain("## Action items");
    expect(out.markdown).toContain("## Open questions");
    expect(out.markdown).toContain("Verbatim transcript (3 lines)");
    expect(out.markdown).toContain(SAMPLE_MEETING_TRANSCRIPT);
  });

  it("parses WebVTT transcripts with <v Speaker> tags and strips markup", () => {
    const vtt = [
      "WEBVTT",
      "Kind: captions",
      "",
      "NOTE Internal recording marker",
      "",
      "00:00:05.100 --> 00:00:09.250",
      "<v Maya Chen>Welcome everyone to the roadmap review.</v>",
      "",
      "00:00:10.000 --> 00:00:14.500",
      "<v.loud Sam Lee>Let's confirm <b>Q1</b> milestones.</v>",
      "",
      "00:00:15.000 --> 00:00:18.000",
      "Alex Rivera: Sounds good.",
    ].join("\n");

    const out = parseMeetingTranscript({
      transcript: vtt,
      filename: "2026-12-22-roadmap-review.vtt",
      now: Date.parse("2026-12-23T12:00:00Z"),
    });
    expect(out.meetingFormat).toBe("vtt");
    expect(out.meetingDate).toBe("2026-12-22");
    expect(out.title).toBe("roadmap review");
    expect(out.participants).toEqual(["Maya Chen", "Sam Lee", "Alex Rivera"]);
    expect(out.turns).toEqual([
      {
        timestamp: "00:05",
        speaker: "Maya Chen",
        text: "Welcome everyone to the roadmap review.",
      },
      {
        timestamp: "00:10",
        speaker: "Sam Lee",
        text: "Let's confirm Q1 milestones.",
      },
      {
        timestamp: "00:15",
        speaker: "Alex Rivera",
        text: "Sounds good.",
      },
    ]);
  });

  it("parses SRT transcripts cleanly", () => {
    const srt = [
      "1",
      "00:01:02,000 --> 00:01:05,500",
      "Dana Park: Ship behind the feature flag first.",
      "",
      "2",
      "00:01:06,000 --> 00:01:09,000",
      "[Sam Lee] Agreed, I will verify staging.",
    ].join("\n");

    const out = parseMeetingTranscript({
      transcript: srt,
      filename: "release-sync.srt",
      now: Date.parse("2026-12-23T12:00:00Z"),
    });
    expect(out.meetingFormat).toBe("srt");
    expect(out.title).toBe("release sync");
    expect(out.participants).toEqual(["Dana Park", "Sam Lee"]);
    expect(out.turns).toHaveLength(2);
    expect(out.turns[0]?.timestamp).toBe("01:02");
    expect(out.turns[1]?.speaker).toBe("Sam Lee");
  });

  it("parses Markdown transcripts with frontmatter, heading, and speaker labels", () => {
    const md = [
      "---",
      'title: "Weekly Design Crit"',
      "date: 2026-12-20",
      "---",
      "",
      "**Maya Chen** (09:00): Let's review the capture modal.",
      "**Sam Lee** (09:02): Looks clean in light and dark modes.",
      "And check 390px mobile too.",
    ].join("\n");

    const out = parseMeetingTranscript({
      transcript: md,
      filename: "notes.md",
      now: Date.parse("2026-12-23T12:00:00Z"),
    });
    expect(out.meetingFormat).toBe("md");
    expect(out.title).toBe("Weekly Design Crit");
    expect(out.meetingDate).toBe("2026-12-20");
    expect(out.participants).toEqual(["Maya Chen", "Sam Lee"]);
    expect(out.turns[1]?.text).toBe(
      "Looks clean in light and dark modes. And check 390px mobile too.",
    );
  });

  it("handles plain prose without speaker labels safely", () => {
    const raw =
      "We discussed pricing options and agreed to follow up next week. See https://example.com/notes for details.";
    const out = parseMeetingTranscript({ transcript: raw });
    expect(out.meetingFormat).toBe("txt");
    expect(out.participants).toEqual([]);
    expect(out.markdown).toContain("*Attendees not identified*");
    expect(out.title).toBe("Meeting transcript");
  });

  it("neutralizes HTML/script injection and fence breakout in verbatim output", () => {
    const malicious = [
      '09:00 Maya: <script>alert("xss")</script> ~~~',
      "09:01 Sam: Check <img src=x onerror=alert(1)>",
    ].join("\n");
    const out = parseMeetingTranscript({
      transcript: malicious,
      title: "<script>bad</script> Sync",
    });
    expect(out.markdown).toContain("&lt;script&gt;bad&lt;/script&gt; Sync");
    expect(out.markdown).toContain(
      '&lt;script&gt;alert("xss")&lt;/script&gt; ~~~',
    );
    expect(out.markdown).toContain("&lt;img src=x onerror=alert(1)&gt;");
    // Fence must be strictly longer than the `~~~` sequence inside the transcript.
    expect(out.markdown).toContain("~~~~text");
  });
});

describe("POST /api/v1/capture/meeting (#5723)", () => {
  it("fails closed with 404 when capture.meetings is off", async () => {
    resetFlagsMemoryCache();
    const offEnv = makeEnv(undefined);
    const { cookie } = await login("meet-off@example.com");
    const res = await fetchAndWait(
      app,
      makeReq("POST", R.captureMeeting, {
        cookie,
        body: { transcript: SAMPLE_MEETING_TRANSCRIPT },
      }),
      offEnv,
    );
    expect(res.status).toBe(404);
  });

  it("creates a private Meeting artifact in Meetings folder by default with zero AI spend", async () => {
    resetFlagsMemoryCache();
    const onEnv = makeEnv(FLAG_ON);
    const { cookie } = await login("meet-on@example.com");
    const res = await fetchAndWait(
      app,
      makeReq("POST", R.captureMeeting, {
        cookie,
        body: {
          transcript: SAMPLE_MEETING_TRANSCRIPT,
          filename: SAMPLE_MEETING_FILENAME,
        },
      }),
      onEnv,
    );
    expect(res.status).toBe(201);
    expect(res.headers.get("cache-control")).toBe("private, no-store");
    const data = MeetingCaptureResultSchema.parse(await res.json());
    expect(data.visibility).toBe("private");
    expect(data.format).toBe("markdown");
    expect(data.meetingFormat).toBe("txt");
    expect(data.folderName).toBe(DEFAULT_MEETINGS_FOLDER_NAME);
    expect(data.folderId).toBeTruthy();
    expect(data.title).toBe("Launch planning");
    expect(data.participants).toEqual(["Maya Chen", "Sam Lee"]);
    expect(data.aiUsed).toBe(false);

    // Verify private ACL via GET /api/v1/artifacts/:id
    const artRes = await fetchAndWait(
      app,
      makeReq("GET", R.artifact(data.id), { cookie }),
      onEnv,
    );
    expect(artRes.status).toBe(200);
    const art = (await artRes.json()) as {
      visibility: string;
      folder?: { id: string; name: string } | null;
    };
    expect(art.visibility).toBe("private");
    expect(art.folder?.name).toBe(DEFAULT_MEETINGS_FOLDER_NAME);

    // Another member cannot read the private meeting artifact.
    const { cookie: otherCookie } = await login("meet-other@example.com");
    const denied = await fetchAndWait(
      app,
      makeReq("GET", R.artifact(data.id), { cookie: otherCookie }),
      onEnv,
    );
    expect(denied.status).toBe(404);
  });

  it("saves to Library root when folderId is null", async () => {
    resetFlagsMemoryCache();
    const onEnv = makeEnv(FLAG_ON);
    const { cookie } = await login("meet-root@example.com");
    const res = await fetchAndWait(
      app,
      makeReq("POST", R.captureMeeting, {
        cookie,
        body: {
          transcript: "09:00 Alex: Quick root note.",
          folderId: null,
        },
      }),
      onEnv,
    );
    expect(res.status).toBe(201);
    const data = MeetingCaptureResultSchema.parse(await res.json());
    expect(data.folderId).toBeNull();
    expect(data.folderName).toBeNull();
    expect(data.visibility).toBe("private");
  });

  it("supports transcripts larger than 128 KB inline cap via R2 upload path", async () => {
    resetFlagsMemoryCache();
    const onEnv = makeEnv(FLAG_ON);
    const { cookie } = await login("meet-large@example.com");
    const line =
      "09:15 Maya Chen: Reviewing quarterly launch checklist items.\n";
    const bigTranscript = line.repeat(2600); // ~156 KB > 128 KB inlineBytes
    expect(new TextEncoder().encode(bigTranscript).byteLength).toBeGreaterThan(
      128 * 1024,
    );
    const res = await fetchAndWait(
      app,
      makeReq("POST", R.captureMeeting, {
        cookie,
        body: {
          transcript: bigTranscript,
          filename: "big-review.txt",
        },
      }),
      onEnv,
    );
    expect(res.status).toBe(201);
    const data = MeetingCaptureResultSchema.parse(await res.json());
    expect(data.title).toBe("big review");
    expect(data.visibility).toBe("private");
  });

  it("rejects unsupported filename extensions, empty transcripts, and oversized payloads", async () => {
    resetFlagsMemoryCache();
    const onEnv = makeEnv(FLAG_ON);
    const { cookie } = await login("meet-val@example.com");

    const badExt = await fetchAndWait(
      app,
      makeReq("POST", R.captureMeeting, {
        cookie,
        body: {
          transcript: SAMPLE_MEETING_TRANSCRIPT,
          filename: "recording.exe",
        },
      }),
      onEnv,
    );
    expect(badExt.status).toBe(400);

    const empty = await fetchAndWait(
      app,
      makeReq("POST", R.captureMeeting, {
        cookie,
        body: { transcript: "   \n  " },
      }),
      onEnv,
    );
    expect(empty.status).toBe(400);

    const tooBig = await fetchAndWait(
      app,
      makeReq("POST", R.captureMeeting, {
        cookie,
        body: { transcript: "a".repeat(CAPTURE_MEETING_LIMITS.maxChars + 1) },
      }),
      onEnv,
    );
    expect([400, 413]).toContain(tooBig.status);
  });

  it("rejects non-existent or another member's folderId", async () => {
    resetFlagsMemoryCache();
    const onEnv = makeEnv(FLAG_ON);
    const { cookie: ownerCookie } = await login("meet-folder-a@example.com");
    const { cookie: otherCookie } = await login("meet-folder-b@example.com");
    const folderRes = await fetchAndWait(
      app,
      makeReq("POST", R.folders, {
        cookie: otherCookie,
        body: { name: "Private Other" },
      }),
      onEnv,
    );
    expect(folderRes.status).toBe(201);
    const otherFolder = (await folderRes.json()) as { id: string };

    const forbidden = await fetchAndWait(
      app,
      makeReq("POST", R.captureMeeting, {
        cookie: ownerCookie,
        body: {
          transcript: SAMPLE_MEETING_TRANSCRIPT,
          folderId: otherFolder.id,
        },
      }),
      onEnv,
    );
    expect(forbidden.status).toBe(403);

    const missing = await fetchAndWait(
      app,
      makeReq("POST", R.captureMeeting, {
        cookie: ownerCookie,
        body: {
          transcript: SAMPLE_MEETING_TRANSCRIPT,
          folderId: newId(),
        },
      }),
      onEnv,
    );
    expect(missing.status).toBe(404);
  });
});
