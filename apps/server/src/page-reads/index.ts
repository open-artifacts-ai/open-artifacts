// The one module that reads page-linked data for a caller (docs/design/page-reads.md).
// Files outside src/page-reads/ never import the page-linked tables, never name
// them in a string, and never touch the runtime, doc room or file stores:
// test/node/page-reads-module-lint.test.ts holds them to it. Import only
// from this file; the others are private to the module.

export type { RequestCaller } from "./caller.js";
export {
  markChatMessagesRead,
  recordChatNoticeOutcome,
  unreadChatMessage,
} from "./chat.js";
export { listensFor } from "./listens.js";
export {
  authorizePage,
  callerOfProof,
  type PageProof,
  pageOf,
} from "./proof.js";
export { storeCall } from "./store-call.js";
export { readCommentThreads, setThreadStatus } from "./threads.js";
export { readableTitles } from "./titles.js";
