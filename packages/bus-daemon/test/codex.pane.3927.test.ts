import {
  chmodSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { codexPaneStarts } from "../src/codex-pane.ts";

const codexPaneStart = (home: string, thread: string, pid: number) =>
  codexPaneStarts(home, [thread], pid).get(thread);

const dirs: string[] = [];
const home = () => {
  const d = mkdtempSync(join(tmpdir(), "oa-codex-pane-"));
  dirs.push(d);
  return d;
};
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const PID = 3679518;
const PROCESS = "pid:3679518:cae9ca80-413e-4a0e-b2a9-9c49e1a9a928";
const FIRST = "01a24e23-2b57-7121-a173-12fd58027f03";
const SECOND = "01a24e23-6a46-7ad2-a6ac-63e63bfefa76";

function span(
  thread: string,
  req = thread === FIRST ? "6" : "7",
  connection = "2",
) {
  return `app_server.request{otel.kind="server" otel.name="thread/start" rpc.system="jsonrpc" rpc.method="thread/start" rpc.transport="unix_socket" rpc.request_id=${req} app_server.connection_id=${connection} app_server.api_version="v2" app_server.client_name="codex-tui" app_server.client_version="0.173.0"}:app_server.thread_start.create_thread{otel.name="app_server.thread_start.create_thread" thread_start.dynamic_tool_count=0}:thread_spawn{otel.name="thread_spawn"}:session_init:environments.resolve{environment_id=local remote=false configuration_pending=false}:shell_snapshot{thread_id=${thread}}: Shell snapshot successfully created: /tmp/snapshot`;
}

function fixture() {
  const d = home();
  const file = join(d, "logs_2.sqlite");
  const db = new DatabaseSync(file);
  db.exec(`pragma journal_mode = wal;
    create table logs (id integer primary key, ts integer, ts_nanos integer default 0,
      thread_id text, process_uuid text, target text, feedback_log_body text);
    create index idx_logs_process_uuid_threadless_ts on logs(process_uuid,ts desc,ts_nanos desc,id desc) where thread_id is null;
    create index idx_logs_thread_id on logs(thread_id)`);
  const write = db.prepare(
    "insert into logs(ts,thread_id,process_uuid,target,feedback_log_body) values(?,?,?,?,?)",
  );
  const seconds = (thread: string) =>
    Math.floor(
      Number.parseInt(thread.slice(0, 13).replace("-", ""), 16) / 1000,
    );
  function receipt(
    body: string,
    ts = seconds(FIRST) + 1,
    processUuid = PROCESS,
    target = "codex_app_server::message_processor",
  ) {
    write.run(ts, null, processUuid, target, body);
  }
  return {
    receipt,
    d,
    file,
    db,
    add(
      thread: string,
      body: string,
      proc = PROCESS,
      target = "codex_core::shell_snapshot",
      withReceipt = true,
    ) {
      const match = /rpc.request_id=(\S+) app_server.connection_id=(\d+)/.exec(
        body,
      );
      if (withReceipt && match && target === "codex_core::shell_snapshot") {
        const id = match[1]?.startsWith("startup-")
          ? `String("${match[1]}")`
          : `Integer(${match[1]})`;
        receipt(
          `app-server request: thread/start connection_id=ConnectionId(${match[2]}) request_id=${id}`,
          seconds(thread),
          proc,
        );
      }
      write.run(seconds(thread), thread, proc, target, body);
    },
  };
}

describe("the Codex TUI connection recorded at thread creation", () => {
  it("finds /new in the same TUI through WAL, even if its log is flushed first", () => {
    const { d, db, add } = fixture();
    try {
      add(SECOND, span(SECOND));
      add(
        FIRST,
        span(
          FIRST,
          "startup-thread-start-a414f4a6-20ae-400a-bdb4-a59160319530",
        ),
      );
      const starts = codexPaneStarts(d, [SECOND, "invalid", FIRST, FIRST], PID);
      expect(starts.size).toBe(2);
      const prior = starts.get(FIRST);
      const next = starts.get(SECOND);
      expect(prior?.pane).toBe(`${PROCESS}/unix_socket/2/${FIRST}`);
      expect(next?.pane).toBe(prior?.pane);
      expect(next?.order).toBeGreaterThan(prior?.order ?? Infinity);
      expect(codexPaneStart(d, SECOND, PID + 1)).toBeUndefined();
    } finally {
      db.close();
    }
  });

  it.each(["connection", "process incarnation", "transport"])(
    "distinguishes a different %s",
    (difference) => {
      const { d, db, add } = fixture();
      try {
        add(FIRST, span(FIRST));
        add(
          SECOND,
          difference === "transport"
            ? span(SECOND).replace("unix_socket", "in-process")
            : span(SECOND, "3", difference === "connection" ? "3" : "2"),
          difference === "process incarnation"
            ? PROCESS.replace("cae9", "caa9")
            : PROCESS,
        );
        const first = codexPaneStart(d, FIRST, PID);
        const second = codexPaneStart(d, SECOND, PID);
        expect(first).toBeDefined();
        expect(second).toBeDefined();
        expect(second?.pane).not.toBe(first?.pane);
      } finally {
        db.close();
      }
    },
  );

  it.each([
    ["a fork", span(FIRST).replaceAll("thread/start", "thread/fork")],
    ["a resume", span(FIRST).replaceAll("thread/start", "thread/resume")],
    ["a different client", span(FIRST).replace("codex-tui", "codex-exec")],
    ["another thread's snapshot", span(SECOND)],
    ["a quoted request id", span(FIRST, '"request"')],
    ["an embedded span in the message", `unrelated: ${span(FIRST)}`],
    [
      "a nested thread start",
      span(FIRST).replace(
        ":app_server.thread_start.create_thread",
        ":other:app_server.thread_start.create_thread",
      ),
    ],
  ])("ignores %s", (_description, body) => {
    const { d, db, add } = fixture();
    try {
      add(FIRST, body);
      expect(codexPaneStart(d, FIRST, PID)).toBeUndefined();
    } finally {
      db.close();
    }
  });

  it.each(["resume", "fork", "read", "start"])(
    "an intervening thread/%s in the same TUI prevents inheriting the older chat",
    (method) => {
      const { d, db, add, receipt } = fixture();
      try {
        add(FIRST, span(FIRST));
        receipt(
          `app-server request: thread/${method} connection_id=ConnectionId(2) request_id=Integer(5)`,
        );
        add(SECOND, span(SECOND));
        const starts = codexPaneStarts(d, [FIRST, SECOND], PID);
        expect(starts.size).toBe(2);
        expect(starts.get(FIRST)?.pane).not.toBe(starts.get(SECOND)?.pane);
      } finally {
        db.close();
      }
    },
  );

  it.each(["2", "3"])(
    "checks navigation after /new on connection %s before handing over",
    (connection) => {
      const { d, db, add, receipt } = fixture();
      try {
        add(FIRST, span(FIRST));
        add(SECOND, span(SECOND));
        const afterNew =
          Math.floor(
            Number.parseInt(SECOND.slice(0, 13).replace("-", ""), 16) / 1000,
          ) + 2;
        receipt(
          `app-server request: thread/resume connection_id=ConnectionId(${connection}) request_id=Integer(8)`,
          afterNew,
        );
        const starts = codexPaneStarts(d, [FIRST, SECOND], PID);
        expect(starts.size).toBe(2);
        expect(starts.get(FIRST)?.pane === starts.get(SECOND)?.pane).toBe(
          connection !== "2",
        );
      } finally {
        db.close();
      }
    },
  );

  it("navigation on a sibling connection or in message text is unrelated", () => {
    const { d, db, add, receipt } = fixture();
    try {
      add(FIRST, span(FIRST));
      receipt(
        "app-server request: thread/resume connection_id=ConnectionId(3) request_id=Integer(5)",
      );
      receipt(
        "app-server request: thread/resume connection_id=ConnectionId(2) request_id=Integer(5)",
        undefined,
        PROCESS,
        "unrelated",
      );
      add(SECOND, span(SECOND));
      const starts = codexPaneStarts(d, [FIRST, SECOND], PID);
      expect(starts.size).toBe(2);
      expect(starts.get(FIRST)?.pane).toBe(starts.get(SECOND)?.pane);
    } finally {
      db.close();
    }
  });

  it("requires the start receipt itself when request logs are missing or exceed the scan bound", () => {
    const { d, db, add, receipt } = fixture();
    try {
      add(FIRST, span(FIRST), PROCESS, "codex_core::shell_snapshot", false);
      add(SECOND, span(SECOND));
      expect([...codexPaneStarts(d, [FIRST, SECOND], PID).keys()]).toEqual([
        SECOND,
      ]);
      db.exec("begin");
      for (let i = 0; i < 8192; i++) receipt("unrelated log", 1796607273);
      db.exec("commit");
      expect(codexPaneStarts(d, [FIRST, SECOND], PID).size).toBe(0);
    } finally {
      db.close();
    }
  });

  it("declines an over-budget thread even when the start is in the first rows", () => {
    const { d, db, add } = fixture();
    try {
      add(FIRST, span(FIRST));
      db.prepare(`with recursive n(x) as (
        select 1 union all select x+1 from n where x<8192
      ) insert into logs(thread_id,target) select ?, 'other' from n`).run(
        FIRST,
      );
      expect(codexPaneStart(d, FIRST, PID)).toBeUndefined();
    } finally {
      db.close();
    }
  });

  it("ignores unrelated log targets and declines conflicting provenance", () => {
    const { d, db, add } = fixture();
    try {
      add(FIRST, span(FIRST), PROCESS, "other");
      expect(codexPaneStart(d, FIRST, PID)).toBeUndefined();
      add(FIRST, span(FIRST));
      expect(codexPaneStart(d, FIRST, PID)).toBeDefined();
      add(FIRST, span(FIRST).replaceAll("thread/start", "thread/resume"));
      expect(codexPaneStart(d, FIRST, PID)).toBeUndefined();
    } finally {
      db.close();
    }
  });

  it("tolerates missing, incompatible and unsafe stores", () => {
    const d = home();
    const file = join(d, "logs_2.sqlite");
    expect(codexPaneStart(d, FIRST, PID)).toBeUndefined();
    writeFileSync(file, "bad file");
    expect(codexPaneStart(d, FIRST, PID)).toBeUndefined();
    const f = fixture();
    try {
      f.add(FIRST, span(FIRST));
      const link = home();
      symlinkSync(f.file, join(link, "logs_2.sqlite"));
      expect(codexPaneStart(link, FIRST, PID)).toBeUndefined();
      for (const path of [f.file, `${f.file}-wal`, `${f.file}-shm`, f.d]) {
        chmodSync(path, path === f.d ? 0o777 : 0o666);
        expect(codexPaneStart(f.d, FIRST, PID)).toBeUndefined();
        chmodSync(path, path === f.d ? 0o700 : 0o600);
      }
      expect(codexPaneStart(f.d, FIRST, PID)).toBeDefined();
    } finally {
      f.db.close();
    }
  });
});
