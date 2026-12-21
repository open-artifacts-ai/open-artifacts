import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildHubConfig,
  type DocSource,
  fillBody,
  planDocs,
  readDocs,
  rewriteDocLinks,
  SLUG_RE,
  slugFromFile,
  splitFrontmatter,
  toHubPage,
} from "./docs.ts";
import {
  ApiError,
  type Client,
  publishDoc,
  publishPlan,
  writeHubPage,
} from "./publish.ts";

// The real docs pages: the sync's whole point is that these files are what the
// docs site serves, so the tests read them instead of a fixture.
const realPlan = () => planDocs();

afterEach(() => {
  vi.restoreAllMocks();
});

describe("docs pages in git", () => {
  it("turns every page into a Hub page", async () => {
    const plan = await realPlan();
    expect(plan.docs.length).toBeGreaterThanOrEqual(11);
    for (const doc of plan.docs) {
      expect(SLUG_RE.test(doc.slug), doc.slug).toBe(true);
      expect(doc.title).not.toBe("");
      expect(doc.summary).not.toBe("");
      expect(doc.section).not.toBe("");
      expect(Number.isFinite(doc.order)).toBe(true);
      expect(doc.markdown.endsWith("\n")).toBe(true);
      expect(doc.markdown.startsWith("---")).toBe(false);
    }
    // Sorted by order, then slug: the sidebar is stable between runs.
    const orders = plan.docs.map((d) => d.order);
    expect(orders).toEqual([...orders].sort((a, b) => a - b));
  });

  it("resolves all four placeholder families", async () => {
    const plan = await realPlan();
    const bySlug = new Map(plan.docs.map((d) => [d.slug, d.markdown]));
    for (const [slug, markdown] of bySlug) {
      expect(markdown, `${slug} still has a placeholder`).not.toMatch(
        /\{(?:LIMIT_[A-Z0-9_]+|PLAN_WARNINGS_TABLE|REPO_URL|LATEST_RELEASE_API)\}/,
      );
    }
    const setup = bySlug.get("setup") ?? "";
    expect(setup).toContain("https://github.com/");
    expect(setup).toContain("https://api.github.com/repos/");
    expect(setup).toContain("releases/latest");
    // {PLAN_WARNINGS_TABLE} is a Markdown table, not a placeholder name.
    expect(setup).toMatch(/\| Code \| Message \|/);
    // {LIMIT_*} values are the docs' human sizes, not raw bytes.
    const limits = bySlug.get("mcp-tools") ?? "";
    expect(limits).not.toMatch(/\{LIMIT_/);
    expect(limits).toMatch(/\b\d+(?:\.\d+)? (?:KB|MB)\b/);
  });

  it("points internal links at the docs site", async () => {
    const plan = await realPlan();
    for (const doc of plan.docs) {
      expect(doc.markdown, doc.slug).not.toContain("](/docs/");
      expect(doc.markdown, doc.slug).not.toContain(
        "https://open-artifacts.com/docs/",
      );
    }
    const upgrade = plan.docs.find((d) => d.slug === "upgrade");
    expect(upgrade?.markdown).toContain("](/setup/)");
  });

  it("never pins a page: the sync publishes the newest version (#3313)", async () => {
    const plan = await realPlan();
    for (const page of plan.pages) {
      expect(page, page.title).not.toHaveProperty("pinnedVersion");
      // Offline, the version is not known yet; publishing adds it.
      expect(page, page.title).not.toHaveProperty("artifactVersion");
    }
  });

  it("matches the Hub pages schema", async () => {
    const plan = await realPlan();
    expect(plan.pages).toHaveLength(plan.docs.length);
    for (const [i, page] of plan.pages.entries()) {
      const doc = plan.docs[i] as DocSource;
      expect(page).toEqual({
        artifactId: "",
        title: doc.title,
        summary: doc.summary,
        section: doc.section,
        order: doc.order,
        status: "published",
      });
      // The doc id is the slug, so it must fit DataNameSchema.
      expect(page.title).not.toBe("");
    }
    expect(new Set(plan.docs.map((d) => d.slug)).size).toBe(plan.docs.length);
  });

  it("groups the sidebar in reading order", async () => {
    const plan = await realPlan();
    expect(plan.config.kind).toBe("docs");
    expect(plan.config.nav.map((g) => g.section)).toEqual([
      "Getting started",
      "Connectors",
      "Guides",
      "Reference",
      "Security",
      "Self-hosting",
    ]);
    const all = plan.config.nav.flatMap((g) => g.items.map((i) => i.slug));
    expect(all.sort()).toEqual(plan.docs.map((d) => d.slug).sort());
    // Reading order inside a group follows `order`.
    expect(plan.config.nav[0]?.items[0]?.slug).toBe("get-started");
    expect(plan.config.nav.at(-1)?.items[0]?.slug).toBe("setup");
    const connectors = plan.config.nav[1]?.items ?? [];
    expect(connectors.length).toBeGreaterThan(0);
    const guide = plan.docs.find((d) => d.slug === "connect-agents");
    for (const { slug } of connectors) {
      expect(guide?.markdown).toContain(`](/${slug}/)`);
    }
    const guides = plan.config.nav.find((group) => group.section === "Guides");
    expect(guides?.items.map((item) => item.slug)).toEqual([
      "asks-and-comments",
      "formats",
      "memory",
      "sharing",
      "assistant",
    ]);
  });

  it("plans the same thing twice", async () => {
    expect(await realPlan()).toEqual(await realPlan());
  });

  it("never touches the network while planning", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    await realPlan();
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe("readDocs", () => {
  it("keeps the frontmatter out of the body", async () => {
    const docs = await readDocs();
    expect(docs.every((d) => !d.markdown.includes("description:"))).toBe(true);
  });
});

describe("splitFrontmatter", () => {
  const ok = "---\ntitle: T\ndescription: D\norder: 3\n---\nBody\n";

  it("reads title, description, order and an optional section", () => {
    const { meta, body } = splitFrontmatter(ok, "x.md");
    expect(meta).toEqual({ title: "T", description: "D", order: 3 });
    expect(body).toBe("Body\n");
    expect(
      splitFrontmatter(
        "---\ntitle: T\ndescription: D\norder: 3\nsection: Help\n---\nB",
        "x.md",
      ).meta.section,
    ).toBe("Help");
  });

  it("fails loudly instead of publishing a broken page", () => {
    expect(() => splitFrontmatter("no frontmatter", "a.md")).toThrow(
      /a\.md: no frontmatter/,
    );
    expect(() =>
      splitFrontmatter("---\ndescription: D\norder: 1\n---\nB", "b.md"),
    ).toThrow(/b\.md: frontmatter needs a title/);
    expect(() =>
      splitFrontmatter("---\ntitle: T\norder: 1\n---\nB", "c.md"),
    ).toThrow(/c\.md: frontmatter needs a description/);
    expect(() =>
      splitFrontmatter(
        "---\ntitle: T\ndescription: D\norder: x\n---\nB",
        "d.md",
      ),
    ).toThrow(/d\.md: frontmatter needs a numeric order/);
    expect(() =>
      splitFrontmatter(
        "---\ntitle: T\ndescription: D\norder: 1\nsection: 2\n---\nB",
        "e.md",
      ),
    ).toThrow(/e\.md: section must be a string/);
  });
});

describe("rewriteDocLinks", () => {
  it("turns the landing route into the docs route", () => {
    expect(rewriteDocLinks("[a](/docs/setup/)")).toBe("[a](/setup/)");
    expect(rewriteDocLinks("[a](/docs/setup/#install)")).toBe(
      "[a](/setup/#install)",
    );
    expect(rewriteDocLinks("[a](/docs/setup.md)")).toBe("[a](/setup.md)");
    expect(rewriteDocLinks("[a](/docs/)")).toBe("[a](/)");
    expect(rewriteDocLinks("[a](/download/)")).toBe(
      "[a](https://open-artifacts.com/download/)",
    );
  });

  it("moves absolute landing docs links to the docs host", () => {
    expect(
      rewriteDocLinks("see https://open-artifacts.com/docs/setup/ now"),
    ).toBe("see https://docs.open-artifacts.com/setup/ now");
  });

  it("uses the same flat connector slug for the page and its links", () => {
    expect(slugFromFile("connectors/codex.md")).toBe("connectors-codex");
    expect(slugFromFile("connectors\\codex.md")).toBe("connectors-codex");
    expect(rewriteDocLinks("[a](/docs/connectors/codex/#manual-setup)")).toBe(
      "[a](/connectors-codex/#manual-setup)",
    );
    expect(
      rewriteDocLinks("https://open-artifacts.com/docs/connectors/codex.md"),
    ).toBe("https://docs.open-artifacts.com/connectors-codex.md");
  });

  it("leaves other links alone", () => {
    const body = "[gh](https://github.com/x) [api](/api/v1) /docs-other";
    expect(rewriteDocLinks(body)).toBe(body);
  });
});

describe("fillBody", () => {
  it("fills and refuses to leave a placeholder behind", () => {
    expect(fillBody("a {REPO_URL} b", { "{REPO_URL}": "u" })).toBe("a u b");
    expect(() => fillBody("a {LIMIT_INLINE} b", {}, "x.md")).toThrow(
      /x\.md: unresolved placeholder \{LIMIT_INLINE\}/,
    );
  });
});

describe("slugs", () => {
  it("strip the extension and reject nested paths", () => {
    expect(slugFromFile("setup.md")).toBe("setup");
    expect(SLUG_RE.test("self-hosting-costs")).toBe(true);
    expect(SLUG_RE.test("a/b")).toBe(false);
  });
});

describe("toHubPage and buildHubConfig", () => {
  const doc = (slug: string, section: string, order: number): DocSource => ({
    slug,
    title: slug.toUpperCase(),
    summary: `${slug} summary`,
    order,
    section,
    markdown: "x\n",
    file: `${slug}.md`,
  });

  it("carries the artifact id through", () => {
    expect(
      toHubPage(doc("a", "Reference", 2), "CkyAe3uSYRnYthKz"),
    ).toMatchObject({ artifactId: "CkyAe3uSYRnYthKz", status: "published" });
  });

  it("puts unknown sections after the known ones", () => {
    const config = buildHubConfig([
      doc("x", "Zebra", 1),
      doc("y", "Getting started", 2),
    ]);
    expect(config.nav.map((g) => g.section)).toEqual([
      "Getting started",
      "Zebra",
    ]);
  });

  it("keeps optional config fields out when unset", () => {
    const config = buildHubConfig([doc("a", "Reference", 1)]);
    expect("homeSlug" in config).toBe(false);
    expect("llmsSummary" in config).toBe(false);
  });
});

/** A fake fetch that records calls and answers like the REST API. */
function fakeApi(answer?: (url: string) => Response) {
  const calls: Array<{
    url: string;
    method: string;
    headers: Record<string, string>;
    body: unknown;
  }> = [];
  let n = 0;
  const fetchLike: Client["fetch"] = async (input, init) => {
    const headers = (init?.headers ?? {}) as Record<string, string>;
    calls.push({
      url: input,
      method: init?.method ?? "GET",
      headers,
      body: init?.body ? JSON.parse(String(init.body)) : undefined,
    });
    if (answer) return answer(input);
    n += 1;
    return new Response(
      JSON.stringify({
        id: `A${String(n).padStart(15, "0")}`,
        version: n,
        url: `https://app.test/a/A${n}`,
      }),
      { status: 201, headers: { "content-type": "application/json" } },
    );
  };
  return { calls, fetchLike };
}

describe("publish", () => {
  const client = (fetchLike: Client["fetch"]): Client => ({
    apiUrl: "https://app.test/",
    token: "t0ken",
    fetch: fetchLike,
  });

  it("publishes a page as a public Markdown artifact", async () => {
    const api = fakeApi();
    const out = await publishDoc(client(api.fetchLike), {
      slug: "setup",
      title: "Set up",
      summary: "How",
      markdown: "# body\n",
    });
    expect(out).toEqual({
      slug: "setup",
      artifactId: "A000000000000001",
      version: 1,
      url: "https://app.test/a/A1",
      updated: false,
    });
    const call = api.calls[0];
    expect(call?.url).toBe("https://app.test/api/v1/artifacts");
    expect(call?.method).toBe("POST");
    expect(call?.headers.authorization).toBe("Bearer t0ken");
    expect(call?.body).toMatchObject({
      title: "Set up",
      description: "How",
      format: "markdown",
      content: "# body\n",
      visibility: "public",
    });
  });

  it("versions an existing page instead of creating another", async () => {
    const api = fakeApi();
    await publishDoc(
      client(api.fetchLike),
      { slug: "setup", title: "Set up", summary: "How", markdown: "x\n" },
      "CkyAe3uSYRnYthKz",
    );
    expect(api.calls[0]?.url).toBe(
      "https://app.test/api/v1/artifacts/CkyAe3uSYRnYthKz/versions",
    );
  });

  it("writes a Hub page document under its slug", async () => {
    const api = fakeApi(() => new Response("{}", { status: 200 }));
    await writeHubPage(client(api.fetchLike), "hub1", "self-hosting-costs", {
      artifactId: "A1",
      title: "Costs",
      summary: "S",
      section: "Getting started",
      order: 7,
      status: "published",
    });
    const call = api.calls[0];
    expect(call?.url).toBe(
      "https://app.test/api/v1/artifacts/hub1/data/pages/self-hosting-costs",
    );
    expect(call?.method).toBe("PUT");
    expect(call?.body).toMatchObject({ artifactId: "A1", order: 7 });
  });

  it("publishes every page, then the Hub pages and config", async () => {
    const plan = await realPlan();
    const api = fakeApi((url) =>
      url.includes("/data/")
        ? new Response("{}", { status: 200 })
        : new Response(
            JSON.stringify({ id: "A000000000000001", version: 1, url: "u" }),
            { status: 201 },
          ),
    );
    const report = await publishPlan(client(api.fetchLike), plan, {
      hubId: "hub1",
    });
    expect(report.docs).toHaveLength(plan.docs.length);
    expect(report.hubPages).toEqual(plan.docs.map((d) => d.slug));
    const urls = api.calls.map((c) => c.url);
    // Artifacts first, then data writes: a page doc never names an id that
    // failed to publish.
    const firstData = urls.findIndex((u) => u.includes("/data/"));
    expect(firstData).toBe(plan.docs.length);
    expect(urls.slice(firstData)).toEqual([
      ...plan.docs.map(
        (d) => `https://app.test/api/v1/artifacts/hub1/data/pages/${d.slug}`,
      ),
      "https://app.test/api/v1/artifacts/hub1/data/config/site",
    ]);
    // The page doc the sync writes carries the version it just published, so
    // the CMS can say where a pin stands (#3313).
    const firstPage = api.calls.find((c) => c.url.includes("/data/pages/"))
      ?.body as { artifactVersion?: number };
    expect(firstPage.artifactVersion).toBe(1);
    const config = api.calls.at(-1)?.body as { kind: string; nav: unknown[] };
    expect(config.kind).toBe("docs");
    expect(config.nav).toEqual(plan.config.nav);
  });

  it("stops on a refused publish and reports the server's answer", async () => {
    const api = fakeApi(
      () =>
        new Response(JSON.stringify({ error: "forbidden", code: "nope" }), {
          status: 403,
        }),
    );
    const err = await publishDoc(client(api.fetchLike), {
      slug: "setup",
      title: "Set up",
      summary: "How",
      markdown: "x\n",
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).status).toBe(403);
    expect((err as ApiError).message).toContain("nope");
  });
});
