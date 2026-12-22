import { HOSTED_AI_FLAG, type LibraryAudience } from "@oa/shared";
import { fixtures } from "@oa/shared/mocks/fixtures";
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { useState } from "react";
import { describe, expect, it, vi } from "vitest";
import { qk } from "../src/api/queries";
import {
  LibraryAssistant,
  type LibraryDestination,
} from "../src/library/assistant/LibraryAssistant";
import { installHarness, lastClient, server, wrapper } from "./harness";

installHarness();

const me = {
  ...fixtures.me,
  canConnect: true,
  flags: { ...fixtures.me.flags, [HOSTED_AI_FLAG]: true },
};
const draft = {
  format: "doc",
  title: "Badges",
  content: "Use gold.",
  id: "mockPreview11111",
  token: "signed",
};
const shared: LibraryDestination = {
  label: "Q4 Launch",
  folderId: "FldQ4Launch11111",
  readOnly: false,
};

function open(destination: LibraryDestination, onCreated = vi.fn()) {
  lastClient.setQueryData(qk.me, me);
  server.use(
    http.post("*/api/v1/ai/library", () =>
      HttpResponse.json({ reply: "", sources: [], draft }),
    ),
  );
  render(
    <LibraryAssistant
      destination={destination}
      docs
      slides
      open
      onOpenChange={vi.fn()}
      hidden={false}
      onCreated={onCreated}
    />,
    { wrapper },
  );
  return within(screen.getByRole("dialog"));
}

async function preview(panel: ReturnType<typeof open>) {
  fireEvent.change(panel.getByLabelText("Prompt"), {
    target: { value: "Make a doc about badges" },
  });
  fireEvent.click(panel.getByRole("button", { name: /^Send/ }));
  return (await panel.findByRole("button", {
    name: "Create Doc",
  })) as HTMLButtonElement;
}

const audience = (value: () => LibraryAudience | null) =>
  server.use(
    http.get("*/api/v1/ai/library/audience", () => {
      const a = value();
      return a
        ? HttpResponse.json({ audience: a })
        : new HttpResponse(null, { status: 503 });
    }),
  );

describe("who will see a page made by the Library Assistant (#5425)", () => {
  it("says Only me for the member's own Library and needs no tick", async () => {
    const panel = open({ label: "Library", readOnly: false });
    const create = await preview(panel);
    expect(panel.getByText("Library · Only me")).toBeTruthy();
    expect(panel.queryByRole("checkbox")).toBeNull();
    expect(create.disabled).toBe(false);
  });

  it.each([
    ["space", "Shared space", "space"],
    ["folder", "Shared folder", "folder"],
    ["space_folder", "Shared space and folder", "space and folder"],
  ] as const)(
    "names a %s audience and waits for the tick",
    async (value, label, who) => {
      audience(() => value);
      const panel = open(shared);
      const create = await preview(panel);
      await panel.findByText(`Q4 Launch · ${label}`);
      expect(create.disabled).toBe(true);
      fireEvent.click(
        panel.getByRole("checkbox", {
          name: `I understand all ${who} members can access this page.`,
        }),
      );
      expect(create.disabled).toBe(false);
    },
  );

  it("blocks Create while access can't be verified, then recovers", async () => {
    let value: LibraryAudience | null = null;
    audience(() => value);
    const panel = open(shared);
    const create = await preview(panel);
    await panel.findByText("Q4 Launch · Access unavailable");
    expect(panel.getByRole("alert").textContent).toContain(
      "Couldn’t verify who can access this page.",
    );
    expect(create.disabled).toBe(true);
    value = "private";
    fireEvent.click(panel.getByRole("button", { name: "Retry" }));
    await panel.findByText("Q4 Launch · Only me");
    expect(create.disabled).toBe(false);
  });

  it("asks again when the audience changed before the page was written", async () => {
    let value: LibraryAudience = "folder";
    audience(() => value);
    const sent: unknown[] = [];
    server.use(
      http.post("*/api/v1/ai/library/create", async ({ request }) => {
        sent.push(await request.json());
        value = "space_folder";
        return HttpResponse.json(
          {
            error: {
              code: "conflict",
              message: "changed",
              details: { reason: "audience_changed" },
            },
          },
          { status: 409 },
        );
      }),
    );
    const onCreated = vi.fn();
    const panel = open(shared, onCreated);
    await preview(panel);
    fireEvent.click(await panel.findByRole("checkbox"));
    fireEvent.click(panel.getByRole("button", { name: "Create Doc" }));
    await panel.findByText("Q4 Launch · Shared space and folder");
    expect((panel.getByRole("checkbox") as HTMLInputElement).checked).toBe(
      false,
    );
    expect(sent).toEqual([
      expect.objectContaining({ audience: "folder", token: "signed" }),
    ]);
    expect(onCreated).not.toHaveBeenCalled();
  });

  it("is view only where the member can't make pages", async () => {
    const read = vi.fn(() => HttpResponse.json({ audience: "folder" }));
    server.use(http.get("*/api/v1/ai/library/audience", read));
    const panel = open({ ...shared, readOnly: true });
    const create = await preview(panel);
    expect(panel.getByText("View only")).toBeTruthy();
    expect(create.disabled).toBe(true);
    await waitFor(() => expect(lastClient.isFetching()).toBe(0));
    expect(read).not.toHaveBeenCalled();
  });
});

