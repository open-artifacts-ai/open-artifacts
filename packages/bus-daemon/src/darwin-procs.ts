import { execFile } from "node:child_process";
import { basename } from "node:path";
import { systemTool } from "@oa/bus-ipc";
import type { Proc } from "./codex-attest.ts";
import { lstartEpoch } from "./presence/opencode.ts";

// As in attest.ts, use the system JXA bridge, passing only decimal PIDs on
// argv. proc_pidinfo reads just those processes, avoiding a full ps scan.
// Darwin sys/proc_info.h, PROC_PIDTBSDINFO (3), struct proc_bsdinfo.
const BSD_INFO = `
ObjC["import"]("Foundation");
ObjC.bindFunction("proc_pidinfo", ["int", ["int", "int", "unsigned long long", "void *", "int"]]);
function run(ids) {
  return ids.map(function(id) {
    var data = $.NSMutableData.dataWithLength(136);
    if ($.proc_pidinfo(Number(id), 3, 0, data.mutableBytes, 136) !== 136) return "";
    return ObjC.unwrap(data.base64EncodedStringWithOptions(0));
  }).join("\\n");
}`;

/** The same pid, parent, executable name and UTC start second as ps. */
export function sameDarwinProcesses(rows: Map<number, Proc>): Promise<boolean> {
  const ids = [...rows.keys()].map(String);
  return new Promise((resolve) => {
    execFile(
      systemTool("osascript"),
      ["-l", "JavaScript", "-e", BSD_INFO, "--", ...ids],
      { encoding: "utf8", timeout: 1000 },
      (err, output) => {
        if (err) return resolve(false);
        const lines = output.trim().split("\n");
        resolve(
          lines.length === rows.size &&
            [...rows].every(([pid, row], i) => {
              const info = Buffer.from(lines[i] ?? "", "base64");
              return (
                info.length === 136 &&
                info.readUInt32LE(12) === pid &&
                info.readUInt32LE(16) === row.ppid &&
                info.toString("utf8", 48, 64).split("\0")[0] ===
                  basename(row.comm) &&
                Number(info.readBigUInt64LE(120)) === lstartEpoch(row.start)
              );
            }),
        );
      },
    );
  });
}
