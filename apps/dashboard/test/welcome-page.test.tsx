// #2287: the Welcome page's own script, run in jsdom against a stand-in runtime.

import { welcomePage as welcomeHtml } from "@oa/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const HOST = "https://oa.example.com";

type Progress = {
  agentConnected: boolean;
  firstArtifact: { id: string; title: string } | null;
  commented: boolean;
  agentNamed?: boolean;
  agentName?: string | null;
  mentionReplied?: boolean;
  mentionStalled?: boolean;
  askAnswered?: boolean;
  busConnected?: boolean;
  firstComment?: { artifactId: string; title: string } | null;
  who?: {
    member: true;
    firstName: string | null;
    org: string;
    inviter: string | null;
    teammateCommented: boolean;
    done?: number;
    doneAll?: number;
  };
};
let progress: Progress;
let get: ReturnType<typeof vi.fn>;

const load = async () => {
  const html = welcomeHtml(HOST);
  document.documentElement.innerHTML = html
    .replace(/<script>[\s\S]*<\/script>/, "")
    .replace(/^[\s\S]*?<html[^>]*>/, "")
    .replace(/<\/html>[\s\S]*$/, "");
  const script = /<script>([\s\S]*)<\/script>/.exec(html)?.[1] ?? "";
  (window as unknown as { openArtifacts: unknown }).openArtifacts = {
    ready: Promise.resolve(),
    theme: "dark",
    onTheme: vi.fn(),
    onboarding: { get },
  };
  new Function(script)();
  await vi.advanceTimersByTimeAsync(0);
};
const step = (k: string) =>
  document.querySelector(`[data-step="${k}"]`) as HTMLElement;

beforeEach(() => {
  vi.useFakeTimers();
  progress = { agentConnected: false, firstArtifact: null, commented: false };
  get = vi.fn(async () => progress);
});
afterEach(() => {
  vi.useRealTimers();
  document.documentElement.innerHTML = "";
});

