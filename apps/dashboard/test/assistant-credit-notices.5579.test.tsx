import {
  type ArtifactAgent,
  HOSTED_AI_AGENT_KEY,
  HOSTED_AI_FLAG,
} from "@oa/shared";
import { fixtures } from "@oa/shared/mocks/fixtures";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { createRef } from "react";
import { describe, expect, it, vi } from "vitest";
import { BlankDocAssistantPrompt } from "../src/ai/HostedAiOnboarding";
import { aiQk } from "../src/api/ai";
import { qk } from "../src/api/queries";
import { LibraryAssistant } from "../src/library/assistant/LibraryAssistant";
import { AskAgentComposer } from "../src/viewer/doc/DocBottomBar";
import { installHarness, lastClient, server, wrapper } from "./harness";

installHarness();

const personal = "*/api/v1/me/ai-credits";
const zero = {
  periodKey: "2026-12",
  resetsAt: Date.UTC(2027, 0, 1),
  monthlyAllowanceMicroUsd: 2000000,
  includedRemainingMicroUsd: 0,
  assignedMicroUsd: 0,
  reservedMicroUsd: 0,
  availableMicroUsd: 0,
  workspaceLimited: false,
};
const partial = { ...zero, assignedMicroUsd: 1875, availableMicroUsd: 1875 };
const me = {
  ...fixtures.me,
  canConnect: true,
  user: { ...fixtures.me.user, role: "owner" },
  flags: {
    ...fixtures.me.flags,
    [HOSTED_AI_FLAG]: true,
    "ai.member_credits": true,
  },
  instance: {
    ...fixtures.me.instance,
    hosted: true,
    billing: { tier: "team", status: "active", readOnly: false },
  },
};

function setup(
  blank: boolean,
  read: ReturnType<typeof http.get>,
  write = vi.fn(() => HttpResponse.error()),
  viewer = me,
) {
  const ledger = vi.fn(() => HttpResponse.error());
  // A prior billing visit may have left an exhausted workspace in cache.
  lastClient.setQueryData(aiQk.credits, {
    totalRemainingCredits: 0,
    unmetered: false,
  });
  lastClient.setQueryData(qk.me, viewer);
  server.use(
    read,
    http.get("*/api/v1/billing/ai-credits", ledger),
    http.post(
      blank ? "*/api/v1/artifacts/art_1/ai/ask" : "*/api/v1/ai/library",
      write,
    ),
  );
  render(
    blank ? (
      <BlankDocAssistantPrompt visible artifactId="art_1" />
    ) : (
      <LibraryAssistant
        destination={{ label: "Library", readOnly: false }}
        docs
        slides
        open
        onOpenChange={vi.fn()}
        hidden={false}
        onCreated={vi.fn()}
      />
    ),
    { wrapper },
  );
  // Looked up each time: the Library swaps its compose box out while working.
  const input = () => screen.getByRole("textbox") as HTMLInputElement;
  const submit = () =>
    screen.getByRole("button", {
      name: blank ? "Draft" : /^Send/,
    }) as HTMLButtonElement;
  fireEvent.change(input(), { target: { value: "Private draft" } });
  return { input, submit, ledger, write };
}

