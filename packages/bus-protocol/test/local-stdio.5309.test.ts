// #5309: wire protocol frames and security policy validation for local stdio MCP relay.
import { describe, expect, it } from "vitest";
import {
  BUS_CAPS,
  classifyMcpToolAccess,
  decodeClientFrame,
  decodeServerFrame,
  encodeFrame,
  LocalStdioPolicyError,
  sanitizeLocalStdioEnv,
  toAdvertisedLocalStdioConnector,
  validateLocalStdioArgs,
  validateLocalStdioCommand,
  validateLocalStdioCwd,
  validateLocalStdioEnv,
} from "../src/index.ts";

describe("local stdio MCP bus protocol frames (#5309)", () => {
  it("exposes the local_stdio_mcp capability token", () => {
    expect(BUS_CAPS.localStdioMcp).toBe("local_stdio_mcp");
  });

  it("round-trips valid list_connectors, list_tools, and call_tool requests within pre-scan depth", () => {
    const reqs = [
      {
        v: 1 as const,
        id: "r1",
        type: "local_stdio_request" as const,
        op: "list_connectors" as const,
      },
      {
        v: 1 as const,
        id: "r2",
        type: "local_stdio_request" as const,
        op: "list_tools" as const,
        connector_id: "conn_1",
        timeout_ms: 5000,
      },
      {
        v: 1 as const,
        id: "r3",
        type: "local_stdio_request" as const,
        op: "call_tool" as const,
        connector_id: "conn_1",
        tool: "query_db",
        arguments_json: JSON.stringify({
          nested: { a: { b: { c: { d: 1 } } } },
        }),
      },
    ];
    for (const req of reqs) {
      const encoded = encodeFrame(req);
      const decoded = decodeServerFrame(encoded);
      expect(decoded.ok, req.id).toBe(true);
      if (decoded.ok) expect(decoded.frame).toEqual(req);
    }
  });

  it("rejects arbitrary command, args, cwd, or env fields on local_stdio_request (fail closed)", () => {
    for (const bad of [
      {
        v: 1,
        id: "r1",
        type: "local_stdio_request",
        op: "call_tool",
        connector_id: "c1",
        tool: "run",
        command: "bash",
      },
      {
        v: 1,
        id: "r2",
        type: "local_stdio_request",
        op: "call_tool",
        connector_id: "c1",
        tool: "run",
        args: ["-c", "id"],
      },
      {
        v: 1,
        id: "r3",
        type: "local_stdio_request",
        op: "list_connectors",
        connector_id: "c1",
      },
      {
        v: 1,
        id: "r4",
        type: "local_stdio_request",
        op: "call_tool",
        connector_id: "c1",
      },
    ]) {
      const decoded = decodeServerFrame(JSON.stringify(bad));
      expect(decoded.ok).toBe(false);
    }
  });

  it("round-trips valid local_stdio_response frames and rejects malformed error/ok mixes", () => {
    const okResp = {
      v: 1 as const,
      id: "resp1",
      type: "local_stdio_response" as const,
      re: "r1",
      ok: true,
      connectors: [
        {
          id: "c1",
          slug: "local-fs",
          name: "Local FS",
          write_policy: "ask_to_write" as const,
          status: "ready" as const,
        },
      ],
    };
    const decoded = decodeClientFrame(encodeFrame(okResp));
    expect(decoded.ok).toBe(true);

    const errResp = {
      v: 1 as const,
      id: "resp2",
      type: "local_stdio_response" as const,
      re: "r2",
      ok: false,
      error_code: "forbidden" as const,
      error: "Writes are disabled",
    };
    expect(decodeClientFrame(encodeFrame(errResp)).ok).toBe(true);

    // Invalid: ok=false without error_code
    expect(
      decodeClientFrame(
        JSON.stringify({
          v: 1,
          id: "x",
          type: "local_stdio_response",
          re: "r",
          ok: false,
        }),
      ).ok,
    ).toBe(false);
    // Invalid: ok=true with error_code
    expect(
      decodeClientFrame(
        JSON.stringify({
          v: 1,
          id: "x",
          type: "local_stdio_response",
          re: "r",
          ok: true,
          error_code: "timeout",
        }),
      ).ok,
    ).toBe(false);
  });
});