describe("changing a draft's format (#5425)", () => {
  type Reply = () => Response | Promise<Response>;

  /** Records every turn; `redraft` answers the ones that name a format. */
  function turns(redraft: Reply) {
    const sent: { format?: string }[] = [];
    server.use(
      http.post("*/api/v1/ai/library", async ({ request }) => {
        const body = (await request.json()) as { format?: string };
        sent.push(body);
        return body.format
          ? redraft()
          : HttpResponse.json({ reply: "", sources: [], draft });
      }),
    );
    return sent;
  }
  const html: Reply = () =>
    HttpResponse.json({
      reply: "",
      sources: [],
      draft: { ...draft, format: "html", id: "mockPreview22222" },
    });

  async function choose(redraft: Reply, destination = shared) {
    audience(() => "folder");
    const panel = open(destination);
    const sent = turns(redraft);
    await preview(panel);
    fireEvent.click(await panel.findByRole("checkbox"));
    const select = panel.getByLabelText("Format") as HTMLSelectElement;
    fireEvent.change(select, { target: { value: "html" } });
    return { panel, sent, select };
  }

  it("asks first: choosing and keeping send no request", async () => {
    const { panel, sent, select } = await choose(html);
    expect(
      panel.getByText(
        "Redrafting sends another request to your configured model.",
      ),
    ).toBeTruthy();
    expect(panel.getByRole("button", { name: "Redraft as HTML" })).toBeTruthy();
    expect(panel.queryByRole("button", { name: /^Create/ })).toBeNull();
    // The draft on screen is still the Doc.
    expect(panel.getByText("Use gold.")).toBeTruthy();
    const keep = panel.getByRole("button", { name: "Keep Doc" });
    expect(document.activeElement).toBe(keep);
    fireEvent.click(keep);
    expect(select.value).toBe("doc");
    expect(document.activeElement).toBe(select);
    expect((panel.getByRole("checkbox") as HTMLInputElement).checked).toBe(
      false,
    );
    expect(sent).toHaveLength(1);
  });

  it("runs one turn on Redraft and asks for the tick again", async () => {
    const { panel, sent } = await choose(html);
    fireEvent.click(panel.getByRole("button", { name: "Redraft as HTML" }));
    const create = (await panel.findByRole("button", {
      name: "Create HTML",
    })) as HTMLButtonElement;
    await panel.findByText("Q4 Launch · Shared folder");
    expect(create.disabled).toBe(true);
    expect(sent.map((s) => s.format)).toEqual([undefined, "html"]);
    expect(document.activeElement).toBe(panel.getByLabelText("Format"));
  });

  it.each([
    ["the turn fails", () => new HttpResponse(null, { status: 502 })],
    ["Stop", () => new Promise<Response>(() => {})],
  ] as const)("restores the original draft when %s", async (how, reply) => {
    const { panel } = await choose(reply);
    fireEvent.click(panel.getByRole("button", { name: "Redraft as HTML" }));
    if (how === "Stop")
      fireEvent.click(await panel.findByRole("button", { name: "Stop" }));
    await panel.findByRole("button", { name: "Create Doc" });
    expect((panel.getByLabelText("Format") as HTMLSelectElement).value).toBe(
      "doc",
    );
  });

  it("says why when the redraft hits the provider limit", async () => {
    const { panel } = await choose(() =>
      HttpResponse.json(
        { error: { code: "rate_limited", message: "slow" } },
        { status: 429 },
      ),
    );
    fireEvent.click(panel.getByRole("button", { name: "Redraft as HTML" }));
    await panel.findByRole("button", { name: "Create Doc" });
    expect(panel.getByRole("alert").textContent).toContain(
      "Provider limit reached.",
    );
  });
});

