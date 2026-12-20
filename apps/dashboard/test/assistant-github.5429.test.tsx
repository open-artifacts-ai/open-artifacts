import { newId, R } from "@oa/shared";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { expect, it } from "vitest";
import { AssistantGithubReads } from "../src/ai/AssistantGithubReads";
import { installHarness, mountHosted, server, wrapper } from "./harness";

installHarness();
const path = `*${R.aiGithubReads}`;
const off = { enabled: false, available: true, revision: null };
const on = { ...off, enabled: true, revision: newId() };
const name = "GitHub repo reads for Assistant";
const show = () => render(<AssistantGithubReads owner="reader" />, { wrapper });
const control = () => screen.findByRole("switch", { name });
it.each([
  [false, true, true, true, true],
  [true, true, true, true, true],
  [false, false, true, true, true],
  [false, true, false, true, true],
  [false, true, true, false, true],
  [false, true, true, true, false],
])(
  "settings hosted=%s assistant=%s search=%s reads=%s connect=%s",
  async (hosted, assistant, search, reads, canConnect) => {
    let requests = 0;
    mountHosted(
      "/settings/agents",
      hosted ? true : { selfHosted: true },
      (m) => ({
        ...m,
        canConnect,
        busOn: true,
        user: { ...m.user, role: "member" },
        flags: {
          ...m.flags,
          "agents.hosted_ai": assistant,
          "agents.consolidated_view": false,
          "ai.tool_search": search,
          "ai.workspace_reads": reads,
        },
      }),
      [
        http.get(path, () => {
          requests++;
          return HttpResponse.json(off);
        }),
      ],
    );
    if (assistant) await screen.findByText("Your built-in assistant");
    else await screen.findByRole("region", { name: "Apps you let in" });
    const visible = !hosted && assistant && search && reads && canConnect;
    if (visible) await control();
    expect(screen.queryByRole("switch", { name }) !== null).toBe(visible);
    expect(requests).toBe(visible ? 1 : 0);
  },
);
it("keeps the previous verified state, blocks duplicate changes and uses the new revision to revoke", async () => {
  const changes: unknown[] = [];
  let finish: ((response: Response) => void) | undefined;
  server.use(
    http.get(path, () => HttpResponse.json(off)),
    http.patch(path, async ({ request }) => {
      changes.push(await request.json());
      if (changes.length === 1)
        return new Promise<Response>((resolve) => {
          finish = resolve;
        });
      return HttpResponse.json({ ...off, revision: newId() });
    }),
  );
  show();
  const toggle = await control();
  expect(toggle.getAttribute("aria-checked")).toBe("false");
  fireEvent.click(screen.getByText("GitHub repo reads"));
  await screen.findByText("Turning on…");
  expect(toggle.hasAttribute("disabled")).toBe(true);
  expect(toggle.getAttribute("aria-checked")).toBe("false");
  fireEvent.click(toggle);
  await waitFor(() => expect(finish).toBeDefined());
  finish?.(HttpResponse.json(on));
  await screen.findByText("On for your Assistant");
  expect(toggle.getAttribute("aria-checked")).toBe("true");
  fireEvent.click(toggle);
  await screen.findByText("Off · Access revoked");
  expect(changes).toEqual([
    { enabled: true, revision: null },
    { enabled: false, revision: on.revision },
  ]);
});
it("hides an uncertain switch, reads the server on recovery and never resends a lost write", async () => {
  let reads = 0;
  let writes = 0;
  server.use(
    http.get(path, () => HttpResponse.json(++reads === 1 ? on : off)),
    http.patch(path, () => {
      writes++;
      return HttpResponse.error();
    }),
  );
  show();
  fireEvent.click(await control());
  const check = await screen.findByRole("button", { name: "Check status" });
  expect(screen.queryByRole("switch", { name })).toBeNull();
  fireEvent.click(check);
  expect((await control()).getAttribute("aria-checked")).toBe("false");
  expect([reads, writes]).toEqual([2, 1]);
});
it.each([true, false])(
  "retains enabled=%s on a definitive refusal",
  async (enabled) => {
    server.use(
      http.get(path, () => HttpResponse.json(enabled ? on : off)),
      http.patch(path, () =>
        HttpResponse.json(
          { error: { code: "forbidden", message: "Denied" } },
          { status: 403 },
        ),
      ),
    );
    show();
    fireEvent.click(await control());
    await screen.findByText(
      enabled
        ? "Couldn’t revoke access. It’s still on."
        : "Couldn’t turn on access. It’s still off.",
    );
    expect((await control()).getAttribute("aria-checked")).toBe(
      String(enabled),
    );
  },
);
it.each([true, false])(
  "without available repositories only allows revocation (enabled=%s)",
  async (enabled) => {
    server.use(
      http.get(path, () =>
        HttpResponse.json({ ...on, enabled, available: false }),
      ),
    );
    show();
    const button = await control();
    expect(button.hasAttribute("disabled")).toBe(!enabled);
  },
);

it("keeps a confirmed revoke disabled while disconnected", async () => {
  let writes = 0;
  server.use(
    http.get(path, () => HttpResponse.json({ ...on, available: false })),
    http.patch(path, () => {
      writes++;
      return HttpResponse.json({ ...off, available: false, revision: newId() });
    }),
  );
  show();
  fireEvent.click(await control());
  await screen.findByText("Off · Access revoked");
  const button = await control();
  expect(button.hasAttribute("disabled")).toBe(true);
  expect(button.getAttribute("aria-checked")).toBe("false");
  fireEvent.click(button);
  fireEvent.click(screen.getByText("GitHub repo reads"));
  expect(writes).toBe(1);
});
