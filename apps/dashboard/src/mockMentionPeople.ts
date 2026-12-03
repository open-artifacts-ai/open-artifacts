// Mock-only person @mentions, over the shared mocks (which do not serve the
// mention-candidates route or keep `people` yet).
// - POST mention-candidates { q } lists people by the start of a name or of any
//   word in it (never an email), at most 8.
// - A new thread or reply keeps its `people`, and the list shows them.
import { getResponse, type HttpHandler, HttpResponse, http } from "msw";

type Face = {
  kind: "user";
  id: string;
  name: string;
  me: false;
  canRead?: boolean;
  invited?: boolean;
};

export const MOCK_PEOPLE: Face[] = [
  { kind: "user", id: "usr_sam", name: "Sam Rivera", me: false, canRead: true },
  {
    kind: "user",
    id: "usr_samira",
    name: "Samira Okafor",
    me: false,
    canRead: true,
  },
  { kind: "user", id: "usr_maya", name: "Maya Chen", me: false, canRead: true },
  {
    kind: "user",
    id: "usr_priya",
    name: "Priya Nair",
    me: false,
    canRead: true,
  },
  {
    kind: "user",
    id: "usr_tomas",
    name: "Tomas Alvarez",
    me: false,
    canRead: true,
  },
  {
    kind: "user",
    id: "usr_pablo",
    name: "pablo.reyes@mit.edu",
    me: false,
    canRead: true,
    invited: true,
  },
  {
    kind: "user",
    id: "usr_sam_ortiz",
    name: "Sam Ortiz",
    me: false,
    canRead: false,
    invited: true,
  },
];

const matches = (name: string, q: string) =>
  name
    .toLowerCase()
    .split(/\s+/)
    .some((w) => w.startsWith(q.toLowerCase())) ||
  name.toLowerCase().startsWith(q.toLowerCase());

/** A server without #2780: the route is absent (404), so no people are offered. */
export const mentionPeopleAbsentHandlers = (): HttpHandler[] => [
  http.post("*/api/v1/artifacts/:id/mention-candidates", () =>
    HttpResponse.json(
      { error: { code: "not_found", message: "Not found" } },
      { status: 404 },
    ),
  ),
];

/** `next` is every handler after these: they forward to it and add `people`. */
export function mentionPeopleHandlers(next: HttpHandler[]): HttpHandler[] {
  const on = new Map<string, Face[]>();
  const keep = async (request: Request) => {
    const raw = (await request.clone().json()) as {
      people?: string[];
    } & Record<string, unknown>;
    const { people, ...rest } = raw;
    const forward = new Request(request.url, {
      method: "POST",
      headers: request.headers,
      body: JSON.stringify(rest),
    });
    const res = await getResponse(next, forward);
    if (!res?.ok || !people?.length) return res;
    const out = (await res.json()) as {
      id: string;
      comments?: { id: string }[];
    };
    const c = out.comments ? out.comments[0] : out;
    if (!c) return HttpResponse.json(out, { status: res.status });
    const faces = people.flatMap((id) => {
      const f = MOCK_PEOPLE.find((p) => p.id === id);
      return f ? [f] : [];
    });
    on.set(c.id, faces);
    (c as { people?: Face[] }).people = faces;
    return HttpResponse.json(out, { status: res.status });
  };
  return [
    http.post(
      "*/api/v1/artifacts/:id/mention-candidates",
      async ({ request }) => {
        const body = (await request
          .clone()
          .json()
          .catch(() => null)) as {
          q?: string;
          passFor?: unknown;
        } | null;
        if (body?.passFor)
          return (
            (await getResponse(next, request)) ??
            HttpResponse.json({ items: [] })
          );
        const q = body?.q?.trim() ?? "";
        if (q.length > 40)
          return HttpResponse.json(
            {
              error: {
                code: "bad_request",
                message: "q is at most 40 characters",
              },
            },
            { status: 400 },
          );
        const items = q
          ? MOCK_PEOPLE.filter((p) => matches(p.name, q)).slice(0, 8)
          : MOCK_PEOPLE.slice(0, 8);
        return HttpResponse.json({ items });
      },
    ),
    http.post("*/api/v1/artifacts/:id/comments", ({ request }) =>
      keep(request),
    ),
    http.post(
      "*/api/v1/artifacts/:id/comments/:thread/replies",
      ({ request }) => keep(request),
    ),
    http.get("*/api/v1/artifacts/:id/comments", async ({ request }) => {
      const res = await getResponse(next, request);
      if (!res?.ok) return res;
      const list = (await res.json()) as {
        threads: { comments: { id: string; people?: Face[] }[] }[];
      };
      for (const t of list.threads)
        for (const c of t.comments) {
          const own = on.get(c.id);
          if (own) c.people = own;
        }
      return HttpResponse.json(list);
    }),
  ];
}
