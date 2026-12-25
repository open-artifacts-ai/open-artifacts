import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  hashReviewerPassword,
  parseArgs,
  REVIEWER_SEED_ARTIFACTS,
  REVIEWER_SEED_ASKS,
  REVIEWER_SEED_COMMENTS,
  REVIEWER_SEED_FOLDERS,
  run,
  seedDirectoryReviewer,
} from "./seed-directory-reviewer.ts";

const ROOT = join(import.meta.dirname, "../..");

describe("seed-directory-reviewer CLI & fixtures (#5661 Deliverable 3)", () => {
  it("generates PBKDF2-SHA256 hashes in the exact server format", async () => {
    const salt = new Uint8Array(16).fill(7);
    const h1 = await hashReviewerPassword("Sample-Reviewer-Pass-123!", salt);
    const h2 = await hashReviewerPassword("Sample-Reviewer-Pass-123!", salt);
    expect(h1).toBe(h2);
    expect(h1).toMatch(
      /^pbkdf2_sha256\$100000\$[A-Za-z0-9_-]{22}\$[A-Za-z0-9_-]{43}$/,
    );
  });

  it("matches all 5 positive and 3 negative review test cases in plugin.json with zero PII or secrets", () => {
    const pluginJson = JSON.parse(
      readFileSync(
        join(ROOT, "packages/agent-plugin/plugin/plugin.json"),
        "utf8",
      ),
    ) as {
      extensions: {
        "com.openai": {
          review: {
            test_cases: {
              positive: Array<{ prompt: string; tools_triggered: string }>;
              negative: Array<{ prompt: string }>;
            };
          };
        };
      };
    };

    const { positive, negative } =
      pluginJson.extensions["com.openai"].review.test_cases;
    expect(positive).toHaveLength(5);
    expect(negative).toHaveLength(3);

    // Case 1: at least 5 recent private pages, all with unique importKeys, none colliding with "Weekly Status" (Case 4)
    expect(REVIEWER_SEED_ARTIFACTS.length).toBeGreaterThanOrEqual(5);
    const keys = new Set(REVIEWER_SEED_ARTIFACTS.map((a) => a.importKey));
    expect(keys.size).toBe(REVIEWER_SEED_ARTIFACTS.length);
    for (const a of REVIEWER_SEED_ARTIFACTS) {
      expect(a.visibility).toBe("private");
      expect(a.title.toLowerCase()).not.toBe("weekly status");
      expect(REVIEWER_SEED_FOLDERS).toContain(a.folder);
    }

    // Cases 2 & 3: launch readiness artifact with clear H2 sections
    const launch = REVIEWER_SEED_ARTIFACTS.find(
      (a) => a.slug === "launch-readiness",
    );
    expect(launch).toBeDefined();
    if (!launch) throw new Error("missing launch-readiness artifact");
    expect(launch.title.toLowerCase()).toContain("launch readiness");
    expect(
      (launch.content.match(/^## /gm) ?? []).length,
    ).toBeGreaterThanOrEqual(4);

    // Case 5: open review comment thread + answered Ask decision on launch-readiness
    expect(
      REVIEWER_SEED_COMMENTS.some((c) => c.artifactSlug === "launch-readiness"),
    ).toBe(true);
    expect(
      REVIEWER_SEED_ASKS.some(
        (a) =>
          a.artifactSlug === "launch-readiness" && Boolean(a.answerOptionId),
      ),
    ).toBe(true);

    // Zero PII (emails, phone numbers, SSNs) and zero secret prefixes anywhere in seed payloads
    const allText = JSON.stringify({
      artifacts: REVIEWER_SEED_ARTIFACTS,
      comments: REVIEWER_SEED_COMMENTS,
      asks: REVIEWER_SEED_ASKS,
    });
    expect(allText).not.toMatch(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-z]{2,}/);
    expect(allText).not.toMatch(/\b\d{3}-\d{2}-\d{4}\b/);
    expect(allText).not.toMatch(/oa_pat_|sk-[A-Za-z0-9]{10,}|ghp_/);
  });

  it("parses CLI flags, runs dry-run without network, and supports --hash-password", async () => {
    const dryOpts = parseArgs(
      [
        "--base-url",
        "https://review-sandbox.open-artifacts.app",
        "--reviewer-email",
        "reviewer@review-sandbox.open-artifacts.app",
      ],
      {},
    );
    expect(dryOpts.apply).toBe(false);

    const lines: string[] = [];
    const code = await run(dryOpts, {}, (l) => lines.push(l));
    expect(code).toBe(0);
    expect(lines.some((l) => l.includes("dry run: nothing changed"))).toBe(
      true,
    );

    const hashOpts = parseArgs(["--hash-password"], {});
    const hashLines: string[] = [];
    const hashCode = await run(
      hashOpts,
      { REVIEWER_PASSWORD: "demo-pass-for-test" },
      (l) => hashLines.push(l),
    );
    expect(hashCode).toBe(0);
    expect(hashLines[0]).toMatch(/^pbkdf2_sha256\$100000\$/);
    expect(hashLines.join("\n")).not.toContain("demo-pass-for-test");
  });

  it("seeds idempotently via importKey and skips duplicate folders, comments, asks, and decisions on re-run", async () => {
    const folders: Array<{ id: string; name: string }> = [];
    const artifactsByKey = new Map<
      string,
      { id: string; version: number; title: string }
    >();
    const threadsByArtifact = new Map<
      string,
      Array<{
        id: string;
        status: string;
        comments: Array<{
          id: string;
          body: string;
          ask?: { question: string; answer?: { optionId: string } } | null;
        }>;
      }>
    >();
    let seq = 0;

    const fakeFetch: typeof fetch = async (input, init) => {
      const url = new URL(String(input));
      const method = init?.method ?? "GET";
      const body =
        typeof init?.body === "string" ? JSON.parse(init.body) : undefined;

      if (method === "POST" && url.pathname === "/auth/reviewer") {
        return new Response(JSON.stringify({ next: "/" }), {
          status: 200,
          headers: {
            "content-type": "application/json",
            "set-cookie": "__Host-oa_session=stub; Path=/; HttpOnly",
          },
        });
      }
      if (method === "POST" && url.pathname === "/api/v1/tokens") {
        return new Response(
          JSON.stringify({ id: "tok-1", token: "oa_pat_temp_seeder" }),
          { status: 201, headers: { "content-type": "application/json" } },
        );
      }
      if (method === "DELETE" && url.pathname === "/api/v1/tokens/tok-1") {
        return new Response(null, { status: 204 });
      }
      if (method === "GET" && url.pathname === "/api/v1/folders") {
        return new Response(JSON.stringify({ items: folders }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (method === "POST" && url.pathname === "/api/v1/folders") {
        const f = { id: `fld-${++seq}`, name: body.name };
        folders.push(f);
        return new Response(JSON.stringify(f), {
          status: 201,
          headers: { "content-type": "application/json" },
        });
      }
      if (method === "POST" && url.pathname === "/api/v1/artifacts") {
        const existing = artifactsByKey.get(body.importKey);
        if (existing) {
          existing.version += 1;
          return new Response(
            JSON.stringify({ id: existing.id, version: existing.version }),
            { status: 201, headers: { "content-type": "application/json" } },
          );
        }
        const art = { id: `art-${++seq}`, version: 1, title: body.title };
        artifactsByKey.set(body.importKey, art);
        return new Response(
          JSON.stringify({ id: art.id, version: art.version }),
          { status: 201, headers: { "content-type": "application/json" } },
        );
      }
      const commentsMatch = /^\/api\/v1\/artifacts\/([^/]+)\/comments$/.exec(
        url.pathname,
      );
      if (commentsMatch && method === "GET") {
        const artId = commentsMatch[1] ?? "";
        const list = threadsByArtifact.get(artId) ?? [];
        return new Response(JSON.stringify({ threads: list }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (commentsMatch && method === "POST") {
        const artId = commentsMatch[1] ?? "";
        const list = threadsByArtifact.get(artId) ?? [];
        const thread = {
          id: `thr-${++seq}`,
          status: "open",
          comments: [{ id: `cmt-${++seq}`, body: body.body }],
        };
        list.push(thread);
        threadsByArtifact.set(artId, list);
        return new Response(JSON.stringify(thread), {
          status: 201,
          headers: { "content-type": "application/json" },
        });
      }
      const replyMatch =
        /^\/api\/v1\/artifacts\/([^/]+)\/comments\/([^/]+)\/replies$/.exec(
          url.pathname,
        );
      if (replyMatch && method === "POST") {
        const list = threadsByArtifact.get(replyMatch[1] ?? "") ?? [];
        const thr = list.find((t) => t.id === replyMatch[2]);
        thr?.comments.push({ id: `cmt-${++seq}`, body: body.body });
        return new Response(JSON.stringify(thr), {
          status: 201,
          headers: { "content-type": "application/json" },
        });
      }
      const answerMatch =
        /^\/api\/v1\/artifacts\/([^/]+)\/comments\/([^/]+)\/comments\/([^/]+)\/answer$/.exec(
          url.pathname,
        );
      if (answerMatch && method === "POST") {
        const list = threadsByArtifact.get(answerMatch[1] ?? "") ?? [];
        const thr = list.find((t) => t.id === answerMatch[2]);
        const cmt = thr?.comments.find((c) => c.id === answerMatch[3]);
        if (cmt?.ask) cmt.ask.answer = { optionId: body.optionId };
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (method === "POST" && url.pathname === "/mcp") {
        const args = body.params.arguments;
        const list = threadsByArtifact.get(args.id) ?? [];
        const threadId = `thr-${++seq}`;
        const commentId = `cmt-${++seq}`;
        list.push({
          id: threadId,
          status: "open",
          comments: [
            {
              id: commentId,
              body: args.body,
              ask: { question: args.ask.question },
            },
          ],
        });
        threadsByArtifact.set(args.id, list);
        return new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            result: { structuredContent: { threadId, commentId } },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      throw new Error(`unexpected fetch ${method} ${url.pathname}`);
    };

    const first = await seedDirectoryReviewer({
      baseUrl: "https://review-sandbox.open-artifacts.app",
      reviewerEmail: "reviewer@review-sandbox.open-artifacts.app",
      reviewerPassword: "test-password",
      fetchFn: fakeFetch,
    });
    expect(Object.keys(first.folders)).toHaveLength(
      REVIEWER_SEED_FOLDERS.length,
    );
    expect(Object.keys(first.artifacts)).toHaveLength(
      REVIEWER_SEED_ARTIFACTS.length,
    );
    expect(first.commentsCreated).toBe(REVIEWER_SEED_COMMENTS.length);
    expect(first.asksCreated).toBe(REVIEWER_SEED_ASKS.length);
    expect(first.decisionsRecorded).toBe(1);

    // Re-running is idempotent: zero duplicate folders, comments, asks, or decisions.
    const second = await seedDirectoryReviewer({
      baseUrl: "https://review-sandbox.open-artifacts.app",
      reviewerEmail: "reviewer@review-sandbox.open-artifacts.app",
      reviewerPassword: "test-password",
      fetchFn: fakeFetch,
    });
    expect(folders).toHaveLength(REVIEWER_SEED_FOLDERS.length);
    expect(second.commentsCreated).toBe(0);
    expect(second.asksCreated).toBe(0);
    expect(second.decisionsRecorded).toBe(0);
  });
});
