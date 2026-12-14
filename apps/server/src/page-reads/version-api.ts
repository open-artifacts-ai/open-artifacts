// Keep the reviewed public surface lightweight. Legacy services still import
// the canonical index during startup; loading a whole writer family from that
// index eagerly would cycle back through spaces/auth before their constants
// initialize. Domain operations load their private implementation on invocation.
// No SQL, store handle, callback or allocator is added to these signatures.
export const publishOrdinary: typeof import("./version-writes.js").publishOrdinary =
  async (...args) =>
    await (await import("./version-writes.js")).publishOrdinary(...args);
export const restorePageVersion: typeof import("./version-writes.js").restoreVersion =
  async (...args) =>
    await (await import("./version-writes.js")).restoreVersion(...args);
export const copyPage: typeof import("./page-copy.js").copyPage = async (
  ...args
) => await (await import("./page-copy.js")).copyPage(...args);
export const saveDocSnapshot: typeof import("./doc-snapshot.js").saveDocSnapshot =
  async (...args) =>
    await (await import("./doc-snapshot.js")).saveDocSnapshot(...args);
export const nativeCreateState: typeof import("./native-state.js").nativeCreateState =
  async (...args) =>
    await (await import("./native-state.js")).nativeCreateState(...args);
export const nativeCommandState: typeof import("./native-state.js").nativeCommandState =
  async (...args) =>
    await (await import("./native-state.js")).nativeCommandState(...args);
export const readNativeHtmlBody: typeof import("./native-state.js").readNativeHtmlBody =
  async (...args) =>
    await (await import("./native-state.js")).readNativeHtmlBody(...args);
export const nativeSnapshot: typeof import("./native-state.js").nativeSnapshot =
  async (...args) =>
    await (await import("./native-state.js")).nativeSnapshot(...args);
export const commitNativeVersion: typeof import("./native-state.js").commitNativeVersion =
  async (...args) =>
    await (await import("./native-state.js")).commitNativeVersion(...args);
export const pageVersions: typeof import("./version-projection.js").pageVersions =
  async (...args) =>
    await (await import("./version-projection.js")).pageVersions(...args);
// The alarm runs inside its artifact DO's I/O context. Resolve this leaf at
// startup, so returning from indexing never crosses a runtime module loader.
export { indexPageVersion } from "./version-index.js";
