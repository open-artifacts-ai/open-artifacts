/// <reference types="node" />
// What the walk puts in the workspace before the app opens it (#4270 P02):
// artifacts of every kind the matrix names, published by the test account
// through the public API and MCP endpoint, the way an agent would.
import { randomUUID } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { expect } from "@playwright/test";
import {
  type Agent,
  mcpWithToken,
} from "../../../../apps/dashboard/e2e/real/mcp-client.ts";
import { minimalPdf } from "../../../../apps/dashboard/e2e/real/pdf.ts";
import { VARIANTS } from "./matrix.ts";
import { addLocalTeammate, type BrowserLeg, uniq } from "./session.ts";
import type { Target } from "./target.ts";

// Paths from packages/shared/src/routes.ts (R).
const ARTIFACTS = "/api/v1/artifacts";
const UPLOADS = "/api/v1/uploads";

/** The dashboard real suite's deck: a complete Slides bundle. */
const DECK_DIR = fileURLToPath(
  new URL(
    "../../../../apps/dashboard/e2e/real/fixtures/slides-demo/",
    import.meta.url,
  ),
);
const DECK_ENTRY = "public-fixture.html";
const DECK_SKIP = new Set(["README.md", "FONT-LICENSE", "cover.webp"]);

export interface Seeded {
  readonly id: string;
  readonly title: string;
}

export type SeededDoc = Seeded & { readonly heading: string };

export interface Workspace {
  /** One token of every title, so a search or a filter finds only this run. */
  readonly run: string;
  readonly html: Seeded & { readonly marker: string };
  readonly docs: Readonly<Record<string, SeededDoc>>;
  readonly slides: Seeded;
  readonly design: Seeded & { readonly board: string };
  readonly pdf: Seeded & { readonly text: string };
  /** The HTML page carries an agent's comment and one open ask card per variant. */
  readonly asks: Readonly<
    Record<string, { readonly question: string; readonly pick: string }>
  >;
  readonly comment: { readonly body: string };
  /** A memory saved by the agent, when the install has Memory on. */
  readonly memory: { readonly title: string } | null;
  /** Another member's display name, when the walk could add one. */
  readonly teammate: string | null;
  readonly agent: Agent;
  /** Trashes what was seeded. A local run's database is thrown away anyway. */
  cleanup(): Promise<void>;
}

