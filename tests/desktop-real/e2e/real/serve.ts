/// <reference types="node" />
// Keeps the walk's real server up until interrupted, for writing cells:
//   OA_E2E_PORT=8847 node --experimental-strip-types e2e/real/serve.ts
//   OA_DESKTOP_REAL_REUSE_SERVER=1 pnpm test:e2e:real   (in another shell)
process.env.OA_E2E_PORT ??= process.env.OA_DESKTOP_REAL_PORT ?? "8847";
const { startRealServer } = await import("./server.ts");
const stop = await startRealServer();
console.log("desktop real walk: server is up; Ctrl-C stops it");
await new Promise<void>((resolve) => {
  process.once("SIGINT", resolve);
  process.once("SIGTERM", resolve);
});
await stop();

export {};
