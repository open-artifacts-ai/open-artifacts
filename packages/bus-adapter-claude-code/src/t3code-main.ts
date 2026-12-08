import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { connectDaemon } from "@oa/bus-ipc";
import { busHome } from "./session.ts";
import { daemonSocketPath, socketDirProblem } from "./socket-path.ts";
import { t3codeServer } from "./t3code.ts";

const server = t3codeServer({
  connect: (hello) => {
    const home = busHome();
    const problem = socketDirProblem(home);
    return problem
      ? Promise.reject(new Error(problem))
      : connectDaemon({ path: daemonSocketPath(home), hello });
  },
});

await server.connect(new StdioServerTransport());