export async function publish(
  target: Target,
  leg: Pick<BrowserLeg, "pat">,
  input: Record<string, unknown>,
): Promise<{ id: string; version: number }> {
  const localWindows = target.kind === "local" && process.platform === "win32";
  // A lost response must not create a second page. The local fixture enables
  // import keys, and uploaded decks already have a reserved artifact id.
  const body = JSON.stringify(
    localWindows && !input.id ? { importKey: randomUUID(), ...input } : input,
  );
  const send = () =>
    fetch(`${target.origin}${ARTIFACTS}`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${leg.pat}`,
        "content-type": "application/json",
      },
      body,
      signal: AbortSignal.timeout(60_000),
    });
  let res = await send();
  let text = await res.text();
  // Miniflare can fail before the request reaches the worker. Never replay
  // the application's JSON errors or a write against a staging install.
  if (
    localWindows &&
    [500, 502, 503, 504].includes(res.status) &&
    !res.headers.get("content-type")?.includes("json")
  ) {
    console.warn(
      `desktop real walk: retrying Miniflare publish after HTTP ${res.status}`,
    );
    res = await send();
    text = await res.text();
  }
  expect(res.ok, text).toBe(true);
  return JSON.parse(text) as { id: string; version: number };
}

function deckFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((item) => {
    const path = join(dir, item.name);
    if (item.isDirectory()) return deckFiles(path);
    return DECK_SKIP.has(item.name) ? [] : [path];
  });
}

async function publishDeck(
  target: Target,
  leg: BrowserLeg,
  title: string,
): Promise<{ id: string }> {
  const uploaded: Record<string, { uploadId: string }> = {};
  let artifactId = "";
  for (const path of deckFiles(DECK_DIR)) {
    const name = relative(DECK_DIR, path).replaceAll("\\", "/");
    const bytes = readFileSync(path);
    const reserved = await fetch(`${target.origin}${UPLOADS}`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${leg.pat}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        path: name,
        size: bytes.length,
        ...(artifactId && { artifactId }),
      }),
      signal: AbortSignal.timeout(60_000),
    });
    expect(reserved.ok, reserved.ok ? "" : await reserved.text()).toBe(true);
    const upload = (await reserved.json()) as {
      artifactId: string;
      uploadId: string;
      url: string;
    };
    artifactId = upload.artifactId;
    const sent = await fetch(upload.url, {
      method: "PUT",
      body: bytes,
      signal: AbortSignal.timeout(60_000),
    });
    expect(sent.status).toBe(204);
    uploaded[name] = { uploadId: upload.uploadId };
  }
  return publish(target, leg, {
    id: artifactId,
    title,
    format: "slides",
    entry: DECK_ENTRY,
    files: uploaded,
    presenterNotes: { cover: "Open with the audience question." },
  });
}

export async function seedWorkspace(
  target: Target,
  leg: BrowserLeg,
): Promise<Workspace> {
  const run = `walk${uniq()}`;
  const made: string[] = [];
  const marker = `script ran ${run}`;
  const htmlTitle = `Launch page ${run}`;
  const html = await publish(target, leg, {
    title: htmlTitle,
    format: "html",
    comments: true,
    content: `<!doctype html><meta charset="utf-8"><title>Launch page</title><h1 id="headline">Launch page</h1><p id="out">waiting</p><script>document.getElementById("out").textContent = ${JSON.stringify(marker)};</script>`,
  });
  made.push(html.id);

  // With the frames loading, four variants can now reach a single Doc
  // faster than its room replenishes its per-actor sync budget.
  const docs: Record<string, SeededDoc> = {};
  for (const { key } of VARIANTS) {
    const heading = `Launch plan ${run} ${key}`;
    const title = `Plan doc ${run} ${key}`;
    const { id } = await publish(target, leg, {
      title,
      format: "doc",
      content: `# ${heading}\n\nShip the desktop app to the first teams.\n\nSecond paragraph for edits.\n`,
    });
    made.push(id);
    docs[key] = { id, title, heading };
  }

  const pdfText = "Hello PDF";
  const pdfTitle = `Paper ${run}`;
  const pdf = await publish(target, leg, {
    title: pdfTitle,
    format: "pdf",
    files: { "paper.pdf": { base64: minimalPdf(pdfText) } },
    entry: "paper.pdf",
  });
  made.push(pdf.id);

  const slidesTitle = `Deck ${run}`;
  const slides = await publishDeck(target, leg, slidesTitle);
  made.push(slides.id);

  // Open the MCP transport at first use. Leaving it idle through the deck
  // uploads can lose the connection to Miniflare before the first tool call.
  const agent = await mcpWithToken(
    leg.pat,
    "desktop-walk",
    `${target.origin}/mcp`,
  );
  const tool = async (name: string, args: Record<string, unknown>) => {
    const res = await agent.call(name, args);
    expect(res.ok, `${name}: ${res.text}`).toBe(true);
    return res.data ?? {};
  };
  const board = "Checkout";
  const designTitle = `Canvas ${run}`;
  const design = (await tool("design_create", {
    requestId: randomUUID(),
    title: designTitle,
    html: `<section data-artboard data-name="${board}" data-width="480" data-height="320">\n<h1>${board}</h1>\n</section>`,
  })) as { id?: string };
  expect(typeof design.id).toBe("string");
  made.push(design.id as string);

  const commentBody = `Looks right to me ${run}`;
  await tool("add_comment", { id: html.id, body: commentBody });
  // One ask per variant: an answered card cannot be answered again.
  const asks: Record<string, { question: string; pick: string }> = {};
  for (const v of VARIANTS) {
    const question = `Ship this page ${run} ${v.key}?`;
    const pick = `Ship it ${v.key}`;
    await tool("add_comment", {
      id: html.id,
      body: question,
      ask: {
        question,
        options: [
          { id: "ship", label: pick },
          { id: "hold", label: `Hold ${v.key}` },
        ],
        to: [{ key: leg.userId }],
      },
    });
    asks[v.key] = { question, pick };
  }

  // Memory has its own MCP endpoint; an install with Memory off has none.
  let memory: { title: string } | null = null;
  const memoryAgent = await mcpWithToken(
    leg.pat,
    "desktop-walk-memory",
    `${target.origin}/memory/mcp`,
  ).catch(() => null);
  if (memoryAgent) {
    const title = `Release habits ${run}`;
    const saved = await memoryAgent.call("save_memory", {
      title,
      summary: `How ${run} ships releases`,
      body: "Ship on Tuesdays. Never on a Friday.",
    });
    expect(saved.ok, `save_memory: ${saved.text}`).toBe(true);
    memory = { title };
    await memoryAgent.close().catch(() => undefined);
  }

  const teammate =
    target.kind === "local" ? await addLocalTeammate(target, run) : null;

  return {
    run,
    html: { id: html.id, title: htmlTitle, marker },
    docs,
    slides: { id: slides.id, title: slidesTitle },
    design: { id: design.id as string, title: designTitle, board },
    pdf: { id: pdf.id, title: pdfTitle, text: pdfText },
    asks,
    comment: { body: commentBody },
    memory,
    teammate,
    agent,
    cleanup: async () => {
      for (const id of made)
        await agent.call("delete_artifact", { id }).catch(() => undefined);
      await agent.close().catch(() => undefined);
    },
  };
}
