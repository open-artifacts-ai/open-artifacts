import { readdirSync, readFileSync } from "node:fs";
import { CONNECTOR_DOCS_URLS, CONNECTOR_REGISTRY } from "@oa/desktop-core";
import { describe, expect, it } from "vitest";

const site = "https://open-artifacts.com";
const dist = new URL("../dist/", import.meta.url);
const read = (file: string) => readFileSync(new URL(file, dist), "utf8");
const index = read("llms.txt");
const full = read("llms-full.txt");

describe("Feature guides", () => {
  const guides = [
    "asks-and-comments",
    "formats",
    "memory",
    "sharing",
    "assistant",
  ];

  it("keeps T3 Code pairing consistent in the bus guide and agent docs", () => {
    const md = read("docs/agent-bus.md");
    const t3Section = (guide: string) =>
      guide.split("## T3 Code\n")[1]?.split("\n## ")[0]?.trim();
    const section = t3Section(md);
    expect(section).toContain(
      "**Settings → Sharing & access** and click **+ Create link**",
    );
    expect(section).toContain("Do not click **Use in another app (MCP)**");
    expect(section).toContain("t3 auth pairing create");
    expect(section).toContain("**Sign-in code**");
    expect(section).toContain("**Full access**");
    expect(section).toContain("**Auto**");
    expect(section).toContain("**Read only**");
    const repoGuide = readFileSync(
      new URL("../../../docs/agent-bus.md", import.meta.url),
      "utf8",
    );
    expect(t3Section(repoGuide)).toEqual(section);
    expect(index).toContain(`${site}/docs/agent-bus.md#t3-code`);
    expect(read("docs/agent-bus/index.html")).toContain('id="t3-code"');
    expect(read("docs/connect-agents/index.html")).toContain(
      "/docs/agent-bus/#t3-code",
    );
    expect(full).toContain(md);
  });

  it.each(guides)("builds %s and its Markdown mirror", (slug) => {
    const html = read(`docs/${slug}/index.html`);
    const md = read(`docs/${slug}.md`);
    expect(html).toContain(`href="/docs/${slug}/" aria-current="page"`);
    expect(html).toContain(`href="/docs/${slug}.md"`);
    expect(md).toMatch(/^# /);
    expect(md).not.toContain("<!--");
    expect(index).toContain(`](${site}/docs/${slug}.md)`);
    expect(full).toContain(md);
  });

  it("puts the guides between connection and reference docs in both indexes", () => {
    const slugs = ["agent-bus", ...guides, "mcp-tools"];
    const links = index.split("## Docs\n")[1] ?? "";
    const offsets = slugs.map((slug) => links.indexOf(`/docs/${slug}.md)`));
    expect(offsets).not.toContain(-1);
    expect(offsets).toEqual([...offsets].sort((a, b) => a - b));
    expect(full).toContain(
      slugs.map((slug) => read(`docs/${slug}.md`)).join("\n---\n\n"),
    );
  });
});

describe("Manual agent connections (#4186)", () => {
  const guide = read("docs/connect-agents.md");
  const bus = read("docs/agent-bus.md");
  it.each([
    [
      "kimi-work",
      "Kimi Work",
      "runtime/kimi-code/home/mcp.json",
      "~/Library/Application Support/kimi-desktop/daimon-share/daimon/skills/<name>/SKILL.md",
      { url: "https://artifacts.example.com/mcp", auth: "oauth" },
    ],
    [
      "kimi-code",
      "Kimi Code",
      "~/.kimi-code/mcp.json",
      "~/.kimi-code/skills/<name>/SKILL.md",
      { url: "https://artifacts.example.com/mcp" },
    ],
    [
      "gemini-cli",
      "Gemini CLI",
      "~/.gemini/settings.json",
      "~/.gemini/skills/<name>/SKILL.md",
      { httpUrl: "https://artifacts.example.com/mcp" },
    ],
  ] as const)(
    "builds %s with workspace and local bus verification",
    (slug, name, config, skill, server) => {
      const path = `docs/connectors/${slug}`;
      const md = read(`${path}.md`);
      expect(read(`${path}/index.html`)).toContain(`<h1>${name}</h1>`);
      for (const source of [guide, bus, index])
        expect(source).toContain(`${site}/${path}.md`);
      expect(full).toContain(md);
      expect(md).toContain(config);
      expect(md).toContain(skill);
      expect(
        JSON.parse(md.split("```json\n")[1]?.split("\n```")[0] ?? ""),
      ).toEqual({ mcpServers: { "open-artifacts": server } });
      for (const term of [
        "oa_bus",
        "oa-bus skill --check",
        "self",
        "follow",
        "idle",
        "A follow skips your own comments",
        "list_comments",
      ])
        expect(md).toContain(term);
    },
  );

  it("explains Orca host, worktree and pod boundaries and manual editor setup", () => {
    for (const term of [
      "orca.dev/docs/model/worktrees",
      "itsorca.dev",
      "orca-desktop.com",
      "oa-bus status --instances",
      "oa-bus use",
      "primary checkout",
      "registry",
      "second clone",
      "container pods",
    ])
      expect(bus).toContain(term);
    for (const name of [
      "Windsurf",
      "Cursor",
      "Cline",
      "Roo Code",
      "Goose",
      "Amp",
      "Zed",
    ])
      expect(guide).toContain(`[${name}]`);
  });
});

describe("Desktop docs links", () => {
  const guide = read("docs/connect-agents.md");
  it.each(Object.entries(CONNECTOR_DOCS_URLS))(
    "builds the URL Desktop opens for %s and its Markdown mirror",
    (id, url) => {
      const { pathname, origin } = new URL(url);
      expect(origin).toBe(site);
      expect(pathname).toBe(`/docs/connectors/${id}`);
      const html = read(`.${pathname}/index.html`);
      const md = read(`.${pathname}.md`);
      const app = CONNECTOR_REGISTRY.find((item) => item.id === id);
      expect(html).toContain(`<h1>${app?.displayName}</h1>`);
      expect(html).toContain(`href="${pathname}/" aria-current="page"`);
      expect(html).toContain(`href="${pathname}.md"`);
      expect(md).toContain("## Manual setup");
      expect(md).toContain("## Verify publishing and comments");
      const lead = md.split("\n## ")[0];
      expect(lead).toContain(
        app?.supportsOneClick ? "Open Artifacts Desktop" : "/mcp",
      );
      expect(guide).toContain(`](${url}.md)`);
      expect(index).toContain(`](${url}.md)`);
      expect(full).toContain(md);
    },
  );

  it("starts with Desktop and Hosted before self-hosting in both indexes", () => {
    const html = read("docs/get-started/index.html");
    const nav = html.match(/<nav class="docs-nav".*?<\/nav>/s)?.[0] ?? "";
    const links = [...nav.matchAll(/href="\/docs\/([^"]+)\/"/g)].map(
      (m) => m[1],
    );
    expect(links.slice(0, 3)).toEqual(["get-started", "desktop", "hosted"]);
    expect(links.indexOf("setup")).toBeGreaterThan(links.indexOf("hosted"));
    expect(index.split("## Docs\n")[1]?.trimStart()).toMatch(
      /^- \[Get started\]\(https:\/\/open-artifacts\.com\/docs\/get-started\.md\)/,
    );
    expect(full).toContain(read("docs/get-started.md"));
    expect(full).toContain(read("docs/desktop.md"));
    expect(full).not.toMatch(/invite-only|waitlist|private beta/i);
  });

  it.each(["connect-agents", "claude-and-chatgpt"])(
    "puts Desktop before manual page and Memory connections in %s",
    (id) => {
      const md = read(`docs/${id}.md`);
      expect(md.split("\n## ")[0]).toContain("`oa-bus` machine proxy");
      expect(md).toContain("https://artifacts.example.com/mcp");
      expect(md).toContain("https://artifacts.example.com/memory/mcp");
    },
  );

  it("keeps local docs links, fragments and Markdown links usable", () => {
    const files = readdirSync(new URL("docs/", dist), {
      recursive: true,
      encoding: "utf8",
    });
    for (const file of files.filter((name) => name.endsWith(".html"))) {
      const html = read(`docs/${file}`);
      for (const [, href] of html.matchAll(/<a [^>]*href="([^"]+)"/g)) {
        const url = new URL(href, `${site}/docs/${file}`);
        if (url.origin !== site) continue;
        const path = url.pathname.endsWith("/")
          ? `${url.pathname}index.html`
          : url.pathname;
        const target = read(`.${path}`);
        if (url.hash)
          expect(target, `${file}: ${href}`).toContain(
            `id="${url.hash.slice(1)}"`,
          );
      }
    }
    expect(full).not.toContain("](/docs/");
  });
});

