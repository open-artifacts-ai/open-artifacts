#!/usr/bin/env node
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { DOCS_DIR, type DocPlan, planDocs } from "./docs.ts";
import { type PublishReport, publishPlan } from "./publish.ts";

/**
 * Sync the docs onto an Open Artifacts Docs Hub (#3313).
 *
 *   node --experimental-strip-types scripts/site-sync/cli.ts            # dry run
 *   node --experimental-strip-types scripts/site-sync/cli.ts --json     # machine-readable plan
 *   node --experimental-strip-types scripts/site-sync/cli.ts --out /tmp/docs-plan
 *   OA_API_URL=... OA_TOKEN=... node ... --publish --hub <hub-artifact-id>
 *
 * A dry run is the default and never touches the network, so the resolved
 * pages can be read before anything is published.
 */

type Args = {
  dir?: string;
  out?: string;
  json: boolean;
  publish: boolean;
  hub?: string;
  apiUrl?: string;
  token?: string;
  artifactIds?: string;
};

const USAGE = `usage: cli.ts [--json] [--out <dir>] [--publish --hub <id>]
  --dir <dir>           docs source (default ${DOCS_DIR})
  --out <dir>           write resolved pages, plan.json and pages.json there
  --json                print the plan as JSON (dry run only)
  --publish             publish to the instance (needs OA_API_URL and OA_TOKEN)
  --hub <id>            Docs Hub artifact id (required with --publish)
  --artifact-ids <file> JSON map slug -> page artifact id, to version pages in place
  --api <url>           instance origin (default OA_API_URL)
  --token <token>       access token (default OA_TOKEN)`;

function parseArgs(argv: string[]): Args {
  const args: Args = { json: false, publish: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const value = () => {
      const v = argv[++i];
      if (v === undefined) throw new Error(`${a} needs a value`);
      return v;
    };
    switch (a) {
      case "--dir":
        args.dir = value();
        break;
      case "--out":
        args.out = value();
        break;
      case "--json":
        args.json = true;
        break;
      case "--publish":
        args.publish = true;
        break;
      case "--hub":
        args.hub = value();
        break;
      case "--api":
        args.apiUrl = value();
        break;
      case "--token":
        args.token = value();
        break;
      case "--artifact-ids":
        args.artifactIds = value();
        break;
      case "--help":
      case "-h":
        console.log(USAGE);
        process.exit(0);
        break;
      default:
        throw new Error(`unknown argument ${a}\n${USAGE}`);
    }
  }
  return args;
}

/** The plan as the reader sees it: no absolute paths, stable order. */
function summary(plan: DocPlan): string {
  const rows = plan.docs.map(
    (d) =>
      `  ${String(d.order).padStart(2)}  ${d.slug.padEnd(22)} ${d.title}  [${d.section}]`,
  );
  const groups = plan.config.nav
    .map((g) => `  ${g.section}: ${g.items.map((i) => i.slug).join(", ")}`)
    .join("\n");
  return [
    `${plan.docs.length} docs pages`,
    ...rows,
    "sidebar:",
    groups,
    `hub pages: ${plan.pages.length}, config: ${plan.config.title}`,
  ].join("\n");
}

async function readArtifactIds(
  file: string | undefined,
): Promise<Record<string, string> | undefined> {
  if (!file) return undefined;
  const raw = JSON.parse(await readFile(file, "utf8")) as unknown;
  if (!raw || typeof raw !== "object" || Array.isArray(raw))
    throw new Error(`${file}: expected a JSON object of slug -> artifact id`);
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof v !== "string" || !v)
      throw new Error(`${file}: ${k} must be an artifact id string`);
    out[k] = v;
  }
  return out;
}

async function writeOut(dir: string, plan: DocPlan): Promise<void> {
  await mkdir(join(dir, "pages"), { recursive: true });
  for (const doc of plan.docs)
    await writeFile(join(dir, "pages", `${doc.slug}.md`), doc.markdown);
  await writeFile(
    join(dir, "plan.json"),
    `${JSON.stringify(
      {
        config: plan.config,
        pages: plan.pages.map((p, i) => ({
          ...p,
          slug: plan.docs[i]?.slug ?? "",
        })),
      },
      null,
      2,
    )}\n`,
  );
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const artifactIds = await readArtifactIds(args.artifactIds);
  const plan = await planDocs({ dir: args.dir, artifactIds });
  if (args.out) {
    await writeOut(args.out, plan);
    console.log(`wrote ${plan.docs.length} pages to ${resolve(args.out)}`);
  }
  if (args.json) {
    console.log(
      JSON.stringify(
        {
          docs: plan.docs.map((d) => ({
            slug: d.slug,
            title: d.title,
            summary: d.summary,
            section: d.section,
            order: d.order,
          })),
          pages: plan.pages,
          config: plan.config,
        },
        null,
        2,
      ),
    );
    return;
  }
  if (!args.publish) {
    console.log(summary(plan));
    console.log("dry run: nothing published (pass --publish --hub <id>)");
    return;
  }

  const apiUrl = args.apiUrl ?? process.env.OA_API_URL;
  const token = args.token ?? process.env.OA_TOKEN;
  if (!apiUrl || !token)
    throw new Error(
      "--publish needs OA_API_URL and OA_TOKEN (or --api/--token)",
    );
  if (!args.hub)
    throw new Error("--publish needs --hub <docs-hub-artifact-id>");

  const report: PublishReport = await publishPlan({ apiUrl, token }, plan, {
    hubId: args.hub,
    existingIds: artifactIds,
  });
  console.log(summary(plan));
  for (const d of report.docs)
    console.log(
      `${d.updated ? "updated" : "published"} ${d.slug}: ${d.artifactId} v${d.version}`,
    );
  console.log(`hub pages written: ${report.hubPages.length}; ${report.config}`);
}

main().catch((e: unknown) => {
  console.error(e instanceof Error ? e.message : String(e));
  process.exit(1);
});
