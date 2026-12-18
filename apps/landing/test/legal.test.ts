import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// /privacy and /terms, built. Google's OAuth verification checks these.
const page = (p: string) =>
  readFileSync(
    fileURLToPath(new URL(`../dist/${p}/index.html`, import.meta.url)),
    "utf8",
  );
const privacy = page("privacy");
const terms = page("terms");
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

  it("the footer links both pages", () => {
    expect(home).toContain('href="/privacy/"');
    expect(home).toContain('href="/terms/"');
  });

  it("is filled in: no TODOs, the entity, its contacts and the dates", () => {
    for (const html of [privacy, terms]) {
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
    for (const html of [privacy, terms]) expect(html).not.toContain("—");
  });
});
