// Control for page-reads-module-lint.test.ts: a reader written the new way,
// through the module's API only. It must have no hit.
import type { Caller } from "../../../../src/auth/authz.js";
import type { Env } from "../../../../src/env.js";
import {
  listensFor,
  readableTitles,
} from "../../../../src/page-reads/index.js";

export const myListens = (env: Env, c: Caller) => listensFor(env, c);
export const refTitles = (env: Env, c: Caller, ids: string[]) =>
  readableTitles(env, c, ids);
