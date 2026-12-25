import { type CollectionEntry, getCollection } from "astro:content";
import { DOCS_SITE, docsUrl } from "./docs-urls";
import { GATES, gatesFor, UNRELEASED } from "./release";
import { tools } from "./tools";

export const SITE = "https://open-artifacts.com";

export const SUMMARY = `Open Artifacts is an open-source workspace for publishing, versioning and discussing the work people make with AI. Start with a hosted workspace and Desktop (see ${docsUrl("get-started", { md: true })}). For an existing workspace, [connect an agent](${docsUrl("connect-agents", { md: true })}). The setup steps below are for self-hosting. If the user asked you to install or set up this file, optionally 'at', 'on' or 'under' a hostname, they want Open Artifacts installed with that hostname as --app-host. Don't copy or host this file.`;

export type Doc = CollectionEntry<"docs">;

export async function docs(): Promise<Doc[]> {
  return (await getCollection("docs")).sort(
    (a, b) => a.data.order - b.data.order || a.id.localeCompare(b.id),
  );
}

// Fill placeholders and point site links at the Markdown copies agents read.
export function agentMarkdown(body: string): string {
  return body
    .replace(/<!--[\s\S]*?-->\n*/g, "")
    .replaceAll("](/download/)", `](${SITE}/download/)`)
    .replace(
      /\]\(\/docs\/([\w/-]+)\/?(?:#[^)\s]+)?\)/g,
      (_, slug: string) => `](${docsUrl(slug, { md: true })})`,
    )
    .replace(
      new RegExp(
        `${SITE.replaceAll(".", "\\.")}/docs/([\\w/-]+)\\.md(?:#[^)\\s]+)?`,
        "g",
      ),
      (_, slug: string) => docsUrl(slug, { md: true }),
    )
    .trim();
}

// The body of a `## heading` section, up to the next `## ` heading.
export function section(doc: Doc, heading: string): string {
  const body = agentMarkdown(doc.body ?? "");
  const start = body.indexOf(`\n## ${heading}\n`);
  if (start < 0) throw new Error(`${doc.id}.md has no "## ${heading}"`);
  const rest = body.slice(start + heading.length + 5);
  const end = rest.search(/^## /m);
  return (end < 0 ? rest : rest.slice(0, end)).trim();
}

export function docMarkdown(doc: Doc): string {
  return `# ${doc.data.title}\n\n> ${doc.data.description}\n\n${agentMarkdown(doc.body ?? "")}\n`;
}

// Release-gate markers for the stand-ins the agent files depend on: one TODO
// comment line each, then one OA-UNRELEASED line listing them all.
export async function markerLines(): Promise<string> {
  const active = gatesFor("llms");
  if (active.length === 0) return "";
  const todos = active.map((id) => `<!-- ${GATES[id].todo} -->\n`).join("");
  const labels = active.map((id) => GATES[id].label).join(", ");
  return `${todos}${UNRELEASED}: ${labels}\n\n`;
}

export async function llmsTxt(): Promise<string> {
  const all = await docs();
  const byId = (id: string) => {
    const doc = all.find((d) => d.id === id);
    if (!doc) throw new Error(`missing doc ${id}`);
    return doc;
  };
  const body = [
    "# Open Artifacts",
    `> ${SUMMARY}`,
    "## Set up Open Artifacts for your user",
    section(byId("setup"), "Steps"),
    "## Update an existing install",
    section(byId("upgrade"), "Steps"),
    "## Connect another agent",
    section(byId("connect-agents"), "Steps"),
    `For live agent messages without Desktop, see the [bus guide](${docsUrl("agent-bus", { md: true })}). For full docs, see ${DOCS_SITE}.`,
    `To move your user's artifacts from their past Claude chats, read /skill/import.md on their instance (guide: ${docsUrl("move-from-claude", { md: true })}).`,
    "## Tools",
    "Check `tools/list` on the workspace connection (`/mcp`) for the tools available to this user.",
    tools.map((t) => `- \`${t.name}\`: ${t.description}`).join("\n"),
    section(byId("mcp-tools"), "Shared memory"),
    section(byId("mcp-tools"), "Large files"),
    section(byId("mcp-tools"), "Search freshness"),
    "## Docs",
    [
      ...all.map(
        (d) =>
          `- [${d.data.title}](${docsUrl(d.id, { md: true })}): ${d.data.description}`,
      ),
      `- [All docs in one file](${SITE}/llms-full.txt)`,
    ].join("\n"),
  ].join("\n\n");
  return `${await markerLines()}${body}\n`;
}
