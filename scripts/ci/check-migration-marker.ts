// Both the frozen-migrations PR check and release guard read committed
// blobs. Emit only paths requiring guarded deployment, on success.
import { execFileSync } from "node:child_process";
import {
  migrationMarker,
  migrationReviewError,
  NON_ADDITIVE_MARK,
} from "./additive-sql.ts";

const [root, base, target = "HEAD"] = process.argv.slice(2);
const git = (...args: string[]) =>
  execFileSync("git", args, { cwd: root, encoding: "utf8" });
const added = git(
  "diff",
  "--name-only",
  "-z",
  "--no-renames",
  "--diff-filter=A",
  base,
  target,
  "--",
  "apps/server/migrations/*.sql",
);
const guarded: string[] = [];
for (const path of added.split("\0").filter(Boolean)) {
  const sql = git("show", `${target}:${path}`);
  const error = migrationReviewError(sql);
  if (error) {
    console.error(`${path}: ${error}`);
    process.exit(1);
  }
  if (migrationMarker(sql) === NON_ADDITIVE_MARK) guarded.push(path);
}
if (guarded.length) console.log(guarded.join(" "));