describe("Welcome page", () => {
  it("starts with nothing ticked and takes the viewer's theme", async () => {
    await load();
    expect(get).toHaveBeenCalledTimes(1);
    for (const k of ["connect", "name", "publish", "mention", "ask"])
      expect(step(k).dataset.done).toBe("false");
    expect(document.documentElement.dataset.theme).toBe("dark");
    expect((document.getElementById("all-done") as HTMLElement).hidden).toBe(
      true,
    );
  });

  it("ticks without a reload, and links the published artifact", async () => {
    await load();
    progress = {
      agentConnected: true,
      firstArtifact: { id: "Cd5fGhJkLm6nPqRs", title: "Q4 <b>report</b>" },
      commented: false,
    };
    await vi.advanceTimersByTimeAsync(5000);
    expect(step("connect").dataset.done).toBe("true");
    expect(step("connect").textContent).toContain("Agent connected");
    expect(step("publish").dataset.done).toBe("true");
    const a = step("publish").querySelector("a") as HTMLAnchorElement;
    expect(a.href).toBe(`${HOST}/a/Cd5fGhJkLm6nPqRs`);
    expect(a.target).toBe("_blank");
    expect(a.rel).toBe("noopener");
    // The title is text, never markup.
    expect(a.textContent).toBe("Q4 <b>report</b>");
    expect(step("publish").querySelector("b b")).toBeNull();
    expect(step("name").dataset.done).toBe("false");
    expect(step("mention").dataset.done).toBe("false");
    expect(step("ask").dataset.done).toBe("false");
    expect(document.getElementById("all-done")?.hidden).toBe(true);
  });

  const five: Progress = {
    agentConnected: true,
    firstArtifact: { id: "Cd5fGhJkLm6nPqRs", title: "T" },
    commented: false,
    agentNamed: true,
    agentName: "Atlas",
    mentionReplied: true,
    askAnswered: true,
  };

  it("ticks the three new steps one by one, with the agent's name", async () => {
    await load();
    // Before a name exists, {name} reads "your agent".
    expect(step("mention").textContent).toContain(
      "type @ in a comment and pick your agent. It replies in the thread.",
    );
    expect(step("ask").textContent).toContain(
      "When your agent asks a question on a page, pick an option to answer.",
    );
    progress = { ...five, mentionReplied: false, askAnswered: false };
    await vi.advanceTimersByTimeAsync(5000);
    expect(step("name").dataset.done).toBe("true");
    expect(step("name").textContent).toBe("Named: Atlas");
    expect(step("mention").textContent).toContain("pick Atlas.");
    expect(step("ask").textContent).toContain("When Atlas asks a question");
    progress = { ...five, askAnswered: false };
    await vi.advanceTimersByTimeAsync(5000);
    expect(step("mention").dataset.done).toBe("true");
    expect(step("mention").textContent).toBe("Atlas replied");
    expect(step("ask").dataset.done).toBe("false");
    expect(document.getElementById("all-done")?.hidden).toBe(true);
  });

  it("capitalizes the step 4 done line when there is no name", async () => {
    await load();
    progress = { ...five, agentName: null };
    await vi.advanceTimersByTimeAsync(5000);
    expect(step("mention").textContent).toBe("Your agent replied");
  });

  it("shows the stalled line only while the mention has no reply", async () => {
    // Shown only inside step 4's box, under its hint; out of the page otherwise.
    const stalled = () => document.getElementById("stalled");
    const shown = () => stalled() !== null && stalled()?.hidden === false;
    await load();
    expect(shown()).toBe(false);
    progress = { ...five, mentionReplied: false, mentionStalled: true };
    await vi.advanceTimersByTimeAsync(5000);
    expect(shown()).toBe(true);
    expect(stalled()?.closest('[data-step="mention"]')).not.toBeNull();
    expect(stalled()?.previousElementSibling?.className).toBe("hint");
    expect(stalled()?.textContent).toBe(
      'No reply yet. Your agent may not be listening. Ask it: "Check the bus."',
    );
    progress = { ...five, mentionStalled: true };
    await vi.advanceTimersByTimeAsync(5000);
    expect(shown()).toBe(false);
  });

  it("says it is set when all five are done, then stops asking", async () => {
    await load();
    progress = five;
    await vi.advanceTimersByTimeAsync(5000);
    const line = document.getElementById("all-done") as HTMLElement;
    expect(line.hidden).toBe(false);
    expect(line.textContent).toBe(
      "You're set. Your agent hears your comments and answers them.",
    );
    expect(step("ask").textContent).toBe("Answered");
    const n = get.mock.calls.length;
    await vi.advanceTimersByTimeAsync(20000);
    expect(get).toHaveBeenCalledTimes(n);
  });

  it("keeps asking after a refusal and does not pile up requests", async () => {
    get.mockRejectedValueOnce(new Error("forbidden"));
    await load();
    expect(step("connect").dataset.done).toBe("false");
    await vi.advanceTimersByTimeAsync(5000);
    expect(get).toHaveBeenCalledTimes(2);
  });

  it("stops asking once the shell refuses it", async () => {
    get.mockRejectedValue(
      Object.assign(new Error("no"), { code: "forbidden" }),
    );
    await load();
    await vi.advanceTimersByTimeAsync(120000);
    expect(get).toHaveBeenCalledTimes(1);
  });

  it("asks every 5 s for the first minute, then every 15 s", async () => {
    await load();
    await vi.advanceTimersByTimeAsync(60000);
    const first = get.mock.calls.length;
    expect(first).toBeGreaterThanOrEqual(11);
    await vi.advanceTimersByTimeAsync(60000);
    const next = get.mock.calls.length - first;
    expect(next).toBeGreaterThanOrEqual(3);
    expect(next).toBeLessThanOrEqual(5);
  });

  it("does not ask while the tab is hidden", async () => {
    await load();
    const vis = vi.spyOn(document, "visibilityState", "get");
    vis.mockReturnValue("hidden");
    await vi.advanceTimersByTimeAsync(15000);
    expect(get).toHaveBeenCalledTimes(1);
    vis.mockReturnValue("visible");
    document.dispatchEvent(new Event("visibilitychange"));
    await vi.advanceTimersByTimeAsync(0);
    expect(get).toHaveBeenCalledTimes(2);
  });

  it("Copy copies the shown text and says Copied", async () => {
    const writeText = vi.fn(async (_t: string) => {});
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });
    await load();
    const copy = document.getElementById("copy") as HTMLButtonElement;
    copy.click();
    await vi.advanceTimersByTimeAsync(0);
    expect(writeText).toHaveBeenCalledWith(
      `Set up Open Artifacts for me: follow ${HOST}/llms.txt`,
    );
    expect(copy.textContent).toBe("Copied");
    await vi.advanceTimersByTimeAsync(2000);
    expect(copy.textContent).toBe("Copy");
  });

  it("tabs switch across all 4 v4 app panels and copy buttons copy the right text", async () => {
    const writeText = vi.fn(async (_t: string) => {});
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });
    await load();
    // Tab 1 (default): Claude Desktop (</> Code) with v4 pointer tag + greeting canvas
    expect((document.getElementById("panel-code") as HTMLElement).hidden).toBe(
      false,
    );
    expect(document.getElementById("panel-code")?.textContent).toContain(
      "← Click </>",
    );
    expect(document.getElementById("panel-code")?.textContent).toContain(
      "Documents ▾",
    );

    // Tab 2: Claude (Web / Mobile Chat) with /mcp URL + copyable first prompt
    (document.getElementById("tab-chat") as HTMLElement).click();
    expect((document.getElementById("panel-code") as HTMLElement).hidden).toBe(
      true,
    );
    const chatPanel = document.getElementById("panel-chat") as HTMLElement;
    expect(chatPanel.hidden).toBe(false);
    const chatBtns = chatPanel.querySelectorAll("button[data-copy-prev]");
    expect(chatBtns).toHaveLength(2);
    (chatBtns[0] as HTMLButtonElement).click();
    await vi.advanceTimersByTimeAsync(0);
    expect(writeText).toHaveBeenLastCalledWith(`${HOST}/mcp`);
    (chatBtns[1] as HTMLButtonElement).click();
    await vi.advanceTimersByTimeAsync(0);
    expect(writeText).toHaveBeenLastCalledWith(
      "Publish a private starter page on Open Artifacts introducing what we're working on, and add one quick question for me.",
    );

    // Tab 3: ChatGPT with /mcp URL + copyable first prompt
    (document.getElementById("tab-chatgpt") as HTMLElement).click();
    const gptPanel = document.getElementById("panel-chatgpt") as HTMLElement;
    expect(gptPanel.hidden).toBe(false);
    const gptBtns = gptPanel.querySelectorAll("button[data-copy-prev]");
    expect(gptBtns).toHaveLength(2);
    (gptBtns[1] as HTMLButtonElement).click();
    await vi.advanceTimersByTimeAsync(0);
    expect(writeText).toHaveBeenLastCalledWith(
      "Publish a private starter page on Open Artifacts introducing what we're working on, and add one quick question for me.",
    );

    // Tab 4: Claude Code / Cursor
    (document.getElementById("tab-dev") as HTMLElement).click();
    const devPanel = document.getElementById("panel-dev") as HTMLElement;
    expect(devPanel.hidden).toBe(false);
    (
      devPanel.querySelector("button[data-copy-prev]") as HTMLButtonElement
    ).click();
    await vi.advanceTimersByTimeAsync(0);
    expect(writeText).toHaveBeenLastCalledWith(
      `Set up Open Artifacts for me: follow ${HOST}/llms.txt`,
    );
  });

  it("supports keyboard navigation across Welcome tabs: ArrowLeft wraps from first to last, ArrowRight wraps from last to first, Home/End jump cleanly", async () => {
    await load();
    const tabCode = document.getElementById("tab-code") as HTMLButtonElement;
    const tabChat = document.getElementById("tab-chat") as HTMLButtonElement;
    const tabDev = document.getElementById("tab-dev") as HTMLButtonElement;
    const panelCode = document.getElementById("panel-code") as HTMLElement;
    const panelChat = document.getElementById("panel-chat") as HTMLElement;
    const panelDev = document.getElementById("panel-dev") as HTMLElement;

    // Start on first tab -> ArrowLeft wraps to last tab (tab-dev)
    tabCode.focus();
    tabCode.dispatchEvent(
      new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true }),
    );
    expect(tabDev.getAttribute("aria-selected")).toBe("true");
    expect(tabCode.getAttribute("aria-selected")).toBe("false");
    expect(panelDev.hidden).toBe(false);
    expect(panelCode.hidden).toBe(true);
    expect(document.activeElement).toBe(tabDev);

    // Last tab -> ArrowRight wraps back to first tab (tab-code)
    tabDev.dispatchEvent(
      new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }),
    );
    expect(tabCode.getAttribute("aria-selected")).toBe("true");
    expect(panelCode.hidden).toBe(false);
    expect(panelDev.hidden).toBe(true);
    expect(document.activeElement).toBe(tabCode);

    // First tab -> ArrowRight advances to second tab (tab-chat)
    tabCode.dispatchEvent(
      new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }),
    );
    expect(tabChat.getAttribute("aria-selected")).toBe("true");
    expect(panelChat.hidden).toBe(false);
    expect(document.activeElement).toBe(tabChat);

    // End jumps to last tab; Home jumps to first tab
    tabChat.dispatchEvent(
      new KeyboardEvent("keydown", { key: "End", bubbles: true }),
    );
    expect(tabDev.getAttribute("aria-selected")).toBe("true");
    expect(panelDev.hidden).toBe(false);
    expect(document.activeElement).toBe(tabDev);

    tabDev.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Home", bubbles: true }),
    );
    expect(tabCode.getAttribute("aria-selected")).toBe("true");
    expect(panelCode.hidden).toBe(false);
    expect(document.activeElement).toBe(tabCode);
  });
});