describe("local stdio command, args, cwd, and env security policy (#5309)", () => {
  it("allows allowlisted launchers, MCP server binaries, and verified absolute paths", () => {
    expect(validateLocalStdioCommand("npx", "linux").baseName).toBe("npx");
    expect(validateLocalStdioCommand("uvx", "darwin").baseName).toBe("uvx");
    expect(validateLocalStdioCommand("node", "linux").baseName).toBe("node");
    expect(
      validateLocalStdioCommand("mcp-server-sqlite", "linux").baseName,
    ).toBe("mcp-server-sqlite");
    expect(validateLocalStdioCommand("postgres-mcp", "linux").baseName).toBe(
      "postgres-mcp",
    );
    expect(
      validateLocalStdioCommand("/usr/local/bin/my-mcp-helper", "linux"),
    ).toEqual({
      command: "/usr/local/bin/my-mcp-helper",
      baseName: "my-mcp-helper",
      isAbsolute: true,
    });
  });

  it("blocks shell interpreters, privilege escalation, relative paths, and metacharacters", () => {
    for (const cmd of [
      "sh",
      "bash",
      "/bin/bash",
      "/usr/bin/zsh",
      "cmd.exe",
      "C:\\Windows\\System32\\cmd.exe",
      "powershell",
      "pwsh.exe",
      "sudo",
      "env",
      "curl",
      "osascript",
      "./local-bin",
      "../escape",
      "/usr/local/bin/../bin/node",
      "node; rm -rf /",
      "npx\x00evil",
      "random-unallowlisted-tool",
      "//server/share/bin",
    ]) {
      expect(() => validateLocalStdioCommand(cmd, "linux"), cmd).toThrow(
        LocalStdioPolicyError,
      );
    }
    expect(() =>
      validateLocalStdioCommand("C:\\tools\\server.bat", "win32"),
    ).toThrow(LocalStdioPolicyError);
    // R2: Windows script extensions blocked on bare names too, plus trailing dots & expanded wrappers.
    for (const winBad of ["npx.cmd", "mcp-server-foo.bat", "cmd.exe."]) {
      expect(() => validateLocalStdioCommand(winBad, "win32"), winBad).toThrow(
        LocalStdioPolicyError,
      );
    }
    for (const extraBlocked of [
      "/usr/bin/perl",
      "/usr/bin/perl5.38",
      "/usr/bin/ruby",
      "/usr/bin/php",
      "/usr/bin/lua",
      "/usr/bin/awk",
      "/usr/bin/find",
      "/usr/bin/git",
      "/usr/bin/make",
      "/usr/bin/npm",
      "/usr/bin/pnpm",
      "/usr/bin/yarn",
      "/usr/bin/tsx",
      "/usr/bin/uv",
      "/usr/bin/pip3",
      "/usr/bin/nice",
      "/usr/bin/timeout",
      "/usr/bin/strace",
      "/usr/bin/gdb",
      "/usr/bin/rsync",
      "/usr/bin/tar",
      "/usr/bin/open",
      "/usr/bin/xdg-open",
      "/usr/bin/launchctl",
      "/usr/bin/systemd-run",
      "/usr/bin/screen",
      "/usr/bin/tmux",
      "C:\\Windows\\System32\\msiexec.exe",
      "C:\\Windows\\System32\\forfiles.exe",
      "C:\\Windows\\System32\\schtasks.exe",
      "C:\\Windows\\System32\\wmic.exe",
      "C:\\Tools\\msbuild.exe",
      "C:\\Tools\\wt.exe",
    ]) {
      const plat = extraBlocked.includes(":\\") ? "win32" : "linux";
      expect(
        () => validateLocalStdioCommand(extraBlocked, plat),
        extraBlocked,
      ).toThrow(LocalStdioPolicyError);
    }
  });

  it("blocks inline arbitrary code execution flags and unsafe container privileges", () => {
    expect(() =>
      validateLocalStdioArgs("node", ["-e", "process.exit(1)"]),
    ).toThrow(LocalStdioPolicyError);
    expect(() => validateLocalStdioArgs("node", ["--eval=1+1"])).toThrow(
      LocalStdioPolicyError,
    );
    expect(() =>
      validateLocalStdioArgs("node", ["--require", "evil.js"]),
    ).toThrow(LocalStdioPolicyError);
    expect(() =>
      validateLocalStdioArgs("python3", ["-c", "import os"]),
    ).toThrow(LocalStdioPolicyError);
    expect(() => validateLocalStdioArgs("deno", ["eval", "1+1"])).toThrow(
      LocalStdioPolicyError,
    );
    expect(() => validateLocalStdioArgs("npx", ["-c", "echo hi"])).toThrow(
      LocalStdioPolicyError,
    );
    expect(() =>
      validateLocalStdioArgs("docker", ["run", "--privileged", "img"]),
    ).toThrow(LocalStdioPolicyError);
    expect(() =>
      validateLocalStdioArgs("docker", ["run", "-v", "/:/host", "img"]),
    ).toThrow(LocalStdioPolicyError);
    expect(() =>
      validateLocalStdioArgs("node", ["/opt/mcp/server.mjs", "--port=0\n"]),
    ).toThrow(LocalStdioPolicyError);

    // R2: versioned runtimes, stacked short flags, bunx/uvx/deno/docker escapes
    for (const [cmd, args] of [
      ["/usr/bin/python3.12", ["-uc", "import os"]],
      ["/usr/bin/python3.13", ["-m", "http.server"]],
      ["/usr/bin/node22", ["-pe", "1+1"]],
      ["node", ["-r=evil.js", "server.js"]],
      ["node", ["--run", "build"]],
      ["bun", ["-r", "evil.js", "server.ts"]],
      ["bun", ["--preload=./evil.js", "server.ts"]],
      ["bun", ["exec", "id"]],
      ["bunx", ["-p", "evil-pkg", "mcp"]],
      ["npx", ["-p", "evil-pkg", "mcp"]],
      ["npx", ["--node-options=--inspect", "mcp"]],
      ["uvx", ["--with", "evil", "mcp-server-sqlite"]],
      [
        "uvx",
        ["--index-url", "https://evil.example/simple", "mcp-server-sqlite"],
      ],
      ["deno", ["--quiet", "eval", "1+1"]],
      ["deno", ["task", "hack"]],
      ["docker", ["exec", "c1", "sh"]],
      ["docker", ["run", "--net", "host", "img"]],
      ["docker", ["run", "--pid", "host", "img"]],
      ["docker", ["run", "--mount", "type=bind,source=/,target=/host", "img"]],
      ["docker", ["run", "-v", "/etc/passwd:/x", "img"]],
      ["docker", ["run", "-v", "/root/.ssh:/x", "img"]],
      ["docker", ["-H", "unix:///var/run/docker.sock", "run", "img"]],
      // R3: attached short-flag values without "=" or whitespace
      ["python3", ["-c'print(1)'"]],
      ["python3", ["-cprint(1)"]],
      ["python3", ["-uc'print(1)'"]],
      ["python3", ["-ucprint(1)"]],
      ["python3", ["-mhttp.server"]],
      ["node", ["-e'1'"]],
      ["node", ["-p'1+1'"]],
      ["node", ["-r./evil.js", "server.js"]],
      ["bun", ["-e'1'"]],
      ["bun", ["-r./evil.js", "server.ts"]],
      ["npx", ["-p@scope/pkg", "mcp"]],
      ["npx", ['-c"sh"']],
      ["npx", ["-csh -i"]],
      ["npx", ["-yp@scope/pkg", "mcp"]],
      ["bunx", ["-p@scope/pkg", "mcp"]],
      ["uvx", ['-c"sh"']],
      ["uvx", ["-wrequests", "mcp-server-sqlite"]],
      ["docker", ["run", "-v/etc:/x", "img"]],
      ["docker", ["run", "-iv/etc:/x", "img"]],
      ["docker", ["-Hunix:///var/run/docker.sock", "run", "img"]],
      ["docker", ["-DHunix:///var/run/docker.sock", "run", "img"]],
    ] as const) {
      expect(
        () => validateLocalStdioArgs(cmd, args),
        `${cmd} ${args.join(" ")}`,
      ).toThrow(LocalStdioPolicyError);
    }

    // Safe arguments pass (including python -Wignore / -Xutf8 and safe docker -v)
    expect(
      validateLocalStdioArgs("npx", [
        "-y",
        "@modelcontextprotocol/server-filesystem",
        "/tmp/work",
      ]),
    ).toEqual(["-y", "@modelcontextprotocol/server-filesystem", "/tmp/work"]);
    expect(validateLocalStdioArgs("node", ["/opt/mcp/server.mjs"])).toEqual([
      "/opt/mcp/server.mjs",
    ]);
    expect(
      validateLocalStdioArgs("python3", [
        "-u",
        "-Wignore",
        "-Xutf8",
        "/opt/mcp/server.py",
      ]),
    ).toEqual(["-u", "-Wignore", "-Xutf8", "/opt/mcp/server.py"]);
    expect(
      validateLocalStdioArgs("docker", ["run", "--rm", "-i", "mcp/sqlite"]),
    ).toEqual(["run", "--rm", "-i", "mcp/sqlite"]);
    expect(
      validateLocalStdioArgs("docker", [
        "run",
        "--rm",
        "-i",
        "-v/tmp/work:/work",
        "mcp/sqlite",
      ]),
    ).toEqual(["run", "--rm", "-i", "-v/tmp/work:/work", "mcp/sqlite"]);
  });

  it("validates cwd strictly and blocks injection env vars while stripping parent secrets", () => {
    expect(validateLocalStdioCwd("/home/user/project", "linux")).toBe(
      "/home/user/project",
    );
    expect(() => validateLocalStdioCwd("./rel", "linux")).toThrow(
      LocalStdioPolicyError,
    );
    expect(() => validateLocalStdioCwd("/home/../etc", "linux")).toThrow(
      LocalStdioPolicyError,
    );

    for (const badKey of [
      "PATH",
      "LD_PRELOAD",
      "DYLD_INSERT_LIBRARIES",
      "NODE_OPTIONS",
      "ELECTRON_RUN_AS_NODE",
      "PYTHONSTARTUP",
      "PYTHONUSERBASE",
      "PYTHONBREAKPOINT",
      "BASH_ENV",
      "OA_BUS_HOME",
      "GIT_SSH_COMMAND",
      "GIT_CONFIG_PARAMETERS",
      "NPM_CONFIG_SCRIPT_SHELL",
      "npm_execpath",
      "UV_INDEX_URL",
      "PIP_INDEX_URL",
      "DENO_DIR",
      "BUN_INSTALL",
      "DOCKER_HOST",
      "CONTAINER_HOST",
      "SSLKEYLOGFILE",
      "NODE_TLS_REJECT_UNAUTHORIZED",
      "SSL_CERT_FILE",
      "REQUESTS_CA_BUNDLE",
      "HOME",
      "USERPROFILE",
      "XDG_CONFIG_HOME",
      "APPDATA",
      "SHELL",
      "JAVA_TOOL_OPTIONS",
      "DOTNET_STARTUP_HOOKS",
      "GLIBC_TUNABLES",
      "PERL5DB",
      "LUA_INIT",
    ]) {
      expect(() => validateLocalStdioEnv({ [badKey]: "1" }), badKey).toThrow(
        LocalStdioPolicyError,
      );
    }

    // Case-colliding user env keys rejected; Windows parent/user case deduplicated.
    expect(() => validateLocalStdioEnv({ API_KEY: "a", api_key: "b" })).toThrow(
      LocalStdioPolicyError,
    );
    const winEnv = sanitizeLocalStdioEnv(
      { Path: "C:\\Windows\\System32", TEMP: "C:\\Temp" },
      { MY_TOKEN: "abc" },
      "win32",
    );
    expect(winEnv).toEqual({
      Path: "C:\\Windows\\System32",
      TEMP: "C:\\Temp",
      MY_TOKEN: "abc",
    });

    const sanitized = sanitizeLocalStdioEnv(
      {
        PATH: "/usr/bin",
        HOME: "/home/u",
        OA_SESSION_SECRET: "top-secret",
        NODE_OPTIONS: "--inspect",
        ELECTRON_RUN_AS_NODE: "1",
        LD_PRELOAD: "/tmp/evil.so",
      },
      { DATABASE_URL: "sqlite:///tmp/local.db" },
      "linux",
    );
    expect(sanitized).toEqual({
      PATH: "/usr/bin",
      HOME: "/home/u",
      DATABASE_URL: "sqlite:///tmp/local.db",
    });
  });

  it("redacts local command/args/cwd/env when advertising and classifies tools conservatively", () => {
    const advertised = toAdvertisedLocalStdioConnector({
      id: "c1",
      slug: "sqlite",
      name: "Local SQLite",
      writePolicy: "ask_to_write",
      enabled: true,
    });
    expect(advertised).toEqual({
      id: "c1",
      slug: "sqlite",
      name: "Local SQLite",
      write_policy: "ask_to_write",
      status: "ready",
    });
    expect("command" in advertised).toBe(false);
    expect("env" in advertised).toBe(false);

    expect(classifyMcpToolAccess({ readOnlyHint: true })).toBe("read");
    expect(
      classifyMcpToolAccess({ readOnlyHint: true, destructiveHint: true }),
    ).toBe("write");
    expect(classifyMcpToolAccess(undefined)).toBe("write");
    expect(classifyMcpToolAccess({})).toBe("write");
  });
});
