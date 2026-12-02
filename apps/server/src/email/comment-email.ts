// Comment notice emails (#1467): the template and the unsubscribe token.
// Product's copy (spec ms8jhYp1q57oEpgq, v2), verbatim. Every user-facing
// string is in COPY below.
import { shareRoleLabel } from "@oa/shared";
import { deriveKey } from "../auth/keys.js";
import type { Env } from "../env.js";
import { escapeHtml } from "../mcp/template.js";
import { hmacSign, hmacVerify } from "../util/crypto.js";
import { type EmailContent, fill, oneLine } from "./templates.js";

/** Why a person is emailed, most specific first: ask, mention, reply, thread. */
export type CommentEmailReason = "ask" | "mention" | "reply" | "thread";

const COPY = {
  subject: {
    thread: "{{author}} commented on {{title}}",
    reply: "{{author}} replied on {{title}}",
    mention: "{{author}} mentioned you on {{title}}",
    ask: "{{author}} asked you a question on {{title}}",
  },
  opening: {
    thread: "{{author}} commented on {{title}}:",
    reply: "{{author}} replied in a thread you're in on {{title}}:",
    mention: "{{author}} mentioned you on {{title}}:",
    ask: "{{author}} asked you a question on {{title}}. Pick an answer on the artifact:",
  },
  reason: {
    thread: "you own this artifact",
    reply: "you're in this thread",
    mention: "you were mentioned",
    ask: "the question is for you",
  },
  leftOut: "{{k}} more comments weren't emailed. They're all on the artifact.",
  leftOutOne: "1 more comment wasn't emailed. It's on the artifact.",
  open: "Open the comment",
  window:
    "New replies in this thread for the next 15 minutes stay on the artifact, with no email.",
  because: "You're getting this because {{reason}}.",
  stop: "Stop comment emails",
  settings: "Change this in Settings",
  confirmTitle: "Stop comment emails from {{instance}}?",
  confirmButton: "Turn off comment emails",
  offTitle: "Comment emails are off.",
  offBody:
    "You won't get emails about comments on {{instance}}. Turn them back on in Settings.",
  badTitle: "This link is not valid",
  badBody: "The unsubscribe link is invalid or damaged.",
} as const;
export const UNSUB_COPY = COPY;

/** The unsubscribe route (GET and POST both turn comment emails off). */
export const COMMENT_UNSUB_PATH = "/auth/unsubscribe/comments";
const TOKEN_VERSION = "v1";
const PURPOSE = "comment-email-off";
const USER_ID = /^[A-Za-z0-9_-]{1,64}$/;

const payload = (userId: string) => `${TOKEN_VERSION}:${PURPOSE}:${userId}`;

/**
 * `v1.<userId>.<hmac>`: names one person and one purpose (turn off comment
 * emails), nothing else. No expiry; a new version retires old ones.
 */
export async function signUnsubToken(
  env: Pick<Env, "SESSION_SECRET">,
  userId: string,
): Promise<string> {
  if (!USER_ID.test(userId)) throw new Error("invalid user id");
  const sig = await hmacSign(
    await deriveKey(env, "oa:comment-unsub"),
    payload(userId),
  );
  return `${TOKEN_VERSION}.${userId}.${sig}`;
}

/** The user id the token names, or null when malformed, tampered or another version. */
export async function verifyUnsubToken(
  env: Pick<Env, "SESSION_SECRET">,
  token: string,
): Promise<string | null> {
  const [v, userId, sig, ...rest] = token.split(".");
  if (v !== TOKEN_VERSION || !userId || !sig || rest.length) return null;
  if (!USER_ID.test(userId)) return null;
  const ok = await hmacVerify(
    await deriveKey(env, "oa:comment-unsub"),
    payload(userId),
    sig,
  );
  return ok ? userId : null;
}

export const EXCERPT_MAX = 300;
export const TITLE_MAX = 60;

/**
 * The comment as a plain-text excerpt: whitespace collapsed, cut to 300
 * characters, and any link made unclickable (scheme "://" and "www." are
 * broken), so only our own links are live.
 */