// #2632 (Axe): a name is text. "$&" or "$1" in it is never a replace pattern.
describe("a member's Welcome", () => {
  it("puts names in as they are, $& and $1 included", async () => {
    progress = {
      agentConnected: false,
      firstArtifact: null,
      commented: false,
      agentNamed: true,
      agentName: "R$1D2",
      who: {
        member: true,
        firstName: "A$&B",
        org: "O$'rg",
        inviter: "I$`nv",
        teammateCommented: false,
      },
    };
    await load();
    expect(document.getElementById("title")?.textContent).toBe("Welcome, A$&B");
    expect(document.getElementById("lead")?.textContent).toBe(
      "I$`nv added you to O$'rg. Five steps and your agent is working here with you.",
    );
    expect(document.getElementById("also-hint")?.textContent).toBe(
      "See what O$'rg is working on and leave a comment.",
    );
    expect(document.getElementById("count")?.textContent).toBe("1 of 5 done");
  });

  it("shows #connector to BOTH owners and members, with copyable /mcp URL and first prompt", async () => {
    const writeText = vi.fn(async (_t: string) => {});
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });
    // Owner view: #connector MUST be visible (fixes owner-hidden bug)
    await load();
    const ownerConn = document.getElementById("connector") as HTMLElement;
    expect(ownerConn.hidden).toBe(false);
    expect(ownerConn.textContent).toContain(
      "Using Claude on the web / mobile or ChatGPT instead?",
    );
    expect(ownerConn.querySelector("a")?.getAttribute("href")).toBe(
      "https://docs.open-artifacts.com/getting-started/connect-your-agents#web-and-mobile-apps",
    );
    (document.getElementById("connector-copy") as HTMLElement).click();
    await vi.advanceTimersByTimeAsync(0);
    expect(writeText).toHaveBeenLastCalledWith(`${HOST}/mcp`);
    (document.getElementById("first-prompt-copy") as HTMLElement).click();
    await vi.advanceTimersByTimeAsync(0);
    expect(writeText).toHaveBeenLastCalledWith(
      "Publish a private starter page on Open Artifacts introducing what we're working on, and add one quick question for me.",
    );

    // Member view: #connector is also visible inside Step 1
    progress = {
      agentConnected: false,
      firstArtifact: null,
      commented: false,
      who: {
        member: true,
        firstName: "Ada",
        org: "Acme",
        inviter: null,
        teammateCommented: false,
      },
    };
    await load();
    const c = document.getElementById("connector") as HTMLElement;
    expect(c.hidden).toBe(false);
    expect(c.closest('[data-step="connect"]')).not.toBeNull();
    expect(c.textContent).toContain(
      "Using Claude on the web / mobile or ChatGPT instead?",
    );
    expect(c.querySelector("a")?.getAttribute("href")).toBe(
      "https://docs.open-artifacts.com/getting-started/connect-your-agents#web-and-mobile-apps",
    );
    (document.getElementById("connector-copy") as HTMLElement).click();
    await vi.advanceTimersByTimeAsync(0);
    expect(writeText).toHaveBeenLastCalledWith(`${HOST}/mcp`);
  });

  it("shows copyable first prompt in step 2 when connected via web/mobile chat (busConnected: false)", async () => {
    progress = {
      agentConnected: true,
      firstArtifact: null,
      commented: false,
      busConnected: false,
    };
    await load();
    expect(step("connect").textContent).toContain(
      "Connected via Claude (web / mobile) or ChatGPT",
    );
    expect(step("publish").textContent).toContain(
      "Web and mobile chats do not publish automatically when you connect.",
    );
    expect(step("publish").textContent).toContain(
      "Publish a private starter page on Open Artifacts introducing what we're working on, and add one quick question for me.",
    );
  });

  it("shows the shell's shared count when it sends one", async () => {
    progress = {
      agentConnected: true,
      firstArtifact: null,
      commented: false,
      who: {
        member: true,
        firstName: "Ada",
        org: "Acme",
        inviter: null,
        teammateCommented: false,
        done: 1,
      },
    };
    await load();
    expect(document.getElementById("count")?.textContent).toBe("1 of 5 done");
  });

  it("reads the full count first when the comment step is there (#2953)", async () => {
    progress = {
      agentConnected: true,
      firstArtifact: null,
      commented: false,
      firstComment: { artifactId: "Cd5fGhJkLm6nPqRs", title: "Q" },
      who: {
        member: true,
        firstName: "Ada",
        org: "Acme",
        inviter: null,
        teammateCommented: false,
        done: 1,
        doneAll: 2,
      },
    };
    await load();
    expect(document.getElementById("count")?.textContent).toBe("2 of 6 done");
  });

  it("a person who never connected the bus sees three steps and the done line at three (#2890)", async () => {
    progress = {
      agentConnected: true,
      firstArtifact: { id: "Cd5fGhJkLm6nPqRs", title: "Q" },
      commented: false,
      askAnswered: true,
      busConnected: false,
    };
    await load();
    expect(step("name").hidden).toBe(true);
    expect(step("mention").hidden).toBe(true);
    for (const k of ["connect", "publish", "ask"]) {
      expect(step(k).hidden).toBe(false);
      expect(step(k).dataset.done).toBe("true");
    }
    expect((document.getElementById("all-done") as HTMLElement).hidden).toBe(
      false,
    );
  });

  it("with the bus connected, or no flag from an older shell, all five show", async () => {
    progress = { agentConnected: false, firstArtifact: null, commented: false };
    await load();
    for (const k of ["connect", "name", "publish", "mention", "ask"])
      expect(step(k).hidden).toBe(false);
    progress = { ...progress, busConnected: true };
    await vi.advanceTimersByTimeAsync(5000);
    expect(step("name").hidden).toBe(false);
    expect(step("mention").hidden).toBe(false);
  });

  it("a member who never connected the bus gets 'n of 3 done' and 'Three steps'", async () => {
    progress = {
      agentConnected: true,
      firstArtifact: null,
      commented: false,
      busConnected: false,
      who: {
        member: true,
        firstName: "Ada",
        org: "Acme",
        inviter: "Sam",
        teammateCommented: false,
        done: 1,
      },
    };
    await load();
    expect(document.getElementById("count")?.textContent).toBe("1 of 3 done");
    expect(document.getElementById("lead")?.textContent).toBe(
      "Sam added you to Acme. Three steps and your agent is working here with you.",
    );
  });

  it("the comment step (#2953): hidden from an older shell, shown with firstComment, done line names the page", async () => {
    progress = { agentConnected: false, firstArtifact: null, commented: false };
    await load();
    expect(step("comment").hidden).toBe(true);
    progress = { ...progress, firstComment: null };
    await vi.advanceTimersByTimeAsync(5000);
    expect(step("comment").hidden).toBe(false);
    expect(step("comment").dataset.done).toBe("false");
    expect(step("comment").textContent).toContain("Comment on a page");
    expect(step("comment").textContent).toContain(
      "Select some text on any page and leave a comment, or reply in a thread. It's how you, your team and your agents work on the same page.",
    );
    progress = {
      ...progress,
      firstComment: { artifactId: "Cd5fGhJkLm6nPqRs", title: "Q4 <b>plan</b>" },
    };
    await vi.advanceTimersByTimeAsync(5000);
    expect(step("comment").dataset.done).toBe("true");
    expect(step("comment").textContent).toBe(
      "You commented on Q4 <b>plan</b>.",
    );
    expect(step("comment").querySelector("b b")).toBeNull();
  });

  it("the done line waits for the comment step when the shell sends it (#2953)", async () => {
    progress = {
      agentConnected: true,
      firstArtifact: { id: "Cd5fGhJkLm6nPqRs", title: "Q" },
      commented: false,
      askAnswered: true,
      busConnected: false,
      firstComment: null,
    };
    await load();
    expect((document.getElementById("all-done") as HTMLElement).hidden).toBe(
      true,
    );
    progress = {
      ...progress,
      firstComment: { artifactId: "Cd5fGhJkLm6nPqRs", title: "Q" },
    };
    await vi.advanceTimersByTimeAsync(5000);
    expect((document.getElementById("all-done") as HTMLElement).hidden).toBe(
      false,
    );
  });

  it("a member's lead and count read Four (no bus) or Six (bus) with the comment step (#2953)", async () => {
    const who = {
      member: true as const,
      firstName: "Ada",
      org: "Acme",
      inviter: "Sam",
      teammateCommented: false,
      done: 1,
    };
    progress = {
      agentConnected: true,
      firstArtifact: null,
      commented: false,
      busConnected: false,
      firstComment: null,
      who,
    };
    await load();
    expect(document.getElementById("count")?.textContent).toBe("1 of 4 done");
    expect(document.getElementById("lead")?.textContent).toBe(
      "Sam added you to Acme. Four steps and your agent is working here with you.",
    );
    progress = { ...progress, busConnected: true };
    await vi.advanceTimersByTimeAsync(5000);
    expect(document.getElementById("count")?.textContent).toBe("1 of 6 done");
    expect(document.getElementById("lead")?.textContent).toBe(
      "Sam added you to Acme. Six steps and your agent is working here with you.",
    );
  });

  it("the owner's page puts the agent's name in as it is", async () => {
    progress = {
      agentConnected: false,
      firstArtifact: null,
      commented: false,
      agentNamed: true,
      agentName: "A$&B",
    };
    await load();
    expect(step("mention").textContent).toContain("pick A$&B.");
    expect(step("ask").textContent).toContain("When A$&B asks a question");
  });
});

