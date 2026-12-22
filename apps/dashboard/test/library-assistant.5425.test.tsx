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
          { error: { code: "conflict", message: "changed" } },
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
