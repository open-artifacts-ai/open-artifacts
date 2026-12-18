import {
  closeSync,
  constants,
  fstatSync,
  ftruncateSync,
  openSync,
  readSync,
  writeSync,
} from "node:fs";
import { join } from "node:path";
import type { FolderSyncStatus } from "@oa/local-sync";
import type { ConnectorFailureStage } from "@oa/shared";
import { checkedFile, privateDirectory } from "./bus-profile.ts";
import type { BusSupervisorState } from "./bus-supervisor.ts";
import type { FeedFailure } from "./desktop-feed.ts";
import type { NativeFailure } from "./native-notification.ts";
import { desktopOs } from "./onboarding-events.ts";

export const LOG_LIMIT = 64 * 1024;

// Drop entire credential fields to cover multiple cookies, quoted values
// and authorization schemes other than Bearer. Memory grants may be bare.
export function safeDiagnostic(text: string) {
  return text
    .replace(/((?:https?|wss?):\/\/)[^/\s]+@/gi, "$1[redacted]@")
    .replace(
      /(?:authorization|(?:set-)?cookie|token|secret|password|api[_-]?key|(?:\b|_|oauth)code|code_verifier|oa_session|[?&#]state)["']?[ \t]*[:=][^\r\n]*/gi,
      "[redacted]",
    )
    .replace(
      /(?:oa_(?:machine|pat|key|token|oauth|session)_|bearer[ \t]+)[^\s"']*/gi,
      "[redacted]",
    )
    .replace(/[1-9A-HJ-NP-Za-km-z]{16}:[\w-]+:[\w-]+/g, "[redacted]");
}

// Both logs use the caller's bus home, including in disposable profiles.
// Only return the directory after a successful private write so opening
// logs cannot accidentally create and show an empty or linked folder.
function appendLog(
  home: string,
  name: "desktop.log" | "desktop-bus.log",
  text: string,
) {
  try {
    privateDirectory(home);
    const dir = join(home, "logs");
    privateDirectory(dir);
    const path = join(dir, name);
    const old = checkedFile(path);
    const fd = openSync(
      path,
      constants.O_RDWR |
        (constants.O_NOFOLLOW ?? 0) |
        (constants.O_NONBLOCK ?? 0) |
        (old ? 0 : constants.O_CREAT | constants.O_EXCL),
      0o600,
    );
    try {
      const file = fstatSync(fd);
      if (
        !file.isFile() ||
        file.nlink !== 1 ||
        (process.platform !== "win32" &&
          (file.uid !== process.getuid?.() || (file.mode & 0o777) !== 0o600)) ||
        (old && (old.ino !== file.ino || old.dev !== file.dev))
      )
        return;
      const bytes = Buffer.from(safeDiagnostic(text)).subarray(-LOG_LIMIT);
      if (file.size + bytes.length <= LOG_LIMIT) {
        writeSync(fd, bytes, 0, bytes.length, file.size);
      } else {
        const keep = Math.min(LOG_LIMIT >> 1, LOG_LIMIT - bytes.length);
        const tail = Buffer.alloc(keep);
        const read = readSync(fd, tail, 0, keep, file.size - keep);
        ftruncateSync(fd);
        // Avoid leaving a partial record or UTF-8 character at the start.
        const start = tail.indexOf("\n") + 1;
        if (start > 0) writeSync(fd, tail.subarray(start, read));
        writeSync(fd, bytes);
      }
    } finally {
      closeSync(fd);
    }
    return dir;
  } catch {
    /* Do not expose local paths or server diagnostics in chrome. */
  }
}

export function logBus(home: string, text: string) {
  appendLog(home, "desktop-bus.log", text);
}

// Only local metadata and fixed event categories belong in desktop.log.
// Never forward an exception, workspace, folder, artifact or IPC payload.
type DesktopEvent =
  | { version: string; platform: NodeJS.Platform; packaged: boolean }
  | "logs requested"
  | `notifications ${FeedFailure | NativeFailure}`
  | `bus ${BusSupervisorState} restarts=${number} hub=${"connected" | "offline"}`
  | `sync ${FolderSyncStatus | "stopped"}`
  | `update ${"unavailable" | "failed"}`
  | `connector error ${ConnectorFailureStage | "disconnect" | "restart"}`;

function desktopMessage(event: DesktopEvent) {
  if (typeof event === "string") return event;
  const version = /^\d+\.\d+\.\d+$/.test(event.version)
    ? event.version
    : "unknown";
  const mode = event.packaged ? "packaged" : "development";
  return `startup version=${version} os=${desktopOs(event.platform)} arch=${process.arch} mode=${mode}`;
}

export function logDesktop(home: string, event: DesktopEvent) {
  return appendLog(
    home,
    "desktop.log",
    `${new Date().toISOString()} ${desktopMessage(event)}\n`,
  );
}
