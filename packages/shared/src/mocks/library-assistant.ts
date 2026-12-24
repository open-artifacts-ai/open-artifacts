// #5425: the Library Assistant in mock mode, with agents.hosted_ai on. Scripted:
// words in the prompt pick the reply ("make", "slides", "mock error", "mock
// limit", "mock wait"); a title "Lost" loses the create reply.
import { delay, type HttpHandler, HttpResponse, http } from "msw";
import type { LibraryCreateInput, LibraryDraft } from "../ai.js";
import type { ByokPublicSummary } from "../byok.js";
import type { RuntimeFlags } from "../flags.js";
import { R } from "../routes.js";

type Page = { id: string; title: string };

const fail = (status: number, code: string) =>
  HttpResponse.json({ error: { code, message: code } }, { status });

export function libraryAssistantMock(
  flags: () => Partial<RuntimeFlags>,
  pages: () => readonly Page[],
  getByokSummary?: () => ByokPublicSummary | null,
): HttpHandler[] {
  const on = () => flags()["agents.hosted_ai"] === true;
  const byokFlagOn = () => flags()["ai.byok"] === true;
  const slidesOn = () => flags()["slides.enabled"] === true;
  const preview = (
    format: LibraryDraft["format"],
    title: string,
  ): LibraryDraft => ({
    format,
    title,
    ...(format === "slides"
      ? {
          slides: [
            {
              title: "Ask badge colors",
              text: "Use gold for anything waiting on you.",
            },
            {
              title: "Keep counts legible",
              text: "Use dark text on gold in both themes.",
            },
          ],
        }
      : format === "html"
        ? { content: "<h1>Waiting for you</h1><p>Use gold for the fill.</p>" }
        : { content: "Use gold for anything waiting on you." }),
    id: "mockPreview11111",
    token: "mock",
  });
  return [
    http.get(`*${R.aiLibrary}`, () =>
      on()
        ? HttpResponse.json({
            available: true,
            docs: true,
            slides: slidesOn(),
            ...(byokFlagOn() ? { byok: getByokSummary?.() ?? null } : {}),
          })
        : fail(404, "not_found"),
    ),
    http.post(`*${R.aiLibrary}`, async ({ request }) => {
      if (!on()) return fail(404, "not_found");
      const { prompt, format } = (await request.json()) as {
        prompt: string;
        format?: LibraryDraft["format"];
      };
      if (/mock wait/i.test(prompt)) await delay("infinite");
      if (/mock error/i.test(prompt)) return fail(503, "ai_unavailable");
      if (/mock limit/i.test(prompt))
        return fail(402, "hosted_ai_credits_exhausted");
      if (format || /\b(make|create|write|draft|slides|deck)\b/i.test(prompt)) {
        const wanted =
          format ??
          (/slides|deck/i.test(prompt) && slidesOn()
            ? "slides"
            : /html|example/i.test(prompt)
              ? "html"
              : "doc");
        return HttpResponse.json({
          reply: "",
          sources: [],
          draft: preview(
            wanted,
            /lost/i.test(prompt) ? "Lost" : "Ask badge colors",
          ),
        });
      }
      if (/mock fallback 429/i.test(prompt)) {
        return HttpResponse.json({
          reply: "Fallback reply after rate limit.",
          sources: [],
          payer: "oa_fallback",
          fallbackReason: "rate_limited",
        });
      }
      if (/mock fallback 503/i.test(prompt)) {
        return HttpResponse.json({
          reply: "Fallback reply after outage.",
          sources: [],
          payer: "oa_fallback",
          fallbackReason: "provider_error",
        });
      }
      const source = pages()[0];
      const reply =
        "Use gold for Ask badges, with dark text. It reads the same in light and dark.";
      const byok = byokFlagOn() ? getByokSummary?.() : null;
      return HttpResponse.json({
        reply,
        sources: source ? [{ id: source.id, title: source.title }] : [],
        saveable: { ...preview("doc", prompt.slice(0, 80)), content: reply },
        ...(byok ? { payer: "byok" as const } : {}),
      });
    }),
    http.get(`*${R.aiLibraryAudience}`, ({ request }) => {
      if (!on()) return fail(404, "not_found");
      const q = new URL(request.url).searchParams;
      return HttpResponse.json({
        audience: q.get("spaceId")
          ? "space"
          : q.get("folderId")
            ? "folder"
            : "private",
      });
    }),
    http.post(`*${R.aiLibraryCreate}`, async ({ request }) => {
      if (!on()) return fail(404, "not_found");
      const { title } = (await request.json()) as LibraryCreateInput;
      if (title === "Lost") return HttpResponse.error();
      const id = pages()[0]?.id;
      return id
        ? HttpResponse.json({ id }, { status: 201 })
        : fail(503, "ai_unavailable");
    }),
  ];
}
