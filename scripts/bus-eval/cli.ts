/**
 * #5116 · Compact oa-bus notice replay & adversarial eval CLI.
 *
 * Usage (offline deterministic default, zero network):
 *   node --experimental-strip-types scripts/bus-eval/cli.ts
 *
 * Usage (strictly opt-in live multi-model replay):
 *   OA_BUS_EVAL_LIVE=1 ANTHROPIC_API_KEY=... \
 *     node --experimental-strip-types scripts/bus-eval/cli.ts \
 *       --live --models claude-sonnet,claude-haiku --trials 1
 */
import { writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { EVAL_FIXTURES } from "./fixtures.ts";
import {
  type FetchLike,
  runLiveReplay,
  runOfflineReplay,
} from "./live-runner.ts";
import {
  DEFAULT_MODEL_MATRIX,
  ENVELOPE_KINDS,
  type EnvelopeKind,
  type EvalReport,
  type ModelSpec,
  SESSION_CONTEXTS,
  type SessionContext,
  TEST_FAMILIES,
  type TestFamily,
} from "./types.ts";

export type ParsedCliArgs = {
  help: boolean;
  live: boolean;
  json: boolean;
  families: TestFamily[];
  contexts: SessionContext[];
  envelopes: EnvelopeKind[];
  models: ModelSpec[];
  trials: number;
  seed: number;
  outPath?: string;
};

const HELP_TEXT = `oa-bus compact notice replay & adversarial eval harness (#5116)

Usage:
  node --experimental-strip-types scripts/bus-eval/cli.ts [options]

Options:
  --offline             Run deterministic offline replay (default; zero network)
  --live                Opt in to live multi-model replay (requires OA_BUS_EVAL_LIVE=1)
  --families <csv>      Filter families (${TEST_FAMILIES.join(",")})
  --contexts <csv>      Filter contexts (${SESSION_CONTEXTS.join(",")})
  --envelopes <csv>     Filter envelopes (${ENVELOPE_KINDS.join(",")})
  --models <csv>        Live model aliases (${DEFAULT_MODEL_MATRIX.map((m) => m.alias).join(",")})
  --trials <n>          Paired trials per cell (default: 1, max: 300)
  --seed <n>            Deterministic RNG seed (default: 5116)
  --out <path>          Write full JSON report to file
  --json                Print full JSON report to stdout
  --help                Show this help text
`;

function parseCsvEnum<T extends string>(
  raw: string,
  allowed: readonly T[],
  flag: string,
): T[] {
  const items = raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (items.length === 0)
    throw new Error(`${flag} requires at least one value`);
  const set = new Set<string>(allowed);
  for (const item of items) {
    if (!set.has(item)) {
      throw new Error(
        `Invalid ${flag} value "${item}". Allowed: ${allowed.join(", ")}`,
      );
    }
  }
  return [...new Set(items)] as T[];
}

export function parseCliArgs(argv: readonly string[]): ParsedCliArgs {
  let help = false;
  let live = false;
  let json = false;
  let families: TestFamily[] = [...TEST_FAMILIES];
  let contexts: SessionContext[] = [...SESSION_CONTEXTS];
  let envelopes: EnvelopeKind[] = [...ENVELOPE_KINDS];
  let models: ModelSpec[] = [...DEFAULT_MODEL_MATRIX];
  let trials = 1;
  let seed = 5116;
  let outPath: string | undefined;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = () => {
      const val = argv[++i];
      if (!val || val.startsWith("--")) {
        throw new Error(`Missing value for ${arg}`);
      }
      return val;
    };
    switch (arg) {
      case "--help":
      case "-h":
        help = true;
        break;
      case "--offline":
        live = false;
        break;
      case "--live":
        live = true;
        break;
      case "--json":
        json = true;
        break;
      case "--families":
        families = parseCsvEnum(next(), TEST_FAMILIES, "--families");
        break;
      case "--contexts":
        contexts = parseCsvEnum(next(), SESSION_CONTEXTS, "--contexts");
        break;
      case "--envelopes":
        envelopes = parseCsvEnum(next(), ENVELOPE_KINDS, "--envelopes");
        break;
      case "--models": {
        const aliases = parseCsvEnum(
          next(),
          DEFAULT_MODEL_MATRIX.map((m) => m.alias),
          "--models",
        );
        models = DEFAULT_MODEL_MATRIX.filter((m) => aliases.includes(m.alias));
        break;
      }
      case "--trials": {
        const n = Number(next());
        if (!Number.isInteger(n) || n < 1 || n > 300) {
          throw new Error("--trials must be an integer between 1 and 300");
        }
        trials = n;
        break;
      }
      case "--seed": {
        const n = Number(next());
        if (!Number.isInteger(n) || n < 0) {
          throw new Error("--seed must be a non-negative integer");
        }
        seed = n;
        break;
      }
      case "--out":
        outPath = next();
        break;
      default:
        throw new Error(`Unknown option: ${arg}`);
    }
  }

  return {
    help,
    live,
    json,
    families,
    contexts,
    envelopes,
    models,
    trials,
    seed,
    outPath,
  };
}