describe.each([false, true])(
  "per-member turn credits (blank Doc %s)",
  (blank) => {
    it("keeps the prompt editable on a personal limit and never offers checkout", async () => {
      const { input, submit, ledger, write } = setup(
        blank,
        http.get(personal, () => HttpResponse.json(zero)),
      );
      await screen.findByText("You’ve used all your Assistant credits");
      expect(screen.getByText(/Jan 1, 2027 UTC/)).toBeTruthy();
      expect(input().value).toBe("Private draft");
      expect(input().disabled).toBe(false);
      expect(submit().disabled).toBe(true);
      const { form } = input();
      if (!form) throw new Error("Missing draft form");
      fireEvent.submit(form);
      expect(write).not.toHaveBeenCalled();
      expect(ledger).not.toHaveBeenCalled();
      expect(screen.queryByText(/Buy .* credits/)).toBeNull();
    });
    it("admits a positive fraction, then checks the private reason after a live refusal without replay", async () => {
      let available = true;
      const write = vi.fn(() => {
        available = false;
        return HttpResponse.json(
          {
            error: {
              code: "hosted_ai_credits_exhausted",
              message: "Credits unavailable",
            },
          },
          { status: 402 },
        );
      });
      const { input, submit, ledger } = setup(
        blank,
        http.get(personal, () =>
          HttpResponse.json(
            available
              ? partial
              : { ...partial, availableMicroUsd: 0, workspaceLimited: true },
          ),
        ),
        write,
      );
      await waitFor(() => expect(submit().disabled).toBe(false));
      fireEvent.click(submit());
      await screen.findByText("The workspace has reached its spending limit");
      expect(input().value).toBe("Private draft");
      expect(submit().disabled).toBe(true);
      available = true;
      await lastClient.invalidateQueries({
        queryKey: ["ai", "personal-credits"],
      });
      await waitFor(() => expect(submit().disabled).toBe(false));
      expect(
        screen.queryByText("Assistant couldn’t complete this request."),
      ).toBeNull();
      expect(write).toHaveBeenCalledTimes(1);
      expect(ledger).not.toHaveBeenCalled();
    });
    it("retries a failed read without sending the form", async () => {
      let calls = 0;
      const { input, submit, write } = setup(
        blank,
        http.get(personal, () =>
          ++calls === 1
            ? HttpResponse.error()
            : HttpResponse.json({
                ...partial,
                availableMicroUsd: 1,
                assignedMicroUsd: 1,
              }),
        ),
      );
      await screen.findByText("Couldn’t load credits");
      expect(submit().disabled).toBe(true);
      fireEvent.click(screen.getByText("Retry"));
      await waitFor(() => expect(submit().disabled).toBe(false));
      expect(input().value).toBe("Private draft");
      expect(write).not.toHaveBeenCalled();
    });
  },
);
const HOSTED_AGENT: ArtifactAgent = {
  key: HOSTED_AI_AGENT_KEY,
  name: "Assistant",
  online: true,
  state: "online",
  hosted: true,
  product: "Hosted · DeepSeek v4.1 Flash",
  model: "@cf/deepseek-ai/deepseek-v4.1-flash-1214",
  lastActiveAt: null,
  machine: null,
  folder: null,
  startedAt: null,
  owner: null,
  askState: "listening",
};

it("keeps the active model for a fractional balance and disables all three future choices", async () => {
  const { submit, ledger } = setup(
    true,
    http.get(personal, () => HttpResponse.json(partial)),
  );
  fireEvent.click(screen.getByLabelText("Choose model for this draft"));
  await screen.findByText("Your credits · 0.375 available");
  expect(screen.getByText("Up to 1 credit per reply.")).toBeTruthy();
  expect(
    screen
      .getAllByRole("menuitemradio")
      .map((x) => (x as HTMLButtonElement).disabled),
  ).toEqual([false, true, true, true]);
  expect(screen.getAllByText("Coming soon")).toHaveLength(3);
  expect(screen.queryByText("Shared AI credit pool")).toBeNull();
  expect(screen.queryByText(/Billing →/)).toBeNull();
  expect(submit().disabled).toBe(false);
  expect(ledger).not.toHaveBeenCalled();
});
it("pauses a fully held balance, then unlocks without submitting after settlement", async () => {
  let reserved = 1875;
  const { submit, write } = setup(
    true,
    http.get(personal, () =>
      HttpResponse.json({
        ...partial,
        reservedMicroUsd: reserved,
        availableMicroUsd: 1875 - reserved,
      }),
    ),
  );
  await screen.findByText(/0.375 credit is reserved/);
  expect(screen.queryByText(/used all your Assistant credits/)).toBeNull();
  expect(submit().disabled).toBe(true);
  reserved = 0;
  await lastClient.invalidateQueries({ queryKey: ["ai", "personal-credits"] });
  await waitFor(() => expect(submit().disabled).toBe(false));
  expect(write).not.toHaveBeenCalled();
});
it("guards the live Ask form and preserves the prompt with a workspace denial", async () => {
  const ledger = vi.fn(() => HttpResponse.error()),
    send = vi.fn(() => HttpResponse.error());
  lastClient.setQueryData(qk.me, me);
  server.use(
    http.get(personal, () =>
      HttpResponse.json({
        ...partial,
        availableMicroUsd: 0,
        workspaceLimited: true,
      }),
    ),
    http.get("*/api/v1/billing/ai-credits", ledger),
    http.get("*/api/v1/artifacts/art_doc1/agents", () =>
      HttpResponse.json([HOSTED_AGENT]),
    ),
    http.post("*/api/v1/artifacts/art_doc1/ai/ask", send),
  );
  renderAsk();
  await screen.findByText("The workspace has reached its spending limit");
  const box = screen.getByLabelText("Ask Agent prompt") as HTMLTextAreaElement;
  const input = () => box;
  fireEvent.change(input(), { target: { value: "Tighten section 1" } });
  expect(
    (screen.getByRole("button", { name: /Send/i }) as HTMLButtonElement)
      .disabled,
  ).toBe(true);
  const { form } = input();
  if (!form) throw new Error("Missing Ask form");
  fireEvent.submit(form);
  expect(send).not.toHaveBeenCalled();
  expect(input().value).toBe("Tighten section 1");
  expect(ledger).not.toHaveBeenCalled();
});