describe("Landing and docs refresh (#1457)", () => {
  const html = (slug: string) => read(`docs/${slug}/index.html`);

  it.each([
    [
      "assistant",
      [
        "Ask a question, draft a page or connect a personal tool.",
        "## Start in the Library",
        "If you see **Open Assistant**",
        "check **Who is notified** before posting",
        "A workspace limit can pause requests even with a positive balance.",
        "**Approve once** applies only to the displayed request.",
        "## Connect personal tools (Connectors)",
      ],
    ],
    [
      "connectors/kimi-code",
      [
        "[Connect your workspace](#manual-setup) to publish pages. [Add the bus](#add-the-bus-and-skill) if you also want comment notices. An idle terminal waits for your next prompt.",
      ],
    ],
    [
      "desktop",
      [
        "Using the `kimi` command? [Set up Kimi Code manually](https://open-artifacts.com/docs/connectors/kimi-code.md). The [Kimi Work desktop app](https://open-artifacts.com/docs/connectors/kimi-work.md) has separate settings.",
      ],
    ],
    [
      "formats",
      [
        "## Edit a slide",
        "switch to **Editing**. Select a thumbnail",
        "**Discard** drops the failed change.",
      ],
    ],
    [
      "get-started",
      [
        "Already have a workspace? [Connect Kimi Code in your terminal](https://open-artifacts.com/docs/connectors/kimi-code.md) and continue at step 4, or [start in the Library](https://open-artifacts.com/docs/assistant.md#start-in-the-library) if your workspace offers Assistant.",
      ],
    ],
    [
      "mcp-tools",
      [
        "Choose **Approve with passkey** or **Decline**. Enter connector secrets only in the browser handoff.",
      ],
    ],
    [
      "setup",
      [
        "# Self-host Open Artifacts",
        "Set up a workspace on your own account and domain.",
      ],
    ],
  ])("publishes the approved %s copy", (slug, lines) => {
    const md = read(`docs/${slug}.md`);
    for (const line of lines) expect(md).toContain(line);
    expect(full).toContain(md);
  });

  it.each([
    ["formats", "edit-a-slide"],
    ["assistant", "start-in-the-library"],
    ["connectors/kimi-code", "manual-setup"],
    ["connectors/kimi-code", "add-the-bus-and-skill"],
  ])("keeps the anchor %s#%s", (slug, anchor) => {
    expect(html(slug)).toContain(`id="${anchor}"`);
  });
});
