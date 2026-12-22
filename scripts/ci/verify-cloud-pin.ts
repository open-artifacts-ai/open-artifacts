// A dispatch is one write, with an uncertain outcome even on HTTP 204. Read
// PUBLIC_PIN independently. A staged pin, this release's or a descendant's,
// proves dispatch only. Main proves landing. Neither is evidence of a hosted deployment.
import { appendFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { type Clock, httpError, readWithRetry } from "./provider-read.ts";
import { cmpSemver, SEMVER } from "./release-versions.ts";

const PUBLIC = "open-artifacts-ai/open-artifacts";
const CLOUD = "open-artifacts-ai/open-artifacts-cloud";
const BOT = "open-artifacts-release[bot]";
type Commit = {
  sha: string;
  author?: { login?: string };
  committer?: { login?: string };
  commit?: { verification?: { verified?: boolean } };
};
type Ref = { ref: string; object?: { type?: string; sha?: string } };
type Comparison = { status: string; merge_base_commit?: { sha?: string } };
const SHA = /^[a-f0-9]{40}$/;
type Pin = { tag: string; sha: string };
type Options = Clock & {
  fetch: typeof fetch;
  publicToken: string;
  cloudToken: string;
  timeoutMs?: number;
};

function valid({ tag, sha }: Pin) {
  return tag.startsWith("v") && SEMVER.test(tag.slice(1)) && SHA.test(sha);
}

function parsePin(text: string): Pin {
  const field = (key: string) => {
    const lines = text.split(/\r?\n/).filter((l) => l.startsWith(`${key}=`));
    return lines.length === 1 ? lines[0].slice(key.length + 1) : "";
  };
  const pin = { tag: field("tag"), sha: field("sha") };
  if (!valid(pin)) throw new Error("malformed PUBLIC_PIN");
  return pin;
}

export async function observePin(target: Pin, o: Options) {
  if (!valid(target)) throw new Error("invalid release identity");
  const { now = Date.now, sleep = delay } = o;
  const deadline = now() + (o.timeoutMs ?? 600_000);
  const get = <T>(repo: string, path: string, raw = false, optional = false) =>
    readWithRetry(async (signal) => {
      const res = await o.fetch(
        `https://api.github.com/repos/${repo}/${path}`,
        {
          headers: {
            authorization: `Bearer ${repo === CLOUD ? o.cloudToken : o.publicToken}`,
            accept: raw
              ? "application/vnd.github.raw+json"
              : "application/vnd.github+json",
          },
          redirect: "error",
          cache: "no-store",
          signal,
        },
      );
      if (optional && res.status === 404) return null;
      if (res.status !== 200) throw httpError(res, "pin read");
      const data = await (raw ? res.text() : res.json());
      if (
        data === null ||
        (!raw && (typeof data !== "object" || "errors" in (data as object)))
      )
        throw new Error("invalid pin read");
      return data as T;
    }, o);

  const readPin = async (ref: string) => {
    const raw = await get<string>(
      CLOUD,
      `contents/PUBLIC_PIN?ref=${ref}`,
      true,
    );
    if (!raw) throw new Error("empty cloud pin");
    return parsePin(raw);
  };
  async function checkTag(pin: Pin) {
    const commit = await get<Commit>(PUBLIC, `commits/${pin.tag}`);
    if (commit?.sha !== pin.sha)
      throw new Error("public tag and pin SHA disagree");
  }
  async function checkDescendant(pin: Pin) {
    await checkTag(pin);
    const cmp = await get<Comparison>(
      PUBLIC,
      `compare/${target.sha}...${pin.sha}`,
    );
    if (cmp?.status !== "ahead" || cmp.merge_base_commit?.sha !== target.sha)
      throw new Error("newer cloud pin is not a verified descendant");
  }
  async function readStaged(tag: string, ref: Ref) {
    const sha = ref.object?.sha;
    if (
      ref.ref !== `refs/heads/pin-land/${tag}` ||
      ref.object?.type !== "commit" ||
      !sha ||
      !SHA.test(sha)
    )
      throw new Error("invalid cloud pin ref");
    const head = await get<Commit>(CLOUD, `commits/${sha}`);
    if (
      head?.sha !== sha ||
      head.commit?.verification?.verified !== true ||
      head.author?.login !== BOT ||
      ![BOT, "web-flow"].includes(head.committer?.login ?? "")
    )
      throw new Error("unverified cloud pin branch");
    const staged = await readPin(sha);
    if (staged.tag !== tag) throw new Error("staged cloud pin conflicts");
    return staged;
  }
  // pin-bump takes the newest public release, so one published before it ran
  // is staged in this one's place and this one never gets its own branch.
  async function newerStaged() {
    const refs = await get<Ref[]>(CLOUD, "git/matching-refs/heads/pin-land/v");
    if (!Array.isArray(refs)) throw new Error("invalid cloud pin list");
    const newest = refs
      .map((ref) => ({
        ref,
        tag: String(ref?.ref).slice("refs/heads/pin-land/".length),
      }))
      .filter(
        ({ tag }) =>
          SEMVER.test(tag.slice(1)) &&
          cmpSemver(tag.slice(1), target.tag.slice(1)) > 0,
      )
      .sort((a, b) => cmpSemver(a.tag.slice(1), b.tag.slice(1)))
      .at(-1);
    if (!newest) return;
    const staged = await readStaged(newest.tag, newest.ref);
    await checkDescendant(staged);
    return staged;
  }
  await checkTag(target);
  // A new pin normally takes minutes to prepare. Poll for state changes
  // separately from the short transient-read budget. Never dispatch again.
  for (;;) {
    const main = await readPin("main");
    const order = cmpSemver(main.tag.slice(1), target.tag.slice(1));
    if (order === 0) {
      if (main.sha !== target.sha)
        throw new Error("cloud main pin conflicts with release SHA");
      return { status: "landed", ...main };
    }
    if (order > 0) {
      await checkDescendant(main);
      return { status: "landed", ...main };
    }
    const ref = await get<Ref>(
      CLOUD,
      `git/ref/heads/pin-land/${target.tag}`,
      false,
      true,
    );
    if (ref) {
      const staged = await readStaged(target.tag, ref);
      if (staged.sha !== target.sha)
        throw new Error("staged cloud pin conflicts with release");
      return { status: "staged", ...staged };
    }
    const newer = await newerStaged();
    if (newer) return { status: "staged", ...newer };
    if (now() + 15_000 >= deadline)
      throw new Error(
        `no cloud pin progress for ${target.tag}. Check pin-bump and pin-land.`,
      );
    await sleep(15_000);
  }
}

async function main() {
  const {
    TAG,
    GITHUB_SHA,
    GH_TOKEN,
    CLOUD_TOKEN,
    GITHUB_OUTPUT,
    GITHUB_STEP_SUMMARY,
  } = process.env;
  if (
    !TAG ||
    !GITHUB_SHA ||
    !GH_TOKEN ||
    !CLOUD_TOKEN ||
    !GITHUB_OUTPUT ||
    !GITHUB_STEP_SUMMARY
  )
    throw new Error("missing pin read context");
  const pin = await observePin(
    { tag: TAG, sha: GITHUB_SHA },
    {
      fetch,
      publicToken: GH_TOKEN,
      cloudToken: CLOUD_TOKEN,
    },
  );
  const result = `Cloud pin ${pin.status} at ${pin.tag} (${pin.sha}) for ${TAG}`;
  console.log(result);
  appendFileSync(GITHUB_STEP_SUMMARY, `${result}\n`);
  appendFileSync(GITHUB_OUTPUT, `status=${pin.status}\n`);
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  main().catch((e) => {
    console.error(e.message);
    process.exitCode = 1;
  });