describe("welcome.html", () => {
  const raw = welcomeHtml("{{x}}");
  const html = welcomeHtml(HOST);

  it("has the approved v4 copy, theme-adaptive Claude Desktop chrome, zero Chat Connector jargon, and no em dashes", () => {
    for (const t of [
      "This is your Open Artifacts instance. Your agents publish pages here, and you read them, comment, and answer their questions.",
      "Connect your AI app in two minutes so it can publish pages here and hear your comments.",
      "Claude Desktop (&lt;/&gt; Code)",
      "Claude (Web / Mobile Chat)",
      "ChatGPT",
      "Claude Code / Cursor",
      "← Click &lt;/&gt;",
      "Documents ▾",
      "Using Claude on the web / mobile or ChatGPT instead?",
      "Publish a private starter page on Open Artifacts introducing what we're working on, and add one quick question for me.",
      "Get started",
      "Publish your first artifact",
      "Name your agent",
      "Your agent will suggest a name. It's what you'll type after @ in comments.",
      "Mention your agent",
      "Open your first page, type @ in a comment and pick your agent. It replies in the thread.",
      "Answer your agent's ask",
      "When your agent asks a question on a page, pick an option to answer.",
      "No reply yet. Your agent may not be listening. Ask it: &quot;Check the bus.&quot;",
      "You can delete this page any time. Nothing else depends on it.",
      "You're set. Your agent hears your comments and answers them.",
      "Agent connected",
    ])
      expect(html).toContain(t);
    expect(raw).not.toContain("\u2014");
    expect(html).not.toMatch(/chat connector/i);
    expect(html).not.toContain("Leave a comment");
    expect(html).not.toContain("Select this sentence");
    expect(html).toContain("--cd-canvas");
    expect(html).toContain("--cd-terracotta");
    expect(html).toContain("cd-pointer-tag");
    expect(html).toContain("cd-greeting");
    expect(html).not.toContain("#181817");
    expect(html).not.toContain("#1f1f1d");
  });

  it("bakes in the origin it is given", () => {
    expect(html).toContain(`follow ${HOST}/llms.txt`);
    expect(html).toContain(`${HOST}/mcp`);
    expect(welcomeHtml(`${HOST}/`)).toContain(`follow ${HOST}/llms.txt`);
    expect(welcomeHtml('https://x"><script>')).not.toContain("<script>alert");
    expect(raw).not.toContain("fetch(");
  });

  it("has four tabs (the first selected), both themes and a phone width", () => {
    expect(html.match(/role="tab"/g)).toHaveLength(4);
    expect(html.match(/aria-selected="true"/g)).toHaveLength(1);
    expect(html).toContain("prefers-color-scheme:dark");
    expect(html).toContain("@media (max-width:420px)");
  });
});
