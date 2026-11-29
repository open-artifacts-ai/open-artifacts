// `oa-bus skill` and `oa-bus skill --check` (#2624): the skill alone, no login,
// daemon or harness wiring. Temp home, fake fetch, fake PATH; no network.
import { existsSync, mkdirSync, readFileSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { parse } from "../src/index.ts";
import { main } from "../src/main.ts";
import {
  codexSkillFile,
  codexSkillState,
  skillDir,
} from "../src/steps/skill.ts";
import { fakeCtx } from "./fake.ts";

const ORIGIN = "https://oa.example";
const world = (which: string[] = ["claude", "pi"]) =>
  fakeCtx({ which: (c: string) => which.includes(c) });
const file = (c: ReturnType<typeof world>) =>
  join(
    skillDir({ home: c.userHome }, "claude"),
    "open-artifacts-oa-test",
    "SKILL.md",
  );

describe("oa-bus skill", () => {
  it("parses", () => {
    expect(parse(["skill", "--check", "--instance", ORIGIN])).toMatchObject({
      cmd: "skill",
      check: true,
      hub: ORIGIN,
    });
    expect(() => parse(["skill", "--yes"])).toThrow(/does not apply/);
  });

  it("saves the skill with only an instance: no machine, no service, no exec", async () => {
    const c = world();
    expect(await main(["skill", "--instance", ORIGIN], () => c)).toBe(0);
    expect(existsSync(file(c))).toBe(true);
    expect(c.out().join("\n")).toMatch(/claude: skill saved at .*SKILL\.md/);
    expect(c.out().join("\n")).toMatch(/pi: skill saved at/);
    expect(existsSync(join(c.home, "machine.json"))).toBe(false);
    expect(c.exec).not.toHaveBeenCalled();
  });

  it("--check passes after, fails before with the fix, and writes nothing", async () => {
    const c = world();
    expect(
      await main(["skill", "--check", "--instance", ORIGIN], () => c),
    ).toBe(1);
    expect(c.err().join("\n")).toContain(
      `skill --instance ${ORIGIN} to save it`,
    );
    expect(existsSync(file(c))).toBe(false);
    await main(["skill", "--instance", ORIGIN], () => c);
    const d = world();
    Object.assign(d, { userHome: c.userHome, home: c.home });
    expect(
      await main(["skill", "--check", "--instance", ORIGIN], () => d),
    ).toBe(0);
    expect(d.out()).toHaveLength(2);
  });

  it("--check fails when the instance's skill can't be read, even with another instance's skill saved", async () => {
    const c = world(["claude"]);
    await main(["skill", "--instance", ORIGIN], () => c);
    const d = world(["claude"]);
    Object.assign(d, { userHome: c.userHome, home: c.home });
    d.fetch = vi.fn(async () => {
      throw new Error("down");
    }) as unknown as typeof fetch;
    expect(
      await main(["skill", "--check", "--instance", ORIGIN], () => d),
    ).toBe(1);
    expect(d.err().join("\n")).toContain(
      "Could not read this instance's skill",
    );
  });

  it("fails with the URL when the instance can't serve it", async () => {
    const c = world(["claude"]);
    c.fetch = vi.fn(async () => {
      throw new Error("down");
    }) as unknown as typeof fetch;
    expect(await main(["skill", "--instance", ORIGIN], () => c)).toBe(1);
    expect(c.err().join("\n")).toContain(`${ORIGIN}/skill.md?harness=claude`);
  });

  it("says so when no harness is found, and when no instance is known", async () => {
    const none = world([]);
    expect(await main(["skill", "--instance", ORIGIN], () => none)).toBe(1);
    expect(none.err().join("\n")).toContain(`${ORIGIN}/skill.md`);
    const noHub = world();
    expect(await main(["skill"], () => noHub)).toBe(1);
    expect(noHub.err().join("\n")).toContain("--instance <url>");
  });

  it("--json prints one result line", async () => {
    const c = world(["claude"]);
    await main(["skill", "--json", "--instance", ORIGIN], () => c);
    const r = JSON.parse(c.out()[0] as string);
    expect(r).toMatchObject({ ok: true, origin: ORIGIN });
    expect(r.harnesses.claude).toContain("SKILL.md");
  });

  it("--check flags a stale skill copy and exits 1; current copy exits 0", async () => {
    const serveVersion = (version: string) =>
      vi.fn(async (url: string | URL | Request) => {
        if (String(url).includes("/skill.md"))
          return new Response(
            `---\nname: open-artifacts-oa-test\nmetadata:\n  version: "${version}"\n---\n\n# skill\n`,
            {
              status: 200,
              headers: { "content-type": "text/markdown" },
            },
          );
        throw new Error("no network in tests");
      }) as unknown as typeof fetch;

    const c = world(["claude", "codex"]);
    c.fetch = serveVersion("1.0.0");
    expect(await main(["skill", "--instance", ORIGIN], () => c)).toBe(0);

    // Same version: exit 0 and unchanged output.
    const same = world(["claude", "codex"]);
    Object.assign(same, {
      userHome: c.userHome,
      home: c.home,
      fetch: serveVersion("1.0.0"),
    });
    expect(
      await main(["skill", "--check", "--instance", ORIGIN], () => same),
    ).toBe(0);
    expect(same.out()).toHaveLength(2);
    expect(same.err()).toEqual([]);

    // Newer live version: message on stderr and exit 1 for both file and Codex block.
    const stale = world(["claude", "codex"]);
    Object.assign(stale, {
      userHome: c.userHome,
      home: c.home,
      fetch: serveVersion("1.1.0"),
    });
    expect(
      await main(["skill", "--check", "--instance", ORIGIN], () => stale),
    ).toBe(1);
    const err = stale.err().join("\n");
    expect(err).toContain(
      `claude: skill at ~/.claude/skills/open-artifacts-oa-test/SKILL.md is 1.0.0, the instance has 1.1.0. Run ${stale.busCmd} skill to update it.`,
    );
    expect(err).toContain(
      `codex: skill at ~/.codex/AGENTS.md is 1.0.0, the instance has 1.1.0. Run ${stale.busCmd} skill to update it.`,
    );
  });

  it("--refresh rewrites only copies already saved, and adds none (#3203)", async () => {
    const serve = (version: string) =>
      vi.fn(async (url: string | URL | Request) => {
        if (String(url).includes("/skill.md"))
          return new Response(
            `---\nname: open-artifacts-oa-test\nmetadata:\n  version: "${version}"\n---\n\n# skill ${version}\n`,
            { status: 200, headers: { "content-type": "text/markdown" } },
          );
        throw new Error("no network in tests");
      }) as unknown as typeof fetch;
    const c = world(["claude"]);
    c.fetch = serve("1.0.0");
    expect(await main(["skill", "--instance", ORIGIN], () => c)).toBe(0);
    // pi is found now, but had no saved copy: --refresh must not add one.
    const r = world(["claude", "pi"]);
    Object.assign(r, {
      userHome: c.userHome,
      home: c.home,
      fetch: serve("1.1.0"),
    });
    expect(parse(["skill", "--refresh"])).toMatchObject({ refresh: true });
    expect(
      await main(["skill", "--refresh", "--instance", ORIGIN], () => r),
    ).toBe(0);
    expect(readFileSync(file(r), "utf8")).toContain("# skill 1.1.0");
    expect(
      existsSync(
        join(
          skillDir({ home: r.userHome }, "pi"),
          "open-artifacts-oa-test",
          "SKILL.md",
        ),
      ),
    ).toBe(false);
  });

  it("--check picks the requested instance's Codex skill file when two instances are saved", async () => {
    const ALPHA = "https://alpha.example";
    const BETA = "https://beta.example";
    const serve = (name: string, version: string) =>
      vi.fn(async (url: string | URL | Request) => {
        if (String(url).includes("/skill.md"))
          return new Response(
            `---\nname: ${name}\nmetadata:\n  version: "${version}"\n---\n\n# skill ${version}\n`,
            { status: 200, headers: { "content-type": "text/markdown" } },
          );
        throw new Error("no network in tests");
      }) as unknown as typeof fetch;
    const codex080 = () =>
      vi.fn(async () => ({
        code: 0,
        stdout: "codex-cli 0.80.0\n",
        stderr: "",
      }));

    const first = world(["codex"]);
    first.exec = codex080();
    first.fetch = serve("open-artifacts-alpha", "1.0.0");
    expect(await main(["skill", "--instance", ALPHA], () => first)).toBe(0);

    const second = world(["codex"]);
    Object.assign(second, {
      userHome: first.userHome,
      home: first.home,
      exec: codex080(),
      fetch: serve("open-artifacts-beta", "2.0.0"),
    });
    expect(await main(["skill", "--instance", BETA], () => second)).toBe(0);

    expect(
      existsSync(
        codexSkillFile({ home: first.userHome }, "open-artifacts-alpha"),
      ),
    ).toBe(true);
    expect(
      existsSync(
        codexSkillFile({ home: first.userHome }, "open-artifacts-beta"),
      ),
    ).toBe(true);

    const check = world(["codex"]);
    Object.assign(check, {
      userHome: first.userHome,
      home: first.home,
      exec: codex080(),
      fetch: serve("open-artifacts-beta", "2.0.0"),
    });
    expect(
      await main(["skill", "--check", "--instance", BETA], () => check),
    ).toBe(0);
    expect(check.err()).toEqual([]);
    const out = check.out().join("\n");
    expect(out).toContain(
      "codex: skill saved at ~/.codex/skills/open-artifacts-beta/SKILL.md",
    );
    expect(out).not.toContain("open-artifacts-alpha");
  });

  it("--refresh does not create a Codex skill for an instance when only another instance has one", async () => {
    const ALPHA = "https://alpha.example";
    const BETA = "https://beta.example";
    const serve = (name: string, version: string) =>
      vi.fn(async (url: string | URL | Request) => {
        if (String(url).includes("/skill.md"))
          return new Response(
            `---\nname: ${name}\nmetadata:\n  version: "${version}"\n---\n\n# skill ${version}\n`,
            { status: 200, headers: { "content-type": "text/markdown" } },
          );
        throw new Error("no network in tests");
      }) as unknown as typeof fetch;
    const codex080 = () =>
      vi.fn(async () => ({
        code: 0,
        stdout: "codex-cli 0.80.0\n",
        stderr: "",
      }));

    // Beta is saved on claude only, before ~/.codex exists.
    const beta = world(["claude"]);
    beta.fetch = serve("open-artifacts-beta", "1.0.0");
    expect(await main(["skill", "--instance", BETA], () => beta)).toBe(0);

    // Alpha is saved on both claude and codex.
    const alpha = world(["claude", "codex"]);
    Object.assign(alpha, {
      userHome: beta.userHome,
      home: beta.home,
      exec: codex080(),
      fetch: serve("open-artifacts-alpha", "1.0.0"),
    });
    expect(await main(["skill", "--instance", ALPHA], () => alpha)).toBe(0);
    expect(
      existsSync(
        codexSkillFile({ home: beta.userHome }, "open-artifacts-beta"),
      ),
    ).toBe(false);

    // Refreshing beta with codex present must update claude and leave codex without beta.
    const r = world(["claude", "codex"]);
    Object.assign(r, {
      userHome: beta.userHome,
      home: beta.home,
      exec: codex080(),
      fetch: serve("open-artifacts-beta", "2.0.0"),
    });
    expect(
      await main(["skill", "--refresh", "--instance", BETA], () => r),
    ).toBe(0);
    expect(
      readFileSync(
        join(
          skillDir({ home: r.userHome }, "claude"),
          "open-artifacts-beta",
          "SKILL.md",
        ),
        "utf8",
      ),
    ).toContain("# skill 2.0.0");
    expect(
      existsSync(codexSkillFile({ home: r.userHome }, "open-artifacts-beta")),
    ).toBe(false);
    expect(existsSync(skillDir({ home: r.userHome }, "codex"))).toBe(false);
  });

  it("saving a second instance as a Codex skill file keeps another instance's AGENTS.md block", async () => {
    const ALPHA = "https://alpha.example";
    const BETA = "https://beta.example";
    const serve = (name: string, version: string) =>
      vi.fn(async (url: string | URL | Request) => {
        if (String(url).includes("/skill.md"))
          return new Response(
            `---\nname: ${name}\nmetadata:\n  version: "${version}"\n---\n\n# skill ${version}\n`,
            { status: 200, headers: { "content-type": "text/markdown" } },
          );
        throw new Error("no network in tests");
      }) as unknown as typeof fetch;

    // Alpha saved with unreadable/old Codex version -> written as AGENTS.md block.
    const alpha = world(["codex"]);
    alpha.fetch = serve("open-artifacts-alpha", "1.0.0");
    expect(await main(["skill", "--instance", ALPHA], () => alpha)).toBe(0);
    const agentsPath = skillDir({ home: alpha.userHome }, "codex");
    expect(readFileSync(agentsPath, "utf8")).toContain(
      "name: open-artifacts-alpha",
    );

    // Beta saved with Codex 0.80.0 -> written as a skill file; alpha's block stays.
    const beta = world(["codex"]);
    Object.assign(beta, {
      userHome: alpha.userHome,
      home: alpha.home,
      exec: vi.fn(async () => ({
        code: 0,
        stdout: "codex-cli 0.80.0\n",
        stderr: "",
      })),
      fetch: serve("open-artifacts-beta", "2.0.0"),
    });
    expect(await main(["skill", "--instance", BETA], () => beta)).toBe(0);
    expect(
      existsSync(
        codexSkillFile({ home: alpha.userHome }, "open-artifacts-beta"),
      ),
    ).toBe(true);
    expect(readFileSync(agentsPath, "utf8")).toContain(
      "name: open-artifacts-alpha",
    );
    // Two instances, one copy each: doctor must not call it a double load.
    expect(codexSkillState({ home: alpha.userHome }).separate).toBe(true);
  });

  it("--refresh updates saved skills for a second instance even when no harness CLI is on PATH (#3248)", async () => {
    const ALPHA = "https://alpha.example";
    const BETA = "https://beta.example";
    const seenUrls: string[] = [];
    const serve = (name: string, version: string) =>
      vi.fn(async (url: string | URL | Request) => {
        const u = String(url);
        seenUrls.push(u);
        if (u.includes("/skill.md"))
          return new Response(
            `---\nname: ${name}\nmetadata:\n  version: "${version}"\n---\n\n# skill ${name} ${version}\n`,
            { status: 200, headers: { "content-type": "text/markdown" } },
          );
        throw new Error("no network in tests");
      }) as unknown as typeof fetch;

    const alpha = world(["claude", "pi"]);
    alpha.fetch = serve("open-artifacts-alpha", "1.0.0");
    expect(await main(["skill", "--instance", ALPHA], () => alpha)).toBe(0);

    const beta = world(["claude", "pi"]);
    Object.assign(beta, {
      userHome: alpha.userHome,
      home: alpha.home,
      fetch: serve("open-artifacts-beta", "1.0.0"),
    });
    expect(await main(["skill", "--instance", BETA], () => beta)).toBe(0);

    // Daemon under launchd/systemd: minimal PATH where `which` finds no harness.
    seenUrls.length = 0;
    const daemon = world([]);
    Object.assign(daemon, {
      userHome: alpha.userHome,
      home: alpha.home,
      fetch: serve("open-artifacts-beta", "2.0.0"),
    });
    expect(
      await main(["skill", "--refresh", "--instance", BETA], () => daemon),
    ).toBe(0);
    expect(daemon.err()).toEqual([]);

    // Beta's saved copies (claude + shared ~/.agents/skills once) refreshed; alpha untouched; no new harnesses added.
    expect(
      readFileSync(
        join(
          skillDir({ home: alpha.userHome }, "claude"),
          "open-artifacts-beta",
          "SKILL.md",
        ),
        "utf8",
      ),
    ).toContain("# skill open-artifacts-beta 2.0.0");
    expect(
      readFileSync(
        join(
          skillDir({ home: alpha.userHome }, "pi"),
          "open-artifacts-beta",
          "SKILL.md",
        ),
        "utf8",
      ),
    ).toContain("# skill open-artifacts-beta 2.0.0");
    expect(
      readFileSync(
        join(
          skillDir({ home: alpha.userHome }, "claude"),
          "open-artifacts-alpha",
          "SKILL.md",
        ),
        "utf8",
      ),
    ).toContain("# skill open-artifacts-alpha 1.0.0");
    expect(
      existsSync(
        join(
          skillDir({ home: alpha.userHome }, "opencode"),
          "open-artifacts-beta",
          "SKILL.md",
        ),
      ),
    ).toBe(false);
    // Bare /skill.md fetched once, and pi/omp shared folder refreshed once (not twice).
    expect(seenUrls.filter((u) => u === `${BETA}/skill.md`)).toHaveLength(1);
    expect(seenUrls.filter((u) => u.includes("harness=omp"))).toHaveLength(0);
    expect(seenUrls.filter((u) => u.includes("harness=pi"))).toHaveLength(1);
  });

  it("--refresh exits 0 when an added instance has no saved skill and no harness CLI is on PATH (#3248)", async () => {
    const BETA = "https://beta.example";
    const daemon = world([]);
    daemon.fetch = vi.fn(async (url: string | URL | Request) => {
      if (String(url).includes("/skill.md"))
        return new Response(
          `---\nname: open-artifacts-beta\nmetadata:\n  version: "1.0.0"\n---\n\n# skill\n`,
          { status: 200, headers: { "content-type": "text/markdown" } },
        );
      throw new Error("no network in tests");
    }) as unknown as typeof fetch;

    expect(
      await main(["skill", "--refresh", "--instance", BETA], () => daemon),
    ).toBe(0);
    expect(daemon.err()).toEqual([]);
  });

  it("--refresh with shared ~/.codex/skills -> ~/.agents/skills keeps main's Codex AGENTS.md block intact (#3248)", async () => {
    const ALPHA = "https://alpha.example";
    const BETA = "https://beta.example";
    const serve = (name: string, version: string) =>
      vi.fn(async (url: string | URL | Request) => {
        if (String(url).includes("/skill.md"))
          return new Response(
            `---\nname: ${name}\nmetadata:\n  version: "${version}"\n---\n\n# skill ${name} ${version}\n`,
            { status: 200, headers: { "content-type": "text/markdown" } },
          );
        throw new Error("no network in tests");
      }) as unknown as typeof fetch;

    // Beta is saved on pi before ~/.codex exists.
    const beta = world(["pi"]);
    beta.fetch = serve("open-artifacts-beta", "1.0.0");
    expect(await main(["skill", "--instance", BETA], () => beta)).toBe(0);

    // Alpha is saved on codex with ~/.codex/skills symlinked to ~/.agents/skills (so alpha lives in AGENTS.md).
    const shared = join(beta.userHome, ".agents", "skills");
    mkdirSync(join(beta.userHome, ".codex"), { recursive: true });
    symlinkSync(shared, join(beta.userHome, ".codex", "skills"));
    const alpha = world(["codex"]);
    Object.assign(alpha, {
      userHome: beta.userHome,
      home: beta.home,
      fetch: serve("open-artifacts-alpha", "1.0.0"),
    });
    expect(await main(["skill", "--instance", ALPHA], () => alpha)).toBe(0);

    const r = world(["codex", "pi"]);
    Object.assign(r, {
      userHome: beta.userHome,
      home: beta.home,
      fetch: serve("open-artifacts-beta", "2.0.0"),
    });
    expect(
      await main(["skill", "--refresh", "--instance", BETA], () => r),
    ).toBe(0);
    const agentsPath = skillDir({ home: beta.userHome }, "codex");
    expect(readFileSync(agentsPath, "utf8")).toContain(
      "name: open-artifacts-alpha",
    );
    expect(readFileSync(agentsPath, "utf8")).not.toContain(
      "name: open-artifacts-beta",
    );
    expect(
      readFileSync(join(shared, "open-artifacts-beta", "SKILL.md"), "utf8"),
    ).toContain("# skill open-artifacts-beta 2.0.0");
  });

  it("--refresh reports the underlying fetch error on stderr (#3248)", async () => {
    const BETA = "https://beta.example";
    const down = world(["claude"]);
    down.fetch = vi.fn(
      async () =>
        new Response("unavailable", {
          status: 503,
          statusText: "Service Unavailable",
        }),
    ) as unknown as typeof fetch;
    expect(
      await main(["skill", "--refresh", "--instance", BETA], () => down),
    ).toBe(1);
    expect(down.err().join("\n")).toContain("503 Service Unavailable");

    // Bare /skill.md works, harness-specific fetch fails: reason appears on stderr.
    const saved = world(["claude"]);
    saved.fetch = vi.fn(
      async () =>
        new Response(
          `---\nname: open-artifacts-beta\nmetadata:\n  version: "1.0.0"\n---\n\n# skill\n`,
          { status: 200, headers: { "content-type": "text/markdown" } },
        ),
    ) as unknown as typeof fetch;
    expect(await main(["skill", "--instance", BETA], () => saved)).toBe(0);

    const partial = world(["claude"]);
    Object.assign(partial, { userHome: saved.userHome, home: saved.home });
    partial.fetch = vi.fn(async (url: string | URL | Request) => {
      if (String(url).includes("harness=claude"))
        return new Response("boom", {
          status: 500,
          statusText: "Internal Server Error",
        });
      return new Response(
        `---\nname: open-artifacts-beta\nmetadata:\n  version: "2.0.0"\n---\n\n# skill\n`,
        { status: 200, headers: { "content-type": "text/markdown" } },
      );
    }) as unknown as typeof fetch;
    expect(
      await main(["skill", "--refresh", "--instance", BETA], () => partial),
    ).toBe(1);
    expect(partial.err().join("\n")).toContain("500 Internal Server Error");
  });

  it("--refresh deduplicates parent-directory symlinks into ~/.agents/skills and keeps the shared variant (#3248)", async () => {
    const BETA = "https://beta.example";
    const seenUrls: string[] = [];
    const serve = (version: string) =>
      vi.fn(async (url: string | URL | Request) => {
        const u = String(url);
        seenUrls.push(u);
        const h = new URL(u).searchParams.get("harness") ?? "none";
        if (u.includes("/skill.md"))
          return new Response(
            `---\nname: open-artifacts-beta\nmetadata:\n  version: "${version}"\n---\n\n# skill ${version} variant=${h}\n`,
            { status: 200, headers: { "content-type": "text/markdown" } },
          );
        throw new Error("no network in tests");
      }) as unknown as typeof fetch;

    // Save beta for pi, then point ~/.config/opencode/skills at ~/.agents/skills.
    const saved = world(["pi"]);
    saved.fetch = serve("1.0.0");
    expect(await main(["skill", "--instance", BETA], () => saved)).toBe(0);
    const sharedSkills = skillDir({ home: saved.userHome }, "pi");
    const opencodeSkills = skillDir({ home: saved.userHome }, "opencode");
    mkdirSync(join(opencodeSkills, ".."), { recursive: true });
    symlinkSync(sharedSkills, opencodeSkills);
    const piFile = join(sharedSkills, "open-artifacts-beta", "SKILL.md");

    for (const [label, detectedHarnesses, version, expectedHarness] of [
      ["pi detected, opencode absent", ["pi"], "2.0.0", "pi"],
      ["minimal PATH (none detected)", [], "2.1.0", "pi"],
      ["opencode detected, pi absent", ["opencode"], "2.2.0", "pi"],
      ["omp detected, pi absent", ["omp"], "2.3.0", "omp"],
    ] as const) {
      seenUrls.length = 0;
      const r = world([...detectedHarnesses]);
      Object.assign(r, {
        userHome: saved.userHome,
        home: saved.home,
        fetch: serve(version),
      });
      expect(
        await main(["skill", "--refresh", "--instance", BETA], () => r),
        label,
      ).toBe(0);
      expect(r.err(), label).toEqual([]);
      const harnessUrls = seenUrls.filter((u) => u.includes("?harness="));
      expect(harnessUrls, label).toEqual([
        `${BETA}/skill.md?harness=${expectedHarness}`,
      ]);
      const body = readFileSync(piFile, "utf8");
      expect(body, label).toContain(
        `# skill ${version} variant=${expectedHarness}`,
      );
      expect(body, label).not.toContain("variant=opencode");
    }
  });
});