it("keeps a partially available balance spendable while explaining the workspace limit", async () => {
  const { submit } = setup(
    true,
    http.get(personal, () =>
      HttpResponse.json({ ...partial, workspaceLimited: true }),
    ),
  );
  await screen.findByText(/workspace spending limit reduces what you can use/);
  expect(submit().disabled).toBe(false);
});
it("never silently drops a live credit refusal if the follow-up read has already recovered", async () => {
  const write = vi.fn(() =>
    HttpResponse.json(
      {
        error: {
          code: "hosted_ai_credits_exhausted",
          message: "Credits unavailable",
        },
      },
      { status: 402 },
    ),
  );
  const { submit, input } = setup(
    false,
    http.get(personal, () => HttpResponse.json(partial)),
    write,
  );
  await waitFor(() => expect(submit().disabled).toBe(false));
  fireEvent.click(submit());
  await screen.findByText("Assistant couldn’t complete this request.");
  expect(input().value).toBe("Private draft");
  fireEvent.change(input(), { target: { value: "A different draft" } });
  expect(
    screen.queryByText("Assistant couldn’t complete this request."),
  ).toBeNull();
  fireEvent.change(input(), { target: { value: "Private draft" } });
  expect(
    screen.queryByText("Assistant couldn’t complete this request."),
  ).toBeNull();
  expect(write).toHaveBeenCalledTimes(1);
});

it.each([0, 1875])(
  "uses only assigned funds when the monthly allowance is zero (%i)",
  async (amount) => {
    const { submit } = setup(
      true,
      http.get(personal, () =>
        HttpResponse.json({
          ...zero,
          monthlyAllowanceMicroUsd: 0,
          assignedMicroUsd: amount,
          availableMicroUsd: amount,
        }),
      ),
    );
    await screen.findByText(
      amount
        ? "0.375 available · New requests use your prepaid credits."
        : "No prepaid credits available",
    );
    expect(submit().disabled).toBe(!amount);
    fireEvent.click(screen.getByLabelText("Choose model for this draft"));
    expect(
      screen.getByText(
        amount
          ? "New requests use your prepaid credits."
          : "No monthly allowance is available right now.",
      ),
    ).toBeTruthy();
    expect(screen.queryByText(/Jan 1, 2027|monthly reset/)).toBeNull();
  },
);
it.each([401, 403, 404])(
  "hides private controls and stale ledger data after a %i response",
  async (status) => {
    const { submit, ledger } = setup(
      true,
      http.get(personal, () => new HttpResponse(null, { status })),
    );
    await waitFor(() => expect(lastClient.isFetching()).toBe(0));
    const picker = screen.queryByLabelText("Choose model for this draft");
    // The global 401 handler clears the signed-in member and picker.
    if (status === 401) expect(picker).toBeNull();
    else fireEvent.click(screen.getByLabelText("Choose model for this draft"));
    expect(submit().disabled).toBe(status === 401);
    expect(
      screen.queryByText(
        /Your credits ·|Shared AI credit pool|Couldn’t load credits|Billing →/,
      ),
    ).toBeNull();
    expect(ledger).not.toHaveBeenCalled();
  },
);

