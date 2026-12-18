// Both alert paths use the same one-shot mutations. If the acknowledgement
// is lost, observe the requested effect before deciding whether it failed.
import { type Exec, ghReadFailure, ghReads, type Wait } from "./gh-read.ts";

export type Blocker = {
  number: number;
  title: string;
  body: string;
  author: { login: string };
};

const fromActions = (login: string) =>
  login === "app/github-actions" || login === "github-actions[bot]";

export function releaseBlockers(repo: string, exec: Exec, wait?: Wait) {
  const { read } = ghReads(exec, wait);
  const list = (): Blocker[] => {
    const issues = JSON.parse(
      read([
        "issue",
        "list",
        "--repo",
        repo,
        "--state",
        "open",
        "--label",
        "blocker",
        "--limit",
        "1000",
        "--json",
        "number,title,body,author",
      ]),
    );
    if (
      !Array.isArray(issues) ||
      issues.length >= 1000 ||
      issues.some(
        (i) =>
          !Number.isSafeInteger(i?.number) ||
          i.number <= 0 ||
          typeof i.title !== "string" ||
          typeof i.body !== "string" ||
          typeof i.author?.login !== "string",
      )
    )
      throw new Error("could not list all open blocker issues");
    return issues.filter((i) => fromActions(i.author.login));
  };
  // Older alerts combined failures across attempts. Hold any human,
  // incomplete or unrecognized conversation for explicit disposition.
  const reports = (n: number): string[] | undefined => {
    const comments = JSON.parse(
      read(["api", `repos/${repo}/issues/${n}/comments?per_page=100`]),
    );
    if (
      !Array.isArray(comments) ||
      comments.length >= 100 ||
      comments.some(
        (c) => !fromActions(c?.user?.login) || typeof c?.body !== "string",
      )
    )
      return;
    return comments.map((c) => c.body);
  };
  const write = (args: string[], observed: () => boolean) => {
    const r = exec("gh", args, 30_000);
    if (r.code === 0) return;
    const seen = observed();
    if (seen && ghReadFailure(r, false)?.retry) return;
    throw new Error(
      `gh issue ${args[1]} failed. Check the issue before retrying.`,
    );
  };
  const view = (n: number, fields: string) =>
    JSON.parse(
      read(["issue", "view", String(n), "--repo", repo, "--json", fields]),
    );
  const open = (title: string, body: string) =>
    write(
      [
        "issue",
        "create",
        "--repo",
        repo,
        "--title",
        title,
        "--label",
        "blocker",
        "--body",
        body,
      ],
      () => list().some((i) => i.title === title && i.body === body),
    );
  const comment = (n: number, body: string) =>
    write(
      ["issue", "comment", String(n), "--repo", repo, "--body", body],
      () => reports(n)?.includes(body) === true,
    );
  const close = (n: number, reason: string) =>
    write(
      ["issue", "close", String(n), "--repo", repo, "--comment", reason],
      () => view(n, "state").state === "CLOSED",
    );
  return { read, list, reports, open, comment, close };
}
