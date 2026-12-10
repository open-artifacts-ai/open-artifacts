import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { connectDaemon } from "@oa/bus-ipc";
import { codexServer } from "./codex.ts";
import { busHome } from "./session.ts";
import { daemonSocketPath, socketDirProblem } from "./socket-path.ts";

const server = codexServer({
  connect: (hello) => {
    const home = busHome();
    // A short socket folder another user could reach is never dialed.
    const problem = socketDirProblem(home);
    return problem
      ? Promise.reject(new Error(problem))
      : connectDaemon({ path: daemonSocketPath(home), hello });
  },
});

await server.connect(new StdioServerTransport());
