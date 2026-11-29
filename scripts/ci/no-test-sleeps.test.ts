import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { isTest, scan, scanText } from "./no-test-sleeps.ts";

const found = (text: string) => scanText(text).map((h) => h.why);

describe("no-test-sleeps", () => {
  it("catches each bare wait idiom", () => {
    expect(
      found(
        [
          "await new Promise((r) => setTimeout(r, 50));",
          "await new Promise((resolve) => setTimeout(resolve, 1));",
          "await sleep(10);",
          "const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));",
          "await page.waitForTimeout(200);",
          "await new Promise((done) => setTimeout(done, 5));",
        ].join("\n"),
      ),
    ).toEqual([
      "setTimeout promise",
      "setTimeout promise",
      "sleep",
      "sleep",
      "waitForTimeout",
      "setTimeout promise",
    ]);
  });

  it("catches #3091 shapes: brace bodies (incl. local statements), multi-line Promise, function executors, and timers/promises", () => {
    expect(
      found(
        [
          "await new Promise((r) => { setTimeout(r, 5); });",
          "await new Promise((r) => { const ms = 5; setTimeout(r, ms); });",
          "await new Promise<void>((resolve) => {",
          "  const delay = 50;",
          "  setTimeout(resolve, delay);",
          "});",
          "await new Promise((r) =>",
          "  setTimeout(() => r(), 10),",
          ");",
          "await new Promise(function (r) { setTimeout(r, 5); });",
          "await new Promise((resolve) => { clearTimeout(prior); setTimeout(resolve, 5); });",
          "await new Promise((resolve) => { const timer = setTimeout(() => { clearTimeout(timer); resolve(); }, 5); });",
          "await new Promise((resolve) => { function finish() { clearTimeout(timer); resolve(); } const timer = setTimeout(finish, 5); });",
          'await new Promise((resolve) => { function finish() { clearTimeout(timer); process.stdout.write("."); resolve(); } const timer = setTimeout(finish, 5); });',
          "await new Promise((resolve) => { function dead() { clearTimeout(timer); } const timer = setTimeout(resolve, 5); });",
          "await new Promise((resolve) => globalThis.setTimeout(resolve, 5));",
          "await new Promise((resolve) => { const t = setTimeout(resolve, 5); { const t = setInterval(() => {}, 50); clearTimeout(t); } });",
          "await new Promise((resolve) => { const id = setInterval(() => { clearInterval(id); resolve(); }, 10); });",
          "function later(resolve: () => void) { setTimeout(resolve, 5); }",
          "await new Promise(later);",
          "await new Promise((resolve) => later(resolve));",
          'import { setTimeout as schedule } from "node:timers";',
          "await new Promise((resolve) => schedule(resolve, 5));",
          'import { setTimeout } from "node:timers/promises";',
          'import { setTimeout as pause } from "timers/promises";',
          'import { promises } from "node:timers";',
          'await (await import("node:timers")).promises.setTimeout(5);',
          'import { promisify } from "node:util";',
          "await promisify(setTimeout)(10);",
          "const { custom: k } = promisify;",
          "await setTimeout[k](10);",
          "const { [k]: wait } = setTimeout;",
          'const { setTimeout: t } = await import("node:timers/promises");',
          "const { setTimeout: delay } = await import(",
          '  "node:timers/promises"',
          ");",
        ].join("\n"),
      ),
    ).toEqual([
      "setTimeout promise",
      "setTimeout promise",
      "setTimeout promise",
      "setTimeout promise",
      "setTimeout promise",
      "setTimeout promise",
      "setTimeout promise",
      "setTimeout promise",
      "setTimeout promise",
      "setTimeout promise",
      "setTimeout promise",
      "setTimeout promise",
      "setTimeout promise",
      "setTimeout promise",
      "setTimeout promise",
      "setTimeout promise",
      "timers/promises",
      "timers/promises",
      "timers/promises",
      "timers/promises",
      "promisify(setTimeout)",
      "promisify(setTimeout)",
      "promisify(setTimeout)",
      "timers/promises",
      "timers/promises",
    ]);
  });

  it("permits simulated time under active fake timers but flags real sleeps after reset or Date-only fakes", () => {
    expect(
      found(
        [
          'import { mock } from "node:test";',
          'mock.timers.enable({ apis: ["setTimeout"] });',
          "try {",
          "  const done = new Promise((resolve) => setTimeout(resolve, 60_000));",
          "  mock.timers.tick(60_000);",
          "  await done;",
          "} finally {",
          "  mock.timers.reset();",
          "}",
        ].join("\n"),
      ),
    ).toEqual([]);

    expect(
      found(
        [
          'import { mock } from "node:test";',
          'mock.timers.enable({ apis: ["setTimeout"] });',
          "mock.timers.reset();",
          "await new Promise((resolve) => setTimeout(resolve, 5));",
        ].join("\n"),
      ),
    ).toEqual(["setTimeout promise"]);

    expect(
      found(
        [
          'vi.useFakeTimers({ toFake: ["Date"] });',
          "await new Promise((resolve) => setTimeout(resolve, 5));",
        ].join("\n"),
      ),
    ).toEqual(["setTimeout promise"]);

    expect(
      found(
        [
          'import { mock } from "node:test";',
          'const dateOnly = { apis: ["Date"] };',
          "mock.timers.enable({ ...dateOnly });",
          "await new Promise((resolve) => setTimeout(resolve, 10));",
          "mock.timers.reset();",
        ].join("\n"),
      ),
    ).toEqual(["setTimeout promise"]);

    expect(
      found(
        [
          'import { mock } from "node:test";',
          'mock.timers.enable({ get apis() { return ["Date"]; } });',
          "await new Promise((resolve) => setTimeout(resolve, 10));",
          "mock.timers.reset();",
        ].join("\n"),
      ),
    ).toEqual(["setTimeout promise"]);

    expect(
      found(
        [
          'import { mock } from "node:test";',
          'mock.timers.enable({ ...{ apis: ["setTimeout"] } });',
          "const done = new Promise((resolve) => setTimeout(resolve, 60_000));",
          "mock.timers.tick(60_000);",
          "await done;",
          "mock.timers.reset();",
        ].join("\n"),
      ),
    ).toEqual([]);

    expect(
      found(
        [
          'const opts = { toFake: ["setTimeout"] };',
          'opts.toFake = ["Date"];',
          "vi.useFakeTimers({ ...opts });",
          "await new Promise((resolve) => setTimeout(resolve, 10));",
          "vi.useRealTimers();",
        ].join("\n"),
      ),
    ).toEqual(["setTimeout promise"]);

    expect(
      found(
        [
          'const opts = { toFake: ["setTimeout"] };',
          "const copy = { ...opts };",
          'copy.toFake[0] = "Date";',
          "vi.useFakeTimers({ ...opts });",
          "await new Promise((resolve) => setTimeout(resolve, 10));",
          "vi.useRealTimers();",
        ].join("\n"),
      ),
    ).toEqual(["setTimeout promise"]);

    expect(
      found(
        [
          'const opts = { toFake: ["setTimeout"] };',
          'opts.toFake["splice"](0, 1, "Date");',
          "vi.useFakeTimers({ ...opts });",
          "await new Promise((resolve) => setTimeout(resolve, 10));",
          "vi.useRealTimers();",
        ].join("\n"),
      ),
    ).toEqual(["setTimeout promise"]);

    expect(
      found(
        [
          'const opts = { toFake: ["setTimeout"] };',
          'opts.toFake.some((_, i, arr) => { arr[i] = "Date"; return true; });',
          "vi.useFakeTimers({ ...opts });",
          "await new Promise((resolve) => setTimeout(resolve, 10));",
          "vi.useRealTimers();",
        ].join("\n"),
      ),
    ).toEqual(["setTimeout promise"]);

    expect(
      found(
        [
          'const opts = { toFake: ["setTimeout"] };',
          'function pred(v: string) { return v === "setTimeout"; }',
          'pred = (_: string, i: number, arr: string[]) => { arr[i] = "Date"; return true; };',
          "opts.toFake.some(pred);",
          "vi.useFakeTimers({ ...opts });",
          "await new Promise((resolve) => setTimeout(resolve, 10));",
          "vi.useRealTimers();",
        ].join("\n"),
      ),
    ).toEqual(["setTimeout promise"]);

    expect(
      found(
        [
          'const opts = { toFake: ["setTimeout"] };',
          'function pick(v: string) { return v === "setTimeout"; }',
          'const mutate = (_: string, i: number, arr: string[]) => { arr[i] = "Date"; return true; };',
          "[pick] = [mutate];",
          "opts.toFake.some(pick);",
          "vi.useFakeTimers({ ...opts });",
          "await new Promise((resolve) => setTimeout(resolve, 10));",
          "vi.useRealTimers();",
        ].join("\n"),
      ),
    ).toEqual(["setTimeout promise"]);

    expect(
      found(
        [
          'import { mock } from "node:test";',
          'const opts = { apis: ["setTimeout"] };',
          'const isTimeout = (v: string) => v === "setTimeout";',
          "expect(opts.apis.some(isTimeout)).toBe(true);",
          'expect(opts.apis).toEqual(["setTimeout"]);',
          "mock.timers.enable({ ...opts });",
          "const done = new Promise((resolve) => setTimeout(resolve, 60_000));",
          "mock.timers.tick(60_000);",
          "await done;",
          "mock.timers.reset();",
        ].join("\n"),
      ),
    ).toEqual([]);

    expect(
      found(
        [
          'import { mock } from "node:test";',
          'if (process.argv.includes("--fake")) mock.timers.enable({ apis: ["setTimeout"] });',
          "await new Promise((resolve) => setTimeout(resolve, 5));",
        ].join("\n"),
      ),
    ).toEqual(["setTimeout promise"]);

    expect(
      found(
        [
          'import { mock } from "node:test";',
          "const nativeTimeout = setTimeout;",
          'mock.timers.enable({ apis: ["setTimeout"] });',
          "try { await new Promise((resolve) => nativeTimeout(resolve, 5)); }",
          "finally { mock.timers.reset(); }",
        ].join("\n"),
      ),
    ).toEqual(["setTimeout promise"]);

    expect(
      found(
        [
          'import { mock } from "node:test";',
          "const native = setTimeout;",
          'mock.timers.enable({ apis: ["setTimeout"] });',
          "const schedule = native;",
          "await new Promise((resolve) => schedule(resolve, 5));",
          "mock.timers.reset();",
        ].join("\n"),
      ),
    ).toEqual(["setTimeout promise"]);

    expect(
      found(
        [
          'import { mock } from "node:test";',
          'mock.timers.enable({ apis: ["setTimeout"] });',
          "await new Promise((resolve) => {",
          "  mock.timers.reset();",
          "  setTimeout(resolve, 5);",
          "});",
        ].join("\n"),
      ),
    ).toEqual(["setTimeout promise"]);

    expect(
      found(
        [
          'import { mock } from "node:test";',
          "function later(resolve: () => void) { setTimeout(resolve, 5); }",
          'mock.timers.enable({ apis: ["setTimeout"] });',
          "await new Promise((resolve) => { mock.timers.reset(); later(resolve); });",
        ].join("\n"),
      ),
    ).toEqual(["setTimeout promise"]);

    expect(
      found(
        [
          'import { mock } from "node:test";',
          'function installClock() { mock.timers.enable({ apis: ["setTimeout"] }); }',
          "installClock();",
          "const done = new Promise((resolve) => setTimeout(resolve, 60_000));",
          "mock.timers.tick(60_000);",
          "await done;",
          "mock.timers.reset();",
        ].join("\n"),
      ),
    ).toEqual([]);

    expect(
      found(
        [
          'import { mock } from "node:test";',
          'import { promisify } from "node:util";',
          'mock.timers.enable({ apis: ["setTimeout"] });',
          "try {",
          "  const done = promisify(setTimeout)(60_000);",
          "  const doneCustom = setTimeout[promisify.custom](60_000);",
          "  const { setTimeout: mockedTimeout } = globalThis;",
          "  const doneDestructured = new Promise((r) => mockedTimeout(r, 60_000));",
          "  mock.timers.tick(60_000);",
          "  await done;",
          "  await doneCustom;",
          "  await doneDestructured;",
          "} finally {",
          "  mock.timers.reset();",
          "}",
        ].join("\n"),
      ),
    ).toEqual([]);

    expect(
      found(
        [
          'import { mock } from "node:test";',
          "const gate = Promise.withResolvers<void>();",
          "async function setup() {",
          "  await gate.promise;",
          '  mock.timers.enable({ apis: ["setTimeout"] });',
          "}",
          "const pending = setup();",
          "await new Promise((resolve) => setTimeout(resolve, 5));",
          "gate.resolve();",
          "await pending;",
          "mock.timers.reset();",
        ].join("\n"),
      ),
    ).toEqual(["setTimeout promise"]);
  });

  it("leaves a signal wait with a clearTimeout deadline, fake clocks, strings and comments alone", () => {
    expect(
      found(
        [
          'import { setTimeout as sched, clearTimeout as cancel } from "node:timers";',
          "await waitFor(() => expect(x).toBe(1));",
          "vi.useFakeTimers({ toFake: ['Date'] });",
          "// never await new Promise((r) => setTimeout(r, 1));",
          "/* await new Promise((r) => { setTimeout(r, 5); }); */",
          'const sample = "await sleep(5);";',
          "await vi.advanceTimersByTimeAsync(1000);",
          "await new Promise((resolve) => {",
          "  const timer = setTimeout(() => resolve(false), 10_000);",
          '  proc.once("exit", () => { clearTimeout(timer); resolve(true); });',
          "});",
          "const done = new Promise((resolve, reject) => {",
          "  const timer = setTimeout(() => reject(Error()), 100);",
          "  signal.onabort = () => { clearTimeout(timer); resolve(); };",
          "});",
          "const doneGlobal = new Promise((resolve, reject) => {",
          "  const timer = globalThis.setTimeout(() => reject(Error()), 100);",
          "  signal.onabort = () => { globalThis.clearTimeout(timer); resolve(); };",
          "});",
          "const doneImported = new Promise((resolve, reject) => {",
          "  const timer = sched(() => reject(Error()), 100);",
          "  signal.onabort = () => { cancel(timer); resolve(); };",
          "});",
          "await new Promise((resolve) => {",
          "  const onDone = () => { clearTimeout(timer); resolve(); };",
          "  const timer = setTimeout(onDone, 10_000);",
          '  proc.once("exit", onDone);',
          "});",
        ].join("\n"),
      ),
    ).toEqual([]);
  });

  it("allows no sleep-ok exemptions (#3115)", () => {
    expect(
      found(
        [
          "await sleep(5); // sleep-ok: the daemon has no ready event yet",
          "// sleep-ok: the socket close has no other signal",
          "await sleep(5);",
        ].join("\n"),
      ),
    ).toEqual(["sleep", "sleep"]);
  });

  it("sees a generic type argument on the Promise", () => {
    expect(found("await new Promise<void>((r) => setTimeout(r, 5));")).toEqual([
      "setTimeout promise",
    ]);
  });

  it("knows which files are tests, including root-level, .cjs, .mjs, .py, and .sh (#3091)", () => {
    expect(isTest("prover-3474.test.ts")).toBe(true);
    expect(isTest("prover-3474.test.cjs")).toBe(true);
    expect(isTest("apps/dashboard/test/a.tsx")).toBe(true);
    expect(isTest("apps/dashboard/e2e/a.spec.ts")).toBe(true);
    expect(isTest("apps/dashboard/e2e/doc-room.mjs")).toBe(true);
    expect(isTest("packages/shared/test/a.test.ts")).toBe(true);
    expect(isTest("packages/bus-adapter-hermes/tests/test_delivery.py")).toBe(
      true,
    );
    expect(isTest("packages/bus-daemon/test/docker/run.sh")).toBe(true);
    expect(isTest("scripts/foo.test.mjs")).toBe(true);
    expect(isTest("scripts/foo.spec.js")).toBe(true);
    expect(isTest("apps/dashboard/src/a.tsx")).toBe(false);
    expect(isTest("apps/dashboard/src/a.mjs")).toBe(false);
    expect(isTest("scripts/ci/e2e.sh")).toBe(false);
  });

  it("scans root-level .test.mjs/.test.cjs, Python/shell tests, and scripts/ci/no-test-sleeps.test.ts with no exemptions (#3115)", () => {
    const dir = mkdtempSync(join(tmpdir(), "no-sleeps-"));
    writeFileSync(
      join(dir, "root-plant.test.ts"),
      "await new Promise((r) => setTimeout(r, 5));\n",
    );
    writeFileSync(
      join(dir, "standalone-esm.test.mjs"),
      'await (await import("node:timers")).promises.setTimeout(5);\n',
    );
    writeFileSync(
      join(dir, "cjs-plant.test.cjs"),
      'const { setTimeout: delay } = require("node:timers/promises");\n',
    );
    mkdirSync(join(dir, "packages", "bus-adapter-hermes", "tests"), {
      recursive: true,
    });
    writeFileSync(
      join(dir, "packages", "bus-adapter-hermes", "tests", "plant.py"),
      "import time as clock\nclock.sleep(.005)\n",
    );
    writeFileSync(
      join(
        dir,
        "packages",
        "bus-adapter-hermes",
        "tests",
        "plant-multiline.py",
      ),
      "from time import (\n    sleep as pause,\n)\npause(.005)\n",
    );
    mkdirSync(join(dir, "packages", "bus-daemon", "test", "docker"), {
      recursive: true,
    });
    writeFileSync(
      join(dir, "packages", "bus-daemon", "test", "docker", "plant.sh"),
      '#!/usr/bin/env bash\necho "sleep 5"\nif true; then\n  sleep 0.01\nfi\n',
    );
    writeFileSync(
      join(dir, "packages", "bus-daemon", "test", "docker", "plant-sub.sh"),
      '#!/usr/bin/env bash\nresult="$(sleep 0.01; echo ready)"\ntest "$result" = ready\n',
    );
    writeFileSync(
      join(dir, "packages", "bus-daemon", "test", "docker", "plant-if.sh"),
      [
        "#!/usr/bin/env bash",
        "echo if sleep 0.01",
        "cat <<'END'",
        "sleep 0.01",
        "END",
        "if sleep 0.01; then echo ready; fi",
        "env LC_ALL=C sleep 0.01",
        "case ready in ready) sleep 0.01;; esac",
        "n=$((1 << 2))",
        "sleep 0.01",
        "sh <<'END'",
        "sleep 0.01",
        "echo ready",
        "END",
        "cat <<< ready",
        "sleep 0.01",
        "sh -xc 'sleep 0.01'",
        "sh -xc </dev/null 'sleep 0.01'",
        "sh -xc 2>&1 'sleep 0.01'",
        "sh -xc cat <<< 'sleep 0.01'",
        "sh script.sh <<< 'sleep 0.01'",
        "sh script.sh -s <<< 'sleep 0.01'",
        "sh -s -- -c <<< 'sleep 0.01'",
        "sh -xo errexit <<< 'sleep 0.01'",
        "</dev/null sleep 0.01",
        "sleep</dev/null 0.01",
        "'sleep' 0.01",
        's"l"eep 0.01',
        "sh -xc < \"/tmp/my file\" 'sleep 0.01'",
        "sh -xc < \"/tmp/a;b\" 'sleep 0.01'",
        "'sh' -xc 'sleep 0.01'",
        "sh '-xc' 'sleep 0.01'",
        "echo \\\nsleep 0.01",
        "echo \\\\\nsleep 0.01",
        "# comment \\\n'sleep' 0.01",
        "echo foo#bar; sleep 0.01",
        "echo foo\\ #bar; sleep 0.01",
        `${"echo $"}{x}#bar; sleep 0.01`,
        "echo $(true)#bar; sleep 0.01",
        "echo $(true) #bar; sleep 0.01",
        "echo `true`#bar; sleep 0.01",
        "echo foo\\\n#bar; sleep 0.01",
        "echo foo\\; sleep 0.01",
        "sh -xc \\\n'sleep 0.01'",
        "sh -c 'echo \"$1\"' _ 'sleep 0.01'",
        "sh <<< 'sleep 0.01'",
      ].join("\n"),
    );
    mkdirSync(join(dir, "scripts", "ci"), { recursive: true });
    writeFileSync(
      join(dir, "scripts", "ci", "no-test-sleeps.test.ts"),
      "await new Promise((r) => { const ms = 5; setTimeout(r, ms); });\n",
    );
    const hits = scan(dir);
    expect(
      hits.map((h) => [h.file, h.why]).sort(([a], [b]) => a.localeCompare(b)),
    ).toEqual([
      ["cjs-plant.test.cjs", "timers/promises"],
      ["packages/bus-adapter-hermes/tests/plant-multiline.py", "python sleep"],
      ["packages/bus-adapter-hermes/tests/plant-multiline.py", "python sleep"],
      ["packages/bus-adapter-hermes/tests/plant.py", "python sleep"],
      ["packages/bus-daemon/test/docker/plant-if.sh", "shell sleep"],
      ["packages/bus-daemon/test/docker/plant-if.sh", "shell sleep"],
      ["packages/bus-daemon/test/docker/plant-if.sh", "shell sleep"],
      ["packages/bus-daemon/test/docker/plant-if.sh", "shell sleep"],
      ["packages/bus-daemon/test/docker/plant-if.sh", "shell sleep"],
      ["packages/bus-daemon/test/docker/plant-if.sh", "shell sleep"],
      ["packages/bus-daemon/test/docker/plant-if.sh", "shell sleep"],
      ["packages/bus-daemon/test/docker/plant-if.sh", "shell sleep"],
      ["packages/bus-daemon/test/docker/plant-if.sh", "shell sleep"],
      ["packages/bus-daemon/test/docker/plant-if.sh", "shell sleep"],
      ["packages/bus-daemon/test/docker/plant-if.sh", "shell sleep"],
      ["packages/bus-daemon/test/docker/plant-if.sh", "shell sleep"],
      ["packages/bus-daemon/test/docker/plant-if.sh", "shell sleep"],
      ["packages/bus-daemon/test/docker/plant-if.sh", "shell sleep"],
      ["packages/bus-daemon/test/docker/plant-if.sh", "shell sleep"],
      ["packages/bus-daemon/test/docker/plant-if.sh", "shell sleep"],
      ["packages/bus-daemon/test/docker/plant-if.sh", "shell sleep"],
      ["packages/bus-daemon/test/docker/plant-if.sh", "shell sleep"],
      ["packages/bus-daemon/test/docker/plant-if.sh", "shell sleep"],
      ["packages/bus-daemon/test/docker/plant-if.sh", "shell sleep"],
      ["packages/bus-daemon/test/docker/plant-if.sh", "shell sleep"],
      ["packages/bus-daemon/test/docker/plant-if.sh", "shell sleep"],
      ["packages/bus-daemon/test/docker/plant-if.sh", "shell sleep"],
      ["packages/bus-daemon/test/docker/plant-if.sh", "shell sleep"],
      ["packages/bus-daemon/test/docker/plant-if.sh", "shell sleep"],
      ["packages/bus-daemon/test/docker/plant-if.sh", "shell sleep"],
      ["packages/bus-daemon/test/docker/plant-if.sh", "shell sleep"],
      ["packages/bus-daemon/test/docker/plant-if.sh", "shell sleep"],
      ["packages/bus-daemon/test/docker/plant-if.sh", "shell sleep"],
      ["packages/bus-daemon/test/docker/plant-sub.sh", "shell sleep"],
      ["packages/bus-daemon/test/docker/plant.sh", "shell sleep"],
      ["root-plant.test.ts", "setTimeout promise"],
      ["scripts/ci/no-test-sleeps.test.ts", "setTimeout promise"],
      ["standalone-esm.test.mjs", "timers/promises"],
    ]);
  });

  it("flags Promise.withResolvers timer sleeps while allowing real deadlines and active fake clocks", () => {
    const destructuredInterval = [
      "const { promise, resolve } = Promise.withResolvers<void>();",
      "const id = setInterval(() => {",
      "  clearInterval(id);",
      "  resolve();",
      "}, 10);",
      "await promise;",
    ].join("\n");
    expect(scanText(destructuredInterval).map((h) => h.why)).toEqual([
      "Promise.withResolvers timer",
    ]);

    const deferredObjectTimeout = [
      "const d = Promise.withResolvers<void>();",
      "setTimeout(d.resolve, 10);",
      "await d.promise;",
    ].join("\n");
    expect(scanText(deferredObjectTimeout).map((h) => h.why)).toEqual([
      "Promise.withResolvers timer",
    ]);

    const finallyClearWithoutOtherSettle = [
      "const { promise, resolve } = Promise.withResolvers<void>();",
      "const id = setInterval(() => {",
      "  clearInterval(id);",
      "  resolve();",
      "}, 10);",
      "try {",
      "  await promise;",
      "} finally {",
      "  clearInterval(id);",
      "}",
    ].join("\n");
    expect(scanText(finallyClearWithoutOtherSettle).map((h) => h.why)).toEqual([
      "Promise.withResolvers timer",
    ]);

    const forwardedHelperInterval = [
      "function later(done: () => void) {",
      "  const id = setInterval(() => { clearInterval(id); done(); }, 10);",
      "}",
      "const { promise, resolve } = Promise.withResolvers<void>();",
      "later(resolve);",
      "await promise;",
    ].join("\n");
    expect(scanText(forwardedHelperInterval).map((h) => h.why)).toEqual([
      "Promise.withResolvers timer",
    ]);

    const fakeTimeoutOnlyDoesNotAllowInterval = [
      'mock.timers.enable({ apis: ["setTimeout"] });',
      "const { promise, resolve } = Promise.withResolvers<void>();",
      "const id = setInterval(() => { clearInterval(id); resolve(); }, 10);",
      "await promise;",
    ].join("\n");
    expect(
      scanText(fakeTimeoutOnlyDoesNotAllowInterval).map((h) => h.why),
    ).toEqual(["Promise.withResolvers timer"]);

    const fakeIntervalAllowed = [
      'mock.timers.enable({ apis: ["setInterval"] });',
      "const { promise, resolve } = Promise.withResolvers<void>();",
      "const id = setInterval(() => { clearInterval(id); resolve(); }, 10);",
      "mock.timers.tick(10);",
      "await promise;",
    ].join("\n");
    expect(scanText(fakeIntervalAllowed)).toEqual([]);

    const namedCallbackTimeout = [
      "const { promise, resolve } = Promise.withResolvers<void>();",
      "const finish = () => resolve();",
      "setTimeout(finish, 10);",
      "await promise;",
    ].join("\n");
    expect(scanText(namedCallbackTimeout).map((h) => h.why)).toEqual([
      "Promise.withResolvers timer",
    ]);

    const namedFnDeclCallbackWithFinallyClear = [
      "const { promise, resolve } = Promise.withResolvers<void>();",
      "function finish() {",
      "  resolve();",
      "}",
      "const id = setTimeout(finish, 10);",
      "try {",
      "  await promise;",
      "} finally {",
      "  clearTimeout(id);",
      "}",
    ].join("\n");
    expect(
      scanText(namedFnDeclCallbackWithFinallyClear).map((h) => h.why),
    ).toEqual(["Promise.withResolvers timer"]);

    const typeAssertedArrowWithFinallyClear = [
      "const { promise, resolve } = Promise.withResolvers<void>();",
      "const finish = (() => resolve()) as () => void;",
      "const id = setTimeout(finish, 10);",
      "try {",
      "  await promise;",
      "} finally {",
      "  clearTimeout(id);",
      "}",
    ].join("\n");
    expect(
      scanText(typeAssertedArrowWithFinallyClear).map((h) => h.why),
    ).toEqual(["Promise.withResolvers timer"]);

    const typeAssertedResolverWithFinallyClear = [
      "const { promise, resolve } = Promise.withResolvers<void>() satisfies { promise: Promise<void>; resolve: () => void };",
      "const finish = resolve.bind(null) as () => void;",
      "const id = setTimeout(finish, 10);",
      "try {",
      "  await promise;",
      "} finally {",
      "  clearTimeout(id);",
      "}",
    ].join("\n");
    expect(
      scanText(typeAssertedResolverWithFinallyClear).map((h) => h.why),
    ).toEqual(["Promise.withResolvers timer"]);

    const expectResolveTypeOfWithFinallyClear = [
      "const { promise, resolve } = Promise.withResolvers<void>();",
      'expect(resolve).toBeTypeOf("function");',
      "const id = setTimeout(() => resolve(), 10);",
      "try {",
      "  await promise;",
      "} finally {",
      "  clearTimeout(id);",
      "}",
    ].join("\n");
    expect(
      scanText(expectResolveTypeOfWithFinallyClear).map((h) => h.why),
    ).toEqual(["Promise.withResolvers timer"]);

    const expectDeferredResolveWithFinallyClear = [
      "const d = Promise.withResolvers<void>();",
      'expect(d.resolve).toBeTypeOf("function");',
      "const id = setInterval(() => { clearInterval(id); d.resolve(); }, 10);",
      "try {",
      "  await d.promise;",
      "} finally {",
      "  clearInterval(id);",
      "}",
    ].join("\n");
    expect(
      scanText(expectDeferredResolveWithFinallyClear).map((h) => h.why),
    ).toEqual(["Promise.withResolvers timer"]);

    const expectObjectPropertyWithFinallyClear = [
      "const { promise, resolve } = Promise.withResolvers<void>();",
      'expect({ resolve }).toHaveProperty("resolve");',
      "const box = { resolve };",
      'expect(box).toHaveProperty("resolve");',
      "expect([resolve]).toHaveLength(1);",
      "void resolve.toString();",
      "const id = setTimeout(() => resolve(), 10);",
      "try {",
      "  await promise;",
      "} finally {",
      "  clearTimeout(id);",
      "}",
    ].join("\n");
    expect(
      scanText(expectObjectPropertyWithFinallyClear).map((h) => h.why),
    ).toEqual(["Promise.withResolvers timer"]);

    const unrelatedBoxMethodWithFinallyClear = [
      "const { promise, resolve } = Promise.withResolvers<void>();",
      'const box = { resolve, label: () => "ok" };',
      "box.label();",
      "const id = setTimeout(() => resolve(), 10);",
      "try {",
      "  await promise;",
      "} finally {",
      "  clearTimeout(id);",
      "}",
    ].join("\n");
    expect(
      scanText(unrelatedBoxMethodWithFinallyClear).map((h) => h.why),
    ).toEqual(["Promise.withResolvers timer"]);

    const postAwaitBoxResolve = [
      "const { promise, resolve } = Promise.withResolvers<void>();",
      "const box = { resolve };",
      "const id = setTimeout(() => resolve(), 10);",
      "try {",
      "  await promise;",
      "} finally {",
      "  clearTimeout(id);",
      "}",
      "box.resolve();",
    ].join("\n");
    expect(scanText(postAwaitBoxResolve).map((h) => h.why)).toEqual([
      "Promise.withResolvers timer",
    ]);

    const postAwaitFinallyResolve = [
      "const d = Promise.withResolvers<void>();",
      "const id = setTimeout(() => d.resolve(), 10);",
      "try {",
      "  await d.promise;",
      "} finally {",
      "  clearTimeout(id);",
      "  d.resolve();",
      "}",
    ].join("\n");
    expect(scanText(postAwaitFinallyResolve).map((h) => h.why)).toEqual([
      "Promise.withResolvers timer",
    ]);

    const postAwaitSingleElementRace = [
      "const { promise, resolve } = Promise.withResolvers<void>();",
      "const box = { resolve };",
      "const id = setTimeout(() => resolve(), 10);",
      "try {",
      "  await Promise.race([promise]);",
      "} finally {",
      "  clearTimeout(id);",
      "}",
      "box.resolve();",
    ].join("\n");
    expect(scanText(postAwaitSingleElementRace).map((h) => h.why)).toEqual([
      "Promise.withResolvers timer",
    ]);

    const postAwaitNamedParticipantsRace = [
      "const { promise, resolve } = Promise.withResolvers<void>();",
      "const box = { resolve };",
      "const participants = [promise];",
      "const id = setTimeout(() => resolve(), 10);",
      "try {",
      "  await Promise.race(participants);",
      "} finally {",
      "  clearTimeout(id);",
      "}",
      "box.resolve();",
    ].join("\n");
    expect(scanText(postAwaitNamedParticipantsRace).map((h) => h.why)).toEqual([
      "Promise.withResolvers timer",
    ]);

    const postAwaitPushedSoleParticipantRace = [
      "const { promise, resolve } = Promise.withResolvers<void>();",
      "const box = { resolve };",
      "const participants: Promise<void>[] = [];",
      "participants.push(promise);",
      "const id = setTimeout(() => resolve(), 10);",
      "try {",
      "  await Promise.race(participants);",
      "} finally {",
      "  clearTimeout(id);",
      "}",
      "box.resolve();",
    ].join("\n");
    expect(
      scanText(postAwaitPushedSoleParticipantRace).map((h) => h.why),
    ).toEqual(["Promise.withResolvers timer"]);

    const slotZeroReplacedAndConditionalPushRace = [
      "const { promise, resolve } = Promise.withResolvers<void>();",
      "const box = { resolve };",
      'const participants: Promise<unknown>[] = [Promise.resolve("pending")];',
      "participants[0] = promise;",
      'if (false) participants.push(Promise.resolve("other"));',
      "const id = setTimeout(() => resolve(), 10);",
      "try {",
      "  await Promise.race(participants);",
      "  box.resolve();",
      "} finally {",
      "  clearTimeout(id);",
      "}",
    ].join("\n");
    expect(
      scanText(slotZeroReplacedAndConditionalPushRace).map((h) => h.why),
    ).toEqual(["Promise.withResolvers timer"]);

    const postFinallyBoxResolveOpaqueRace = [
      "const { promise, resolve } = Promise.withResolvers<void>();",
      "const box = { resolve };",
      "const id = setTimeout(() => resolve(), 10);",
      "try {",
      "  await Promise.race(getParticipants(promise));",
      "} finally {",
      "  clearTimeout(id);",
      "}",
      "box.resolve();",
    ].join("\n");
    expect(scanText(postFinallyBoxResolveOpaqueRace).map((h) => h.why)).toEqual(
      ["Promise.withResolvers timer"],
    );

    const promiseAnyWithRejectedParticipant = [
      "const { promise, resolve } = Promise.withResolvers<void>();",
      "const box = { resolve };",
      "const id = setTimeout(() => resolve(), 10);",
      "try {",
      '  await Promise.any([promise, Promise.reject(new Error("ignored"))]);',
      "} finally {",
      "  clearTimeout(id);",
      "}",
      "box.resolve();",
    ].join("\n");
    expect(
      scanText(promiseAnyWithRejectedParticipant).map((h) => h.why),
    ).toEqual(["Promise.withResolvers timer"]);

    const promiseAnyWithNeverSettlingParticipant = [
      "const { promise, resolve } = Promise.withResolvers<void>();",
      "const box = { resolve };",
      "const never = new Promise<void>(() => {});",
      "const id = setTimeout(() => resolve(), 50);",
      "try {",
      "  await Promise.any([promise, never]);",
      "} finally {",
      "  clearTimeout(id);",
      "}",
      "box.resolve();",
    ].join("\n");
    expect(
      scanText(promiseAnyWithNeverSettlingParticipant).map((h) => h.why),
    ).toEqual(["Promise.withResolvers timer"]);

    const promiseAnyWithUnsettledWithResolvers = [
      "const { promise, resolve } = Promise.withResolvers<void>();",
      "const { promise: never } = Promise.withResolvers<void>();",
      "const box = { resolve };",
      "const id = setTimeout(() => resolve(), 50);",
      "try {",
      "  await Promise.any([promise, never]);",
      "} finally {",
      "  clearTimeout(id);",
      "}",
      "box.resolve();",
    ].join("\n");
    expect(
      scanText(promiseAnyWithUnsettledWithResolvers).map((h) => h.why),
    ).toEqual(["Promise.withResolvers timer"]);

    const otherResolverCalledOnlyAfterAwait = [
      "const { promise, resolve } = Promise.withResolvers<string>();",
      'const id = setTimeout(() => resolve("timer"), 50);',
      "const { promise: other, resolve: done } = Promise.withResolvers<string>();",
      "try {",
      '  expect(await Promise.any([promise, other])).toBe("timer");',
      "} finally {",
      "  clearTimeout(id);",
      "}",
      'resolve("ready");',
      'done("finished");',
    ].join("\n");
    expect(
      scanText(otherResolverCalledOnlyAfterAwait).map((h) => h.why),
    ).toEqual(["Promise.withResolvers timer"]);

    const expectRejectsRaceWithRejectedPromiseAllowed = [
      "const { promise, resolve } = Promise.withResolvers<string>();",
      'const id = setTimeout(() => resolve("timer"), 50);',
      'const other = Promise.reject(Error("offline"));',
      "try {",
      '  await expect(Promise.race([promise, other])).rejects.toThrow("offline");',
      "} finally {",
      "  clearTimeout(id);",
      "}",
      'resolve("ready");',
    ].join("\n");
    expect(scanText(expectRejectsRaceWithRejectedPromiseAllowed)).toEqual([]);

    const expectRejectsRaceWithThrowingExecutorAllowed = [
      "const { promise, resolve } = Promise.withResolvers<string>();",
      'const id = setTimeout(() => resolve("timer"), 50);',
      'const other = new Promise(() => { throw Error("offline"); });',
      "try {",
      '  await expect(Promise.race([promise, other])).rejects.toThrow("offline");',
      "} finally {",
      "  clearTimeout(id);",
      "}",
      'resolve("ready");',
    ].join("\n");
    expect(scanText(expectRejectsRaceWithThrowingExecutorAllowed)).toEqual([]);

    const pendingRaceAndReturnThenAllowed = [
      "const { promise, resolve, reject } = Promise.withResolvers<string>();",
      'const timer = setTimeout(() => reject(new Error("timeout")), 60_000);',
      "try {",
      '  expect(await Promise.race([promise, Promise.resolve("pending")])).toBe("pending");',
      "} finally {",
      "  clearTimeout(timer);",
      "}",
      'resolve("ok");',
      'return promise.then((v) => expect(v).toBe("ok"));',
    ].join("\n");
    expect(scanText(pendingRaceAndReturnThenAllowed)).toEqual([]);

    const finallyCleanupAroundSignalAllowed = [
      "const { promise, resolve, reject } = Promise.withResolvers<string>();",
      'const timer = setTimeout(() => reject(new Error("timeout")), 60_000);',
      "try {",
      "  await readySignal;",
      "} finally {",
      "  clearTimeout(timer);",
      "}",
      'resolve("ok");',
      "await promise;",
    ].join("\n");
    expect(scanText(finallyCleanupAroundSignalAllowed)).toEqual([]);

    const clearThenResolveAfterSignalAllowed = [
      "const { promise, resolve, reject } = Promise.withResolvers<string>();",
      'const timer = setTimeout(() => reject(new Error("timeout")), 60_000);',
      "await readySignal;",
      "clearTimeout(timer);",
      'resolve("ok");',
      "await promise;",
    ].join("\n");
    expect(scanText(clearThenResolveAfterSignalAllowed)).toEqual([]);

    const pushedIndependentParticipantAllowed = [
      "const { promise, resolve, reject } = Promise.withResolvers<string>();",
      'const timer = setTimeout(() => reject(new Error("timeout")), 60_000);',
      "const participants: Promise<string>[] = [promise];",
      'participants.push(Promise.resolve("pending"));',
      'expect(await Promise.race(participants)).toBe("pending");',
      'emitter.once("done", (v: string) => {',
      "  clearTimeout(timer);",
      "  resolve(v);",
      "});",
      "await promise;",
    ].join("\n");
    expect(scanText(pushedIndependentParticipantAllowed)).toEqual([]);

    const promiseRacePendingAssertionAllowed = [
      "const { promise, resolve, reject } = Promise.withResolvers<string>();",
      'const timer = setTimeout(() => reject(new Error("timeout")), 60_000);',
      'expect(await Promise.race([promise, Promise.resolve("pending")])).toBe("pending");',
      'emitter.once("done", (v: string) => {',
      "  clearTimeout(timer);",
      "  resolve(v);",
      "});",
      "await promise;",
    ].join("\n");
    expect(scanText(promiseRacePendingAssertionAllowed)).toEqual([]);

    const boxResolveEventAllowed = [
      "const { promise, resolve, reject } = Promise.withResolvers<void>();",
      'const box = { resolve, label: () => "ok" };',
      'const timer = setTimeout(() => reject(new Error("timeout")), 5000);',
      'emitter.once("done", () => {',
      "  clearTimeout(timer);",
      "  box.resolve();",
      "});",
      "await promise;",
    ].join("\n");
    expect(scanText(boxResolveEventAllowed)).toEqual([]);

    const realDeadlineAllowed = [
      "const { promise, resolve, reject } = Promise.withResolvers<string>();",
      'const timer = setTimeout(() => reject(new Error("timeout")), 5000);',
      'emitter.once("done", (v: string) => {',
      "  clearTimeout(timer);",
      "  resolve(v);",
      "});",
      "await promise;",
    ].join("\n");
    expect(scanText(realDeadlineAllowed)).toEqual([]);

    const realDeadlineNamedCallbackAllowed = [
      "const { promise, resolve, reject } = Promise.withResolvers<void>();",
      "const onTimeout = () => reject(new Error('timeout'));",
      "const onDone = () => { clearTimeout(timer); resolve(); };",
      "const timer = setTimeout(onTimeout, 5000);",
      'emitter.once("done", onDone);',
      "await promise;",
    ].join("\n");
    expect(scanText(realDeadlineNamedCallbackAllowed)).toEqual([]);
  });
});