export function excerptOf(body: string): string {
  return (
    oneLine(body, EXCERPT_MAX)
      // Fullwidth and ideographic lookalikes of "." and "@" first.
      .replace(/[\u2024\u3002\uFE52\uFF0E\uFF61]/g, ".")
      .replace(/\uFF20/g, "@")
      // An address (an "@" between two non-space runs): "@" becomes "[at]".
      // A leading "@name" is left alone.
      .replace(/(?<=\S)@(?=\S)/g, "[at]")
      // A scheme: "https://x" becomes "https[:]//x".
      .replace(/\b([a-z][a-z0-9+.-]*):\/\//gi, "$1[:]//")
      // A bare domain: a word-ish token whose last label looks like a TLD
      // ("paypal.com.evil.io/login", "b.co"), in any script ("пример.рф", "उदाहरण.भारत",
      // "xn--e1afmkfd.xn--p1ai", #1997); "e.g." and "1.5" stay.
      .replace(
        /(?<![\p{L}\p{M}\p{N}_-])(?=[\p{L}\p{M}\p{N}_-]*\p{L})[\p{L}\p{M}\p{N}_-]+(?:\.[\p{L}\p{M}\p{N}_-]+)*\.(?:xn--[a-z0-9-]{1,59}|\p{L}[\p{L}\p{M}]{1,23})(?![\p{L}\p{M}\p{N}_-])/giu,
        (m) => m.replace(/\./g, "[.]"),
      )
      // A bare IPv4 address ("192.168.0.1", "10.0.0.1:8080/x"), #1997.
      .replace(/(?<![\d.])\d{1,3}(?:\.\d{1,3}){3}(?![\d.]*\d)/g, (m) =>
        m.replace(/\./g, "[.]"),
      )
  );
}

/** Extra context when emailing an invited member who hasn't signed in yet (#3565). */
export type InvitedCommentEmailOpts = {
  instance: string;
  email: string;
  appHost: string;
  logoUrl: string;
  /** False for private Viewer-only shares where the recipient cannot reply. */
  canReply: boolean;
  /** Present when the page was just shared with this invitee from the composer. */
  sharedRole?: "commenter" | "viewer";
};

function renderInvitedCommentEmail(p: {
  author: string;
  title: string;
  reason: CommentEmailReason;
  excerpt: string;
  url: string;
  unsubUrl: string;
  left: string | null;
  invited: InvitedCommentEmailOpts;
}): EmailContent {
  const e = escapeHtml;
  const author = oneLine(p.author, 120);
  const title = oneLine(p.title, TITLE_MAX);
  const instance = oneLine(p.invited.instance, 80);
  const email = oneLine(p.invited.email, 320);
  const appHost = oneLine(p.invited.appHost, 255);
  const sharedRole = p.invited.sharedRole;
  const roleLabel = sharedRole ? shareRoleLabel(sharedRole) : null;
  const canReply = p.invited.canReply;
  const cta = canReply ? "Sign in and reply" : "Sign in to open";

  const subject = sharedRole
    ? oneLine(`${author} shared “${title}” and mentioned you`, 150)
    : p.reason === "mention"
      ? oneLine(`${author} mentioned you on “${title}”`, 150)
      : oneLine(fill(COPY.subject[p.reason], { author, title }), 150);
  const heading = sharedRole
    ? `${author} shared “${title}” with you and mentioned you`
    : p.reason === "mention"
      ? `${author} mentioned you on “${title}”`
      : fill(COPY.opening[p.reason], { author, title });

  const bodyLineText = sharedRole
    ? `It lives on ${instance}, where any AI agent publishes pages, docs, code and PDFs for your team. You haven't signed in yet: use ${email}.`
    : canReply
      ? `You were invited to ${instance} but haven't signed in yet. Sign in with ${email} to read the thread and reply.`
      : `You were invited to ${instance} but haven't signed in yet. Sign in with ${email} to read the thread.`;
  const bodyLineHtml = sharedRole
    ? `It lives on ${e(instance)}, where any AI agent publishes pages, docs, code and PDFs for your team. You haven't signed in yet: use <strong>${e(email)}</strong>.`
    : canReply
      ? `You were invited to ${e(instance)} but haven't signed in yet. Sign in with <strong>${e(email)}</strong> to read the thread and reply.`
      : `You were invited to ${e(instance)} but haven't signed in yet. Sign in with <strong>${e(email)}</strong> to read the thread.`;

  const footerBecause = sharedRole
    ? `You got this because ${author} shared a page with ${email} on ${instance}. If you weren't expecting it, you can ignore this email.`
    : p.reason === "mention"
      ? `You're getting this because ${author} mentioned you.`
      : fill(COPY.because, { reason: COPY.reason[p.reason] });

  const text = [
    heading,
    `${author} · comment\n"${p.excerpt}"`,
    ...(roleLabel ? [`Page: ${title}\nYour role: ${roleLabel}`] : []),
    ...(p.left ? [p.left] : []),
    bodyLineText,
    `${cta}:\n${p.url}`,
    "--",
    `${footerBecause}\n${COPY.stop}: ${p.unsubUrl}`,
    `Sent by Open Artifacts, self-hosted at ${appHost}.`,
  ].join("\n\n");

  const metaHtml = roleLabel
    ? `
            <table role="presentation" class="oa-panel" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:14px 0 0 0;background-color:#F6F7F9;border:1px solid #E0E3E8;border-radius:8px;">
              <tr>
                <td style="padding:12px 16px;font-family:Geist,ui-sans-serif,system-ui,-apple-system,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;">
                  <table role="presentation" cellpadding="0" cellspacing="0" border="0">
                    <tr>
                      <td class="oa-muted" style="padding:2px 16px 2px 0;font-size:13px;line-height:20px;color:#5F6670;">Page</td>
                      <td class="oa-text" style="padding:2px 0;font-size:13px;line-height:20px;font-weight:600;color:#15181C;">${e(title)}</td>
                    </tr>
                    <tr>
                      <td class="oa-muted" style="padding:2px 16px 2px 0;font-size:13px;line-height:20px;color:#5F6670;">Your role</td>
                      <td class="oa-text-2" style="padding:2px 0;font-size:13px;line-height:20px;color:#454C56;">${e(roleLabel)}</td>
                    </tr>
                  </table>
                </td>
              </tr>
            </table>`
    : "";

  const leftHtml = p.left
    ? `\n            <p class="oa-muted" style="margin:14px 0 0 0;font-size:13px;line-height:20px;color:#5F6670;">${e(p.left)}</p>`
    : "";

  const html = `<!doctype html>
<html lang="en" xmlns="http://www.w3.org/1999/xhtml" xmlns:v="urn:schemas-microsoft-com:vml" xmlns:o="urn:schemas-microsoft-com:office:office">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="x-apple-disable-message-reformatting">
<meta name="format-detection" content="telephone=no, date=no, address=no, email=no, url=no">
<meta name="color-scheme" content="light dark">
<meta name="supported-color-schemes" content="light dark">
<title>${e(subject)}</title>
<!--[if mso]><xml><o:OfficeDocumentSettings><o:PixelsPerInch>96</o:PixelsPerInch></o:OfficeDocumentSettings></xml><![endif]-->
<style>
  :root { color-scheme: light dark; supported-color-schemes: light dark; }
  @media (prefers-color-scheme: dark) {
    .oa-bg { background-color: #131518 !important; }
    .oa-card { background-color: #1C1F23 !important; border-color: #3B414A !important; }
    .oa-text { color: #E9EBEE !important; }
    .oa-text-2 { color: #B7BDC6 !important; }
    .oa-muted { color: #9097A1 !important; }
    .oa-rule { border-color: #2C3037 !important; }
    .oa-panel { background-color: #212429 !important; border-color: #2C3037 !important; }
    .oa-quote { border-left-color: #7F9CFF !important; }
    .oa-btn { background-color: #E9EBEE !important; }
    .oa-btn a { color: #131518 !important; }
    .oa-link { color: #7F9CFF !important; }
  }
  [data-ogsc] .oa-text { color: #E9EBEE !important; }
  [data-ogsc] .oa-text-2 { color: #B7BDC6 !important; }
  [data-ogsc] .oa-muted { color: #9097A1 !important; }
  [data-ogsc] .oa-link { color: #7F9CFF !important; }
  [data-ogsb] .oa-bg { background-color: #131518 !important; }
  [data-ogsb] .oa-card { background-color: #1C1F23 !important; }
  [data-ogsb] .oa-panel { background-color: #212429 !important; }
  @media (max-width: 600px) {
    .oa-pad { padding-left: 24px !important; padding-right: 24px !important; }
    .oa-outer { padding-left: 12px !important; padding-right: 12px !important; }
  }
</style>
</head>
<body class="oa-bg" style="margin:0;padding:0;width:100%;background-color:#EEF0F3;-webkit-text-size-adjust:100%;-ms-text-size-adjust:100%;">
<div style="display:none;max-height:0;max-width:0;overflow:hidden;opacity:0;mso-hide:all;font-size:1px;line-height:1px;color:#EEF0F3;">“${e(p.excerpt)}”&#8199;&#847;&#8199;&#847;&#8199;&#847;&#8199;&#847;&#8199;&#847;&#8199;&#847;&#8199;&#847;&#8199;&#847;</div>
<table role="presentation" class="oa-bg" width="100%" cellpadding="0" cellspacing="0" border="0" style="background-color:#EEF0F3;">
  <tr>
    <td class="oa-outer" align="center" style="padding:40px 16px;">
      <!--[if mso]><table role="presentation" width="560" cellpadding="0" cellspacing="0" border="0"><tr><td><![endif]-->
      <table role="presentation" class="oa-card" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:560px;background-color:#FFFFFF;border:1px solid #BEC4CD;border-radius:8px;">
        <tr>
          <td class="oa-pad" style="padding:32px 40px 0 40px;">
            <img src="${e(p.invited.logoUrl)}" width="156" height="44" alt="Open Artifacts" style="display:block;width:156px;height:44px;border:0;outline:none;text-decoration:none;">
          </td>
        </tr>
        <tr>
          <td class="oa-pad" style="padding:28px 40px 0 40px;font-family:Geist,ui-sans-serif,system-ui,-apple-system,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;">
            <h1 class="oa-text" style="margin:0;font-size:22px;line-height:30px;font-weight:600;letter-spacing:-0.01em;color:#15181C;">${e(heading)}</h1>
            <table role="presentation" class="oa-panel oa-quote" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:20px 0 0 0;background-color:#F6F7F9;border:1px solid #E0E3E8;border-left:3px solid #2350D0;border-radius:8px;">
              <tr>
                <td style="padding:14px 16px;font-family:Geist,ui-sans-serif,system-ui,-apple-system,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;">
                  <p class="oa-muted" style="margin:0 0 4px 0;font-size:12px;line-height:18px;font-weight:600;color:#5F6670;">${e(author)} · comment</p>
                  <p class="oa-text" style="margin:0;font-size:15px;line-height:22px;color:#15181C;">${e(p.excerpt)}</p>
                </td>
              </tr>
            </table>${metaHtml}${leftHtml}
            <p class="oa-text-2" style="margin:18px 0 0 0;font-size:15px;line-height:24px;color:#454C56;">${bodyLineHtml}</p>
          </td>
        </tr>
        <tr>
          <td class="oa-pad" style="padding:24px 40px 0 40px;">
            <table role="presentation" cellpadding="0" cellspacing="0" border="0">
              <tr>
                <td class="oa-btn" align="center" bgcolor="#15181C" style="border-radius:6px;background-color:#15181C;">
                  <!--[if mso]><v:roundrect xmlns:v="urn:schemas-microsoft-com:vml" href="${e(p.url)}" style="height:44px;v-text-anchor:middle;width:200px;" arcsize="14%" stroke="f" fillcolor="#15181C"><v:textbox inset="0,0,0,0"><center style="color:#FFFFFF;font-family:'Segoe UI',Arial,sans-serif;font-size:15px;font-weight:600;">${e(cta)}</center></v:textbox></v:roundrect><![endif]-->
                  <!--[if !mso]><!-->
                  <a href="${e(p.url)}" target="_blank" style="display:inline-block;padding:12px 22px;font-family:Geist,ui-sans-serif,system-ui,-apple-system,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;font-size:15px;line-height:20px;font-weight:600;color:#FFFFFF;text-decoration:none;border-radius:6px;">${e(cta)}</a>
                  <!--<![endif]-->
                </td>
              </tr>
            </table>
          </td>
        </tr>
        <tr>
          <td class="oa-pad" style="padding:20px 40px 28px 40px;font-family:Geist,ui-sans-serif,system-ui,-apple-system,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;">
            <p class="oa-muted" style="margin:0;font-size:13px;line-height:20px;color:#5F6670;">If the button doesn't work, paste this link into your browser:<br><a href="${e(p.url)}" target="_blank" class="oa-link" style="color:#2350D0;text-decoration:underline;word-break:break-all;">${e(p.url)}</a></p>
          </td>
        </tr>
        <tr>
          <td class="oa-pad" style="padding:0 40px;">
            <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"><tr><td class="oa-rule" style="border-top:1px solid #E0E3E8;font-size:0;line-height:0;height:1px;">&nbsp;</td></tr></table>
          </td>
        </tr>
        <tr>
          <td class="oa-pad" style="padding:20px 40px 32px 40px;font-family:Geist,ui-sans-serif,system-ui,-apple-system,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;">
            <p class="oa-muted" style="margin:0;font-size:13px;line-height:20px;color:#5F6670;">${e(footerBecause)} <a href="${e(p.unsubUrl)}" target="_blank" class="oa-link" style="color:#2350D0;text-decoration:underline;">${e(COPY.stop)}</a></p>
            <p class="oa-muted" style="margin:8px 0 0 0;font-size:13px;line-height:20px;color:#5F6670;">Sent by Open Artifacts, self-hosted at ${e(appHost)}.</p>
          </td>
        </tr>
      </table>
      <!--[if mso]></td></tr></table><![endif]-->
    </td>
  </tr>
</table>
</body>
</html>
`;
  return {
    subject,
    text,
    html,
    headers: {
      "List-Unsubscribe": `<${p.unsubUrl}>`,
      "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
    },
  };
}

export function commentEmail(p: {
  /** A person's name, or "{agent} ({person}'s agent)". */
  author: string;
  title: string;
  reason: CommentEmailReason;
  excerpt: string;
  /** Absolute links on the app origin. */
  url: string;
  unsubUrl: string;
  settingsUrl: string;
  /** Comments the daily cap left out since the last email. */
  leftOut: number;
  /** Set when the recipient is a pending invitee (#3565). */
  invited?: InvitedCommentEmailOpts;
}): EmailContent {
  const left =
    p.leftOut === 1
      ? COPY.leftOutOne
      : p.leftOut > 1
        ? fill(COPY.leftOut, { k: String(p.leftOut) })
        : null;
  if (p.invited) {
    return renderInvitedCommentEmail({
      author: p.author,
      title: p.title,
      reason: p.reason,
      excerpt: p.excerpt,
      url: p.url,
      unsubUrl: p.unsubUrl,
      left,
      invited: p.invited,
    });
  }
  const values: Record<string, string> = {
    author: oneLine(p.author, 120),
    title: oneLine(p.title, TITLE_MAX),
  };
  const opening = fill(COPY.opening[p.reason], values);
  const because = fill(COPY.because, { reason: COPY.reason[p.reason] });
  const text = [
    opening,
    `"${p.excerpt}"`,
    ...(left ? [left] : []),
    `${COPY.open}: ${p.url}\n${COPY.window}`,
    `${because}\n${COPY.stop}: ${p.unsubUrl}\n${COPY.settings}: ${p.settingsUrl}`,
  ].join("\n\n");
  const e = escapeHtml;
  const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="color-scheme" content="light dark"><title>${e(opening)}</title></head>
<body style="margin:0;padding:24px;font:16px/1.5 -apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif">
<p>${e(opening)}</p>
<p>"${e(p.excerpt)}"</p>
${left ? `<p>${e(left)}</p>\n` : ""}<p><a href="${e(p.url)}">${e(COPY.open)}</a><br>${e(COPY.window)}</p>
<p style="color:#5d636e">${e(because)}<br><a href="${e(p.unsubUrl)}">${e(COPY.stop)}</a><br><a href="${e(p.settingsUrl)}">${e(COPY.settings)}</a></p>
</body></html>
`;
  return {
    subject: oneLine(fill(COPY.subject[p.reason], values), 150),
    text,
    html,
    headers: {
      "List-Unsubscribe": `<${p.unsubUrl}>`,
      "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
    },
  };
}
