import { describe, expect, it } from "vitest";
import inviteHtml from "../../../design/emails/invite.html?raw";
import inviteTxt from "../../../design/emails/invite.txt?raw";
import reminderHtml from "../../../design/emails/setup-reminder.html?raw";
import reminderTxt from "../../../design/emails/setup-reminder.txt?raw";
import shareHtml from "../../../design/emails/share.html?raw";
import shareTxt from "../../../design/emails/share.txt?raw";
import { commentEmail } from "../src/email/comment-email.js";
import {
  INVITE_HTML,
  INVITE_TXT,
  SETUP_REMINDER_HTML,
  SETUP_REMINDER_TXT,
  SHARE_HTML,
  SHARE_TXT,
} from "../src/email/email-templates.js";
import { setupReminderEmail } from "../src/email/setup-reminder.js";
import {
  fill,
  introLine,
  inviteEmail,
  senderName,
  shareEmail,
  signInSentence,
} from "../src/email/templates.js";

const EVIL = '"><script>alert(1)</script>\r\nBcc: evil@x.com {{logoUrl}} &amp;';
const common = {
  inviter: `Mal${EVIL}`,
  instance: `Acme${EVIL}`,
  recipient: "new@x.com",
  appHost: "app.example.com",
  signIn: ["email"] as ("access" | "google" | "email")[],
};