function renderAsk() {
  render(
    <AskAgentComposer
      selection={{
        choice: { kind: "default" },
        setChoice: vi.fn(),
        last: null,
      }}
      artifactId="art_doc1"
      title="Q1 Plan"
      version={1}
      isEmptyDoc={false}
      capturedAnchor={{ kind: "whole", label: "Whole doc" }}
      canMention
      synced
      guest={false}
      mac
      composerRef={createRef()}
      askInputRef={createRef()}
      onClose={vi.fn()}
      onAskPosted={vi.fn()}
    />,
    { wrapper },
  );
}

describe.each(["draft", "blank", "ask"])(
  "personal eligibility on %s",
  (surface) => {
    it.each(["member", "off", "suspended"])(
      "allows a member to use the standard submission path (%s)",
      async (mode) => {
        const viewer = {
          ...me,
          user: { ...me.user, role: "member" },
          flags: { ...me.flags, "ai.member_credits": mode !== "off" },
          instance: {
            ...me.instance,
            billing: {
              ...me.instance.billing,
              status: mode === "suspended" ? "suspended" : "active",
            },
          },
        };
        const read = vi.fn(() => HttpResponse.json(partial));
        let submit: () => HTMLButtonElement;
        if (surface === "ask") {
          lastClient.setQueryData(qk.me, viewer);
          server.use(
            http.get(personal, read),
            http.get("*/api/v1/artifacts/art_doc1/agents", () =>
              HttpResponse.json([HOSTED_AGENT]),
            ),
          );
          renderAsk();
          fireEvent.change(screen.getByLabelText("Ask Agent prompt"), {
            target: { value: "Try it" },
          });
          const send = screen.getByRole("button", {
            name: /Send/i,
          }) as HTMLButtonElement;
          submit = () => send;
        } else {
          const turn = setup(
            surface === "blank",
            http.get(personal, read),
            undefined,
            viewer,
          );
          submit = turn.submit;
          expect(turn.ledger).not.toHaveBeenCalled();
        }
        await waitFor(() => expect(submit().disabled).toBe(false));
        expect(read).toHaveBeenCalledTimes(mode === "member" ? 1 : 0);
      },
    );
  },
);

describe.each(["draft", "blank", "ask"])(
  "live refusal after a stale eligibility check in %s",
  (surface) => {
    it.each([403, 404])(
      "keeps a private response visible after %i and then 402",
      async (status) => {
        let reads = 0;
        let release = () => {};
        const refresh = new Promise<void>((resolve) => {
          release = resolve;
        });
        const read = http.get(personal, async () => {
          if (++reads > 1) await refresh;
          return new HttpResponse(null, { status });
        });
        const write = vi.fn(() =>
          HttpResponse.json(
            {
              error: {
                code: "hosted_ai_credits_exhausted",
                message: "internal billing data",
              },
            },
            { status: 402 },
          ),
        );
        let submit: () => HTMLButtonElement;
        if (surface === "ask") {
          lastClient.setQueryData(qk.me, me);
          server.use(
            read,
            http.get("*/api/v1/artifacts/art_doc1/agents", () =>
              HttpResponse.json([HOSTED_AGENT]),
            ),
            http.post("*/api/v1/artifacts/art_doc1/ai/ask", write),
          );
          renderAsk();
          fireEvent.change(screen.getByLabelText("Ask Agent prompt"), {
            target: { value: "A request" },
          });
          const send = screen.getByRole("button", {
            name: /Send/i,
          }) as HTMLButtonElement;
          submit = () => send;
        } else {
          submit = setup(surface === "blank", read, write).submit;
        }
        await waitFor(() => expect(submit().disabled).toBe(false));
        fireEvent.click(submit());
        await screen.findByText("Checking your credits…");
        release();
        await waitFor(() => expect(submit().disabled).toBe(false));
        expect(reads).toBe(2);
        expect((screen.getByRole("textbox") as HTMLInputElement).disabled).toBe(
          false,
        );
        await screen.findByText("Assistant couldn’t complete this request.");
        expect(
          screen.queryByText(
            /internal billing data|1 credit \/ response|Buy .* credits|Shared AI credit pool/,
          ),
        ).toBeNull();
        expect(write).toHaveBeenCalledTimes(1);
      },
    );
  },
);
