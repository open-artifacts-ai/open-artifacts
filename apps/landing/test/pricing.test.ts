import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { money, perMonth, priceStrings } from "../src/lib/pricing";

const index = readFileSync(
  fileURLToPath(new URL("../dist/index.html", import.meta.url)),
  "utf8",
);
const pricing = index.slice(
  index.indexOf('id="pricing"'),
  index.indexOf("</section>", index.indexOf('id="pricing"')),
);

describe("pricing", () => {
  it("has the four columns, each with a button", () => {
    const head = pricing.slice(
      pricing.indexOf("<thead"),
      pricing.indexOf("</thead>"),
    );
    for (const name of ["Solo", "Team", "Business", "Self-host"])
      expect(head).toContain(`<span class="pn">${name}</span>`);
    expect(head.match(/<a class="btn[^"]*" href="[^"]+">/g)).toHaveLength(4);
    expect(head.match(/>Sign up<\/a>/g)).toHaveLength(2);
    const signupOrigin =
      process.env.HOSTED_SIGNUP_URL?.trim() ||
      "https://signup.open-artifacts.app";
    expect(head).toContain(
      `href="${new URL("/contact", signupOrigin).href}">Contact us</a>`,
    );
    expect(head).not.toContain("Start free");
    expect(head).toMatch(/href="#self-host">Self-host it<\/a>/);
  });

  it("offers immediate hosted signup", () => {
    expect(pricing).toContain(
      "Sign up with Google to get your own hosted instance right away.",
    );
    expect(pricing).not.toMatch(/invite-only|waitlist/i);
  });

  it("opens on Yearly: the per-month figure, with the monthly price one click away", () => {
    const amounts = [
      ...pricing.matchAll(/<b data-m="([^"]+)" data-y="([^"]+)">([^<]+)<\/b>/g),
    ].map((m) => [m[1], m[2], m[3]]);
    expect(amounts).toEqual([
      ["$5", "$4.16", "$4.16"],
      ["$10", "$8.33", "$8.33"],
      ["$25", "$20.83", "$20.83"],
    ]);
    expect(pricing).toContain("<b>Free</b>");
  });

  it("says per creator, and what is billed yearly, under each price", () => {
    expect(pricing).toContain("<small>a month</small>");
    expect(pricing.match(/<small>per creator a month<\/small>/g)).toHaveLength(
      2,
    );
    expect(pricing).toContain(
      'data-m="Billed monthly" data-y="$50 billed yearly">$50 billed yearly</i>',
    );
    expect(pricing).toContain(
      'data-m="Billed monthly" data-y="$100 per creator, billed yearly">$100 per creator, billed yearly</i>',
    );
    expect(pricing).toContain(
      'data-m="Billed monthly" data-y="$250 per creator, billed yearly">$250 per creator, billed yearly</i>',
    );
    expect(pricing).toContain('<i class="bill">Open source, MIT</i>');
  });

  it("keeps the strings in one place: the yearly total over twelve, rounded down to the cent", () => {
    expect(perMonth(10)).toBe(0.83);
    expect(perMonth(50)).toBe(4.16);
    expect(perMonth(100)).toBe(8.33);
    expect(perMonth(250)).toBe(20.83);
    expect(money(10)).toBe("$10");
    expect(money(0.83)).toBe("$0.83");
    expect(
      priceStrings({ monthly: 10, yearly: 100, perCreator: true }),
    ).toEqual({
      price: { m: "$10", y: "$8.33" },
      bill: { m: "Billed monthly", y: "$100 per creator, billed yearly" },
      unit: "per creator a month",
    });
  });

  it("has the Monthly / Yearly toggle with real, pressed buttons, Yearly pressed", () => {
    expect(pricing).toMatch(
      /<button[^>]*data-p="m"[^>]*aria-pressed="false"[^>]*>Monthly<\/button>/,
    );
    expect(pricing).toMatch(
      /<button[^>]*data-p="y"[^>]*aria-pressed="true"[^>]*>Yearly/,
    );
    expect(pricing).toContain("2 months free");
  });

  it("keeps the note under the table and the free-viewers line", () => {
    expect(pricing).toContain("Viewers and sharing are free on every plan.");
    expect(pricing).toContain(
      "Solo is per account; Team and Business are per creator.",
    );
    expect(pricing).toContain(
      "A creator is someone who publishes or edits; viewers and commenters are free.",
    );
  });

  it("has the ask and decision rows, and the renamed comments row", () => {
    const row = (label: string) => {
      const at = pricing.indexOf(`<th scope="row">${label}</th>`);
      expect(at, label).toBeGreaterThan(-1);
      return [
        ...pricing
          .slice(at, pricing.indexOf("</tr>", at))
          .matchAll(/<td[^>]*>([\s\S]*?)<\/td>/g),
      ].map((m) =>
        m[1]
          .replace(/<span class="sr-only">[\s\S]*?<\/span>/, "")
          .replace(/<[^>]+>/g, ""),
      );
    };
    expect(row("Comments and @-mentions")).toEqual(["✓", "✓", "✓", "✓"]);
    expect(row("Asks: your agent asks, you pick")).toEqual([
      "✓",
      "✓",
      "✓",
      "✓",
    ]);
    expect(row("Decisions kept on every page")).toEqual(["✓", "✓", "✓", "✓"]);
    expect(row("Teammates decide and weigh in")).toEqual(["–", "✓", "✓", "✓"]);
    expect(pricing).not.toContain("Comments, @-mentions and asks");
  });

  it("keeps the trial wording in the footnote", () => {
    expect(pricing).toContain(
      "Solo is free for 30 days, no card. Team starts with a 30-day trial when you invite someone.",
    );
    expect(pricing).not.toContain("private beta");
  });

  it("shows Soon where a feature is not there yet, in the table's own styles", () => {
    const row = (label: string) => {
      const at = pricing.indexOf(`<th scope="row">${label}</th>`);
      return pricing.slice(at, pricing.indexOf("</tr>", at));
    };
    const cells = (label: string) =>
      [...row(label).matchAll(/<td[^>]*>([\s\S]*?)<\/td>/g)].map((m) =>
        m[1]
          .replace(/<span class="sr-only">[\s\S]*?<\/span>/, "")
          .replace(/<[^>]+>/g, ""),
      );
    // the bus is delivered on hosted: a tick on every plan
    expect(cells("Agents that work together (the bus)")).toEqual([
      "✓",
      "✓",
      "✓",
      "✓",
    ]);
    expect(cells("Outside-sharing controls")).toEqual(["✓", "✓", "✓", "✓"]);
    // "Soon" only replaces a tick we cannot deliver yet; a dash stays a dash
    expect(cells("Audit log")).toEqual([
      "–",
      "30 days",
      "400 days",
      "400 days",
    ]);
    expect(cells("Google group sync")).toEqual(["–", "–", "Soon", "Soon"]);
    expect(cells("Custom domain")).toEqual(["–", "–", "Soon", "✓"]);
    expect(pricing).toContain(
      '<span class="x-n" aria-hidden="true">Soon</span><span class="sr-only">Coming soon</span>',
    );
  });

  it("has a sideways-scrolling wrapper with a sticky first column", () => {
    expect(pricing).toMatch(/class="tw"[^>]*tabindex="0"/);
  });

  it("shows prepaid rollover pack prices and 1/1/4/8 weights on standalone /pricing", () => {
    const pricingPath = fileURLToPath(
      new URL("../dist/pricing/index.html", import.meta.url),
    );
    if (!existsSync(pricingPath)) return;
    const standalone = readFileSync(pricingPath, "utf8");
    expect(standalone).toContain("$10 for 1,500 credits");
    expect(standalone).toContain("$24 for 4,000 credits");
    expect(standalone).toContain(
      "DeepSeek v4.1 Flash 1214 = 1, GPT-6 Luna = 1, GPT-6.1 Terra = 4, Claude Sonnet 5.5 = 8",
    );
    expect(standalone).toContain("Standard GDPR DPA");
    expect(standalone).toContain("$0-overage hard spend cap");
  });
});