/** Asserts a rendered email is clean, whatever the input. */
function clean(m: { subject: string; text: string; html: string }) {
  expect(m.subject).not.toMatch(/[\r\n]/);
  expect(m.subject.length).toBeLessThanOrEqual(150);
  for (const part of [m.subject, m.text, m.html]) {
    expect(part).not.toContain("\r");
    expect(part).not.toMatch(/\nBcc/);
  }
  expect(m.html).not.toContain("<script>");
  expect(m.html).toContain("&lt;script&gt;");
  // A placeholder inside a value is data, not a second substitution.
  expect(m.html).toContain("{{logoUrl}}");
  expect(m.html).toContain("&amp;amp;");
  expect(m.html).toContain('src="https://app.example.com/email/logo@2x.png"');
  for (const href of m.html.matchAll(/href="([^"]*)"/g))
    expect(href[1]).toMatch(
      /^(?:https:\/\/app\.example\.com\/|https:\/\/docs\.open-artifacts\.com\/getting-started\/connect-your-agents#web-and-mobile-apps$)/,
    );
}

describe("email templates", () => {
  it("the bundled templates match design/emails (run the build)", () => {
    expect(INVITE_HTML).toBe(inviteHtml);
    expect(INVITE_TXT).toBe(inviteTxt);
    expect(SHARE_HTML).toBe(shareHtml);
    expect(SHARE_TXT).toBe(shareTxt);
    expect(SETUP_REMINDER_HTML).toBe(reminderHtml);
    expect(SETUP_REMINDER_TXT).toBe(reminderTxt);
  });

  it("renders the invite with hostile values", () => {
    const m = inviteEmail({ ...common, guest: false });
    clean(m);
    expect(m.text).toContain("https://app.example.com/sign-in");
    expect(m.html).toContain('href="https://app.example.com/sign-in"');
    expect(m.text).toContain("new@x.com");
  });

  it("a member invite carries the v4 </> Code banner (warm light), plain web/mobile chat section, and starter prompt; a guest's doesn't (#2632)", () => {
    const line =
      "Set up Open Artifacts for me: follow https://app.example.com/llms.txt";
    const starterPrompt =
      "Publish a private starter page on Open Artifacts introducing what we're working on, and add one quick question for me.";
    const m = inviteEmail({ ...common, guest: false });
    expect(m.text).toContain(
      "Option 1 (Recommended): Paste in Claude Desktop's </> Code mode",
    );
    expect(m.text).toContain(
      "Click </> at top-left (not Chat) and pick any folder like Documents, then paste:",
    );
    expect(m.text).toContain(line);
    expect(m.html).toContain(line.replace(/\//g, "/<wbr>"));
    expect(m.html).toContain(
      "Option 1 (Recommended): Paste in Claude Desktop's &lt;/&gt; Code mode",
    );
    expect(m.html).toContain("Click <strong");
    expect(m.html).toContain(
      "&lt;/&gt;</strong> at top-left (not Chat) and pick any folder like",
    );
    expect(m.html).toContain("&#128172;");
    expect(m.html).not.toContain(">Chat<");
    expect(m.html).toContain("background-color:#FAF9F5");
    expect(m.html).toContain("#D97757");
    expect(m.html).not.toContain("#22C55E");
    expect(m.html).not.toContain("#1F1F1D");
    for (const part of [m.text, m.html]) {
      expect(part).not.toContain("setup-->");
      expect(part).not.toMatch(/chat connector/i);
      expect(part).toContain(
        "Option 2: Using Claude on the web / mobile or ChatGPT?",
      );
      expect(part).toContain("https://app.example.com/mcp");
      expect(part).toContain(starterPrompt);
      expect(part).toContain(
        "https://docs.open-artifacts.com/getting-started/connect-your-agents#web-and-mobile-apps",
      );
    }
    expect(m.html).toContain(
      '<a href="https://docs.open-artifacts.com/getting-started/connect-your-agents#web-and-mobile-apps" target="_blank" class="oa-link" style="color:#1D45B8;text-decoration:underline;">Step-by-step guide</a>',
    );
    expect(m.html).not.toContain(
      "Step-by-step guide: https://docs.open-artifacts.com/",
    );
    expect(m.text).toContain(
      "Step-by-step guide: https://docs.open-artifacts.com/getting-started/connect-your-agents#web-and-mobile-apps",
    );
    const g = inviteEmail({ ...common, guest: true });
    for (const part of [g.text, g.html]) {
      expect(part).not.toContain("llms.txt");
      expect(part).not.toContain("Claude Desktop");
      expect(part).not.toContain("Option 2");
      expect(part).not.toContain("setup-->");
    }
    expect(g.text).toContain("https://app.example.com/sign-in");
  });

  it("renders the share with hostile values", () => {
    const m = shareEmail({
      ...common,
      title: `Plan${EVIL}<img src=x onerror=1>`,
      path: "/a/abc",
      format: "markdown",
      role: "editor",
    });
    clean(m);
    expect(m.html).not.toContain("<img src=x");
    expect(m.html).toContain('href="https://app.example.com/a/abc"');
    expect(m.text).toContain("Format: Markdown doc");
    expect(m.text).toContain("Your role: Editor");
    expect(m.subject).toMatch(/^Mal.* shared “Plan/);
  });

  it.each([
    ["viewer", "Viewer"],
    ["commenter", "Commenter"],
  ] as const)("names a %s share in both email parts", (role, label) => {
    const email = shareEmail({
      ...common,
      title: "Notes",
      path: "/a/abc",
      format: "markdown",
      role,
    });
    expect(email.text).toContain(`Your role: ${label}`);
    expect(email.html).toContain(label);
  });

  it("refuses links off the app host", () => {
    for (const appHost of ["x.com/@evil", "evil.com:80@x", "a b"])
      expect(() => inviteEmail({ ...common, appHost, guest: false })).toThrow();
    for (const path of ["@evil.com/x", ".evil.com/x", "x"])
      expect(() =>
        shareEmail({
          ...common,
          title: "t",
          path,
          format: "pdf",
          role: "viewer",
        }),
      ).toThrow();
  });

  it("fill throws on an unknown, unfilled or malformed placeholder", () => {
    expect(() => fill("Hi {{who}}", {})).toThrow(/who/);
    expect(() => fill("Hi {{ who }}", { who: "x" })).toThrow(/malformed/);
    expect(() => fill("Hi {{who-1}}", { who: "x" })).toThrow(/malformed/);
    expect(fill("Hi {{who}}", { who: "<b>" }, (s) => `[${s}]`)).toBe(
      "Hi [<b>]",
    );
  });
});

describe("copy (#213)", () => {
  const OWN =
    "Open Artifacts is a place where any AI agent publishes pages, docs, code and PDFs for your team.";
  it("introLine names a custom instance, and never repeats the product", () => {
    expect(introLine("Acme Docs")).toBe(
      "Acme Docs runs Open Artifacts, a place where any AI agent publishes pages, docs, code and PDFs for your team.",
    );
    for (const n of ["Open Artifacts", "  open artifacts ", "OPEN ARTIFACTS"])
      expect(introLine(n)).toBe(OWN);
  });

  const render = (instance: string) => [
    inviteEmail({ ...common, inviter: "Ada", instance, guest: false }),
    shareEmail({
      ...common,
      inviter: "Ada",
      instance,
      title: "Plan",
      path: "/a/abc",
      format: "markdown",
      role: "viewer",
    }),
  ];

  it("no email says 'Open Open' or 'Open Artifacts runs Open Artifacts'", () => {
    for (const instance of ["Open Artifacts", " open artifacts", "Acme"])
      for (const m of render(instance))
        for (const part of [m.subject, m.text, m.html]) {
          expect(part).not.toMatch(/Open Open/i);
          expect(part).not.toMatch(/Open Artifacts runs Open Artifacts/i);
        }
  });

  it("the invite intro uses introLine, HTML-escaped", () => {
    const [inv] = render("A&B <Docs>");
    expect(inv?.text).toContain(introLine("A&B <Docs>"));
    expect(inv?.html).toContain(
      "A&amp;B &lt;Docs&gt; runs Open Artifacts, a place where",
    );
    const [own] = render("Open Artifacts");
    expect(own?.text).toContain(OWN);
    expect(own?.html).toContain(OWN);
  });

  it("a user named 'me' (the login default) is shown as the full address", () => {
    const inviter = senderName({ name: "me", email: "me@test.invalid" });
    const m = inviteEmail({
      ...common,
      inviter,
      instance: "Open Artifacts",
      guest: false,
    });
    expect(m.subject).toBe("me@test.invalid added you to Open Artifacts");
  });
});

// Review item 11: the sign-in copy names only the methods that admit the
// recipient; never "a one-time code" when codes aren't offered to them.
describe("login copy (review item 11)", () => {
  const share = (signIn: typeof common.signIn) =>
    shareEmail({
      ...common,
      inviter: "Ada",
      instance: "Acme",
      title: "Plan",
      path: "/a/abc",
      format: "pdf",
      role: "viewer",
      signIn,
    });
  const invite = (signIn: typeof common.signIn) =>
    inviteEmail({
      ...common,
      inviter: "Ada",
      instance: "Acme",
      signIn,
      guest: false,
    });

  it.each([
    [["email"], "You'll log in with a one-time code sent to new@x.com."],
    [["google"], "You'll log in with your Google account."],
    [["access"], "You'll log in with your organization's single sign-on."],
    [
      ["email", "google"],
      "You'll log in with your Google account or a one-time code sent to new@x.com.",
    ],
  ] as const)("%j: %s", (signIn, line) => {
    const inv = invite([...signIn]);
    for (const part of [inv.text, inv.html.replaceAll("&#39;", "'")])
      expect(part).toContain(`There's no password to set up. ${line}`);
    const sh = share([...signIn]);
    for (const part of [sh.text, sh.html.replaceAll("&#39;", "'")])
      expect(part).toContain(line);
    if (!(signIn as readonly string[]).includes("email"))
      for (const m of [inv, sh])
        for (const part of [m.subject, m.text, m.html])
          expect(part).not.toContain("one-time code");
  });

  it("the invite preheader follows the methods too", () => {
    const pre = (signIn: typeof common.signIn) =>
      invite(signIn).html.replaceAll("&#39;", "'");
    expect(pre(["google"])).toContain(
      ">You'll log in with your Google account.&#8199;",
    );
    expect(pre(["email"])).toContain(
      ">You'll log in with a one-time code sent to this address.&#8199;",
    );
  });

  // Design's final copy per ShareResult.recipient.reason (#799).
  it.each([
    [
      "needs_invite",
      "You can't log in to Acme yet. Ask an admin there to invite you, then open this link again.",
    ],
    [
      "outside_domains",
      "This address can't log in to Acme. Ask Ada to share it with an address that can.",
    ],
    [
      "no_sign_in_method",
      "This address can't log in to Acme. Ask Ada to share it with an address that can.",
    ],
  ] as const)("no method, %s: %s", (cantSignIn, line) => {
    expect(
      signInSentence([], "x@y.com", {
        instance: "Acme",
        inviter: "Ada",
        cantSignIn,
      }),
    ).toBe(line);
    const m = shareEmail({
      ...common,
      inviter: "Ada",
      instance: "Acme",
      title: "Plan",
      path: "/a/abc",
      format: "pdf",
      role: "viewer",
      signIn: [],
      cantSignIn,
    });
    expect(m.text).toContain(line);
    expect(m.html.replaceAll("&#39;", "'")).toContain(line);
    for (const part of [m.text, m.html]) {
      expect(part).not.toContain("one-time code");
      expect(part).not.toContain("log in with");
      expect(part).not.toContain("Reply to");
    }
  });

  it("no em dashes in the login copy", () => {
    for (const signIn of [
      [],
      ["email"],
      ["google", "access", "email"],
    ] as const)
      for (const m of [invite([...signIn]), share([...signIn])])
        for (const part of [m.subject, m.text, m.html])
          expect(part).not.toContain("\u2014");
  });
});

it.each(["1", ""])(
  "renders the sender in both email parts for HOSTED=%s",
  (HOSTED) => {
    const hosted = HOSTED === "1";
    const p = { ...common, hosted, inviter: "Ada", instance: "Acme" };
    const { appHost, instance, recipient } = p;
    const origin = `https://${appHost}`;
    const title = "Plan";
    const emails = [
      inviteEmail({ ...p, guest: false }),
      shareEmail({
        ...p,
        title,
        path: "/a/abc",
        format: "markdown",
        role: "editor",
      }),
      setupReminderEmail({
        hosted,
        instance,
        recipient,
        origin,
        setupLine: "Connect",
        offUrl: `${origin}/off`,
      }),
      commentEmail({
        author: p.inviter,
        title,
        reason: "mention",
        excerpt: "Hello",
        url: `${origin}/a/abc`,
        unsubUrl: `${origin}/off`,
        settingsUrl: `${origin}/settings`,
        leftOut: 0,
        invited: {
          instance,
          email: recipient,
          appHost,
          hosted,
          logoUrl: `${origin}/logo.png`,
          canReply: true,
        },
      }),
    ];
    for (const { text, html, subject } of emails) {
      expect(subject + text + html).not.toMatch(/\u2014|cloudflare/i);
      for (const part of [text, html]) {
        expect(part).toContain(
          hosted
            ? "Sent by Open Artifacts at app.example.com."
            : "Sent by Open Artifacts, self-hosted at app.example.com.",
        );
        if (hosted) expect(part).not.toContain("self-hosted");
      }
    }
  },
);