describe("creating from the Library Assistant (#5425)", () => {
  const refuse = (status: number, code: string, reason?: string) =>
    HttpResponse.json(
      {
        error: {
          code,
          message: "No.",
          ...(reason ? { details: { reason } } : {}),
        },
      },
      { status },
    );

  /** Keeps its own open state, so closing and reopening is real. */
  function Reopenable() {
    const [isOpen, setOpen] = useState(true);
    return (
      <LibraryAssistant
        destination={shared}
        docs
        slides
        open={isOpen}
        onOpenChange={setOpen}
        hidden={false}
        onCreated={() => {}}
      />
    );
  }

  it("checks a lost create with what was confirmed, not the new audience", async () => {
    let value: LibraryAudience | null = "private";
    audience(() => value);
    const sent: { audience: string }[] = [];
    lastClient.setQueryData(qk.me, me);
    server.use(
      http.post("*/api/v1/ai/library", () =>
        HttpResponse.json({ reply: "", sources: [], draft }),
      ),
      http.post("*/api/v1/ai/library/create", async ({ request }) => {
        sent.push((await request.json()) as { audience: string });
        if (sent.length === 1) return new HttpResponse(null, { status: 503 });
        return refuse(409, "conflict", "audience_changed");
      }),
    );
    render(<Reopenable />, { wrapper });
    const first = within(screen.getByRole("dialog"));
    const create = await preview(first);
    await waitFor(() => expect(create.disabled).toBe(false));
    fireEvent.click(create);
    await first.findByRole("button", { name: "Check status" });

    fireEvent.click(first.getByRole("button", { name: "Close" }));
    value = "folder";
    fireEvent.click(screen.getByRole("button", { name: "Open Assistant" }));
    const again = within(screen.getByRole("dialog"));
    fireEvent.click(again.getByRole("button", { name: "Check status" }));

    const box = (await again.findByRole("checkbox")) as HTMLInputElement;
    expect(sent.map((s) => s.audience)).toEqual(["private", "private"]);
    expect(box.checked).toBe(false);
  });

  it.each([
    ["a trashed folder", 409, "conflict", "parent_in_trash"],
    ["a lost write right", 403, "forbidden", "space_forbidden"],
  ] as const)(
    "stays open and says so for %s",
    async (_n, status, code, why) => {
      server.use(
        http.post("*/api/v1/ai/library/create", () =>
          refuse(status, code, why),
        ),
      );
      const panel = open({ label: "Library", readOnly: false });
      fireEvent.click(await preview(panel));
      await panel.findByRole("alert");
      expect(panel.getByRole("button", { name: "Create Doc" })).toBeTruthy();
    },
  );

  it.each([
    [{ label: "Q4 Launch", folderId: "FldQ4Launch11111" }, "This folder"],
    [{ label: "Design", spaceId: "SpcDesign1111111" }, "This space"],
    [{ label: "Library" }, "Your Library"],
  ] as const)("names what is view only", async (where, what) => {
    lastClient.setQueryData(qk.me, me);
    server.use(
      http.post("*/api/v1/ai/library", () =>
        HttpResponse.json({
          reply: "Gold.",
          sources: [],
          saveable: draft,
        }),
      ),
    );
    render(
      <LibraryAssistant
        destination={{ ...where, readOnly: true }}
        docs
        slides
        open
        onOpenChange={vi.fn()}
        hidden={false}
        onCreated={vi.fn()}
      />,
      { wrapper },
    );
    const panel = within(screen.getByRole("dialog"));
    fireEvent.change(panel.getByLabelText("Prompt"), {
      target: { value: "Which color?" },
    });
    fireEvent.click(panel.getByRole("button", { name: /^Send/ }));
    await panel.findByText(`${what} is view only.`);
  });
});
