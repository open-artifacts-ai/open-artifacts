// #5705 against the real Worker. Run with and without
// OA_E2E_FLAG_OVERRIDES=search.semantic_library=true: this install has no AI
// or index binding, so both must answer from keywords. Search by meaning
// itself needs the remote bindings and is proven on staging.
import { R } from "@oa/shared";
import {
  APP,
  createToken,
  expect,
  freshEmail,
  loginAs,
  publishViaApi,
  test,
  uniq,
} from "./fixtures";

const on = (process.env.OA_E2E_FLAG_OVERRIDES ?? "").includes(
  "search.semantic_library=true",
);

type Hit = { id: string; matchKind?: string };
async function find(pat: string, q: string, extra = "") {
  const res = await fetch(
    `${APP}${R.search}?q=${encodeURIComponent(q)}${extra}`,
    { headers: { authorization: `Bearer ${pat}` } },
  );
  const body = (await res.json()) as {
    items?: Hit[];
    nextCursor?: string | null;
  };
  return { status: res.status, ...body };
}

test("library search answers from keywords without AI bindings, and only for people with access", async ({
  page,
  member,
  browser,
}) => {
  const word = `boats${uniq()}`;
  const { id } = await publishViaApi(member.pat, {
    title: `Harbour ${word}`,
    format: "markdown",
    content: "# Tides\n\nanchors and ropes",
  });
  const hosted = (await (await page.request.get(`${APP}${R.me}`)).json())
    .instance.hosted;
  expect(hosted).toBe(process.env.OA_E2E_HOSTED === "1");

  await expect
    .poll(async () => (await find(member.pat, `${word} harbour`)).items)
    .toMatchObject([{ id }]);
  const hit = (await find(member.pat, `${word} harbour`)).items?.[0];
  expect(hit).not.toHaveProperty("matchKind");
  // An exact page ID is pinned only with the flag on.
  const byId = await find(member.pat, id);
  expect(byId.items?.map((i) => i.id)).toEqual(on ? [id] : []);

  const context = await browser.newContext();
  try {
    const other = await context.newPage();
    await loginAs(other, freshEmail("other"), "member");
    const pat = await createToken(other);
    for (const q of [`${word} harbour`, id])
      expect(await find(pat, q)).toMatchObject({
        status: 200,
        items: [],
        nextCursor: null,
      });
  } finally {
    await context.close();
  }
  const forged = `&cursor=h.${"0".repeat(32)}.1`;
  expect((await find(member.pat, `${word} harbour`, forged)).status).toBe(400);
  expect((await fetch(`${APP}${R.search}?q=${word}`)).status).toBe(401);
});
