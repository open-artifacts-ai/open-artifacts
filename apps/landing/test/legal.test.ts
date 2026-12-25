import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// /privacy, /terms and /dpa, built. Google's OAuth verification checks these.
const page = (p: string) =>
  readFileSync(
    fileURLToPath(new URL(`../dist/${p}/index.html`, import.meta.url)),
    "utf8",
  );
const privacy = page("privacy");
const terms = page("terms");
const dpa = page("dpa");
const security =
  readFileSync(
    fileURLToPath(new URL("../dist/llms-full.txt", import.meta.url)),
    "utf8",
  )
    .split("# Security model\n")[1]
    ?.split("\n---\n")[0] ?? "";
const home = readFileSync(
  fileURLToPath(new URL("../dist/index.html", import.meta.url)),
  "utf8",
);

describe("legal pages", () => {
  it("the privacy policy has Google's Limited Use statement and names every scope", () => {
    expect(privacy).toContain(
      "use and transfer of information received from Google APIs to any other app will adhere to the",
    );
    expect(privacy).toContain(
      "https://developers.google.com/terms/api-services-user-data-policy",
    );
    expect(privacy).toContain("Limited Use requirements");
    for (const scope of [
      "openid",
      "email",
      "profile",
      "admin.directory.user.readonly",
      "admin.directory.group.readonly",
      "admin.directory.domain.readonly",
      "admin.reports.audit.readonly",
    ])
      expect(privacy).toContain(`<code>${scope}</code>`);
    expect(privacy).toMatch(/don.t use it to develop, improve or train AI/);
  });

  it("both pages say self-hosted instances are the operator's", () => {
    expect(privacy).toContain("Self-hosted instances aren");
    expect(terms).toContain("self-hosted");
  });

  it("the footer links all legal pages", () => {
    expect(home).toContain('href="/privacy/"');
    expect(home).toContain('href="/terms/"');
    expect(home).toContain('href="/dpa/"');
    expect(privacy).toContain('href="/dpa/"');
    expect(terms).toContain('href="/dpa/"');
    const pricingPath = fileURLToPath(
      new URL("../dist/pricing/index.html", import.meta.url),
    );
    if (existsSync(pricingPath)) {
      const pricing = readFileSync(pricingPath, "utf8");
      expect(pricing).toContain('<a href="/dpa/">Standard GDPR DPA</a>');
      expect(pricing).toContain('href="/dpa/"');
    } else {
      expect(home).toContain('<a href="/dpa/">Standard GDPR DPA</a>');
    }
  });

  it("is filled in: no TODOs, the entity, its contacts and the dates", () => {
    for (const html of [privacy, terms, dpa]) {
      expect(html).not.toContain("TODO");
      expect(html).toContain("Leo Urbina Consulting LLC");
      expect(html).toContain("mailto:privacy@open-artifacts.com");
      expect(html).toContain("mailto:security@open-artifacts.com");
      expect(html).toContain("mailto:hello@open-artifacts.com");
      expect(html).toMatch(/Last updated [A-Z][a-z]+ \d{1,2}, \d{4}/);
    }
    expect(terms).toContain("State of Delaware");
    expect(privacy).toMatch(/GDPR/);
  });

  it("publishes the Standard GDPR DPA with Annex III sub-processors", () => {
    expect(dpa).toContain("Data Processing Addendum");
    expect(dpa).toContain("Self-hosted instances are excluded.");
    expect(dpa).toContain("Module Two (Controller to Processor)");
    expect(dpa).toContain("2021/914");
    expect(dpa).toContain("UK International Data Transfer Addendum");
    expect(dpa).toContain("Swiss FADP");
    expect(dpa).toContain("CCPA Service Provider terms.");
    expect(dpa).toContain("no later than 72 hours");
    expect(dpa).toContain("30 days");
    expect(dpa).toContain("Annex I: Details of processing");
    expect(dpa).toContain(
      "Annex II: Technical and organizational security measures",
    );
    expect(dpa).toContain("Annex III: Authorized sub-processors");
    for (const sub of [
      "Cloudflare, Inc.",
      "OpenAI, LLC / OpenAI Ireland Ltd",
      "Anthropic, PBC",
      "Stripe, Inc.",
      "PostHog, Inc.",
      "Google LLC",
      "GPT-6 Luna",
      "GPT-6.1 Terra",
      "Claude Sonnet 5.5",
      "DeepSeek v4.1 Flash 1214",
    ])
      expect(dpa).toContain(sub);
    expect(dpa).not.toContain("&amp;amp;");
  });

  it("keeps privacy.md and security.md aligned on built-in AI ZDR, external MCP connectors, and telemetry", () => {
    expect(privacy).not.toContain(
      "The Service doesn't send your content to any AI model.",
    );
    expect(privacy).not.toContain(
      "The Service doesn&#39;t send your content to any AI model.",
    );
    expect(privacy).toContain("Built-in AI and connected external tools");
    expect(privacy).toContain("Zero Data Retention");
    for (const provider of [
      "Cloudflare",
      "OpenAI",
      "Anthropic",
      "GPT-6 Luna",
      "GPT-6.1 Terra",
      "Claude Sonnet 5.5",
      "DeepSeek v4.1 Flash 1214",
      "AI Gateway",
    ])
      expect(privacy).toContain(provider);
    expect(security).not.toContain("## No telemetry");
    expect(security).toContain("## Telemetry");
    expect(security).toContain("## Built-in AI and Zero Data Retention");
    expect(security).toContain("## External MCP connectors");
    expect(security).toContain("`ask_to_write`");
    expect(security).toContain("`$0`-overage");
    expect(security).toContain("Cloudflare Workers AI");
    expect(security).toContain("GPT-6 Luna");
    expect(security).toContain("GPT-6.1 Terra");
    expect(security).toContain("Claude Sonnet 5.5");
  });

  it("the privacy policy names PostHog and the setup events", () => {
    expect(privacy).toMatch(/<h3[^>]*>Setup events<\/h3>/);
    expect(privacy).toMatch(/<td>PostHog<\/td>\s*<td>Product analytics/);
    const setup = privacy.split("Setup events</h3>")[1]?.split("<h3")[0];
    for (const phrase of [
      "sign in to Desktop",
      "connect an agent",
      "connect Private Memory",
      "save a memory",
      "publish an artifact",
      "write a comment",
      "agent reply",
      "capped at one day",
      "Desktop download clicks",
      "prompt copies",
      "examples saved",
      "first comment hint",
      "attempts, retries, successes",
      "stage where a connection failed",
      "anonymous one-way id",
      "IP address",
      "error messages",
      "prompt or memory content",
      "No tracking script runs in your browser for these events",
      "Self-hosted instances send no setup events",
    ])
      expect(setup).toContain(phrase);
  });

  it("discloses cookieless website analytics and both browser opt-outs", () => {
    const website = privacy.match(
      /<strong>This website<\/strong> \(open-artifacts\.com\)[^<]+/,
    )?.[0];
    expect(website).toContain("sets no cookies");
    expect(website).toContain("cookieless PostHog analytics");
    expect(website).toContain("no browser storage or cross-site tracking");
    expect(website).toContain("Do Not Track (DNT)");
    expect(website).toContain("Global Privacy Control (GPC)");
    expect(privacy).not.toContain("has no analytics or tracking beacon");
  });

  it("uses no em dashes", () => {
    for (const html of [privacy, terms, dpa, security])
      expect(html).not.toContain("—");
  });
});