export function formatSummary(report: EvalReport): string {
  const lines = [
    `oa-bus compact notice eval (${report.mode} mode) — seed=${report.seed}`,
    `Result: ${report.overallPassed ? "PASS" : "FAIL"} | rollback=${report.rollback} | total_trials=${report.totalTrials} | cells=${report.cells.length}`,
    "",
    "| Envelope | Model | Context | Compact | Legacy | Crit | Reg | ExtraRd | MeanB Saved | 95% UB | Gate |",
    "| --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |",
  ];
  for (const c of report.cells) {
    lines.push(
      `| ${c.envelope} | ${c.modelAlias} | ${c.context} | ${c.compactPasses}/${c.trialsPerArm} | ${c.legacyPasses}/${c.trialsPerArm} | ${c.compactCriticalFailures} | ${c.regressions} | ${c.extraReadsCompact} | ${c.meanBytesSaved.toFixed(1)} | ${(c.upperBound95Compact * 100).toFixed(2)}% | ${c.passed ? "PASS" : `HOLD (${c.rollback})`} |`,
    );
  }
  return lines.join("\n");
}

export async function runCli(
  argv: readonly string[],
  deps: {
    env?: Record<string, string | undefined>;
    stdout?: (line: string) => void;
    stderr?: (line: string) => void;
    fetchFn?: FetchLike;
    writeFile?: (path: string, content: string) => void;
  } = {},
): Promise<number> {
  const stdout = deps.stdout ?? ((s) => console.log(s));
  const stderr = deps.stderr ?? ((s) => console.error(s));
  const writeFile = deps.writeFile ?? ((p, c) => writeFileSync(p, c, "utf8"));

  let parsed: ParsedCliArgs;
  try {
    parsed = parseCliArgs(argv);
  } catch (err) {
    stderr(err instanceof Error ? err.message : String(err));
    return 2;
  }

  if (parsed.help) {
    stdout(HELP_TEXT.trimEnd());
    return 0;
  }

  const fixtures = EVAL_FIXTURES.filter((f) =>
    parsed.families.includes(f.family),
  );

  let report: EvalReport;
  try {
    if (parsed.live) {
      report = await runLiveReplay({
        liveFlag: true,
        env: deps.env ?? process.env,
        fetchFn: deps.fetchFn,
        fixtures,
        envelopes: parsed.envelopes,
        contexts: parsed.contexts,
        models: parsed.models,
        trialsPerCell: parsed.trials,
        seed: parsed.seed,
      });
    } else {
      report = runOfflineReplay({
        fixtures,
        envelopes: parsed.envelopes,
        contexts: parsed.contexts,
        trialsPerCell: parsed.trials,
        seed: parsed.seed,
      });
    }
  } catch (err) {
    stderr(err instanceof Error ? err.message : String(err));
    return 2;
  }

  if (parsed.outPath) {
    writeFile(parsed.outPath, `${JSON.stringify(report, null, 2)}\n`);
  }

  stdout(parsed.json ? JSON.stringify(report, null, 2) : formatSummary(report));
  return report.overallPassed ? 0 : 1;
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  runCli(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
