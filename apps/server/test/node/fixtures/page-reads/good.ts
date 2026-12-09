// Control for page-reads-module-lint.test.ts: a reader written the new way,
// through the module's API only. It must have no hit.
import type { Env } from "../../../../src/env.js";
import {
  listensFor,
  type RequestCaller,
  readableTitles,
} from "../../../../src/page-reads/index.js";

export const myListens = (env: Env, c: RequestCaller) => listensFor(env, c);
export const refTitles = (env: Env, c: RequestCaller, ids: string[]) =>
  readableTitles(env, c, ids);
