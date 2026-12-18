import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { connectDaemon } from "@oa/bus-ipc";
import { freehandServer } from "./freehand.ts";
import { busHome } from "./session.ts";
import { daemonSocketPath, socketDirProblem } from "./socket-path.ts";

const server = freehandServer({
  connect: (hello) => {
    const home = busHome();
    const problem = socketDirProblem(home);
    return problem
      ? Promise.reject(new Error(problem))
      : connectDaemon({ path: daemonSocketPath(home), hello });
  },
});

await server.connect(new StdioServerTransport());
