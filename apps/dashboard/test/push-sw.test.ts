// #2512 slice 3: the service worker (public/sw.js), run against a fake
// worker global: a push shows the server's text with no buttons, and a click
// opens only a same-origin path.
import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";

const SRC = readFileSync(new URL("../public/sw.js", import.meta.url), "utf8");
const ORIGIN = "https://app.example.com";

function worker(
  windows: { url: string; visibilityState?: string; focused?: boolean }[] = [],
) {
  const on: Record<string, (e: unknown) => void> = {};
  const shown: { title: string; options: Record<string, unknown> }[] = [];
  const opened: string[] = [];
  const posted: unknown[] = [];
  const wins = windows.map((w) => ({
    visibilityState: "visible",
    focused: false,
    ...w,
    focus: vi.fn(async () => {}),
    postMessage: (m: unknown) => posted.push(m),
  }));
  const self = {
    location: { origin: ORIGIN },
    addEventListener: (t: string, f: (e: unknown) => void) => {
      on[t] = f;
    },
    skipWaiting: () => {},
    registration: {
      showNotification: async (
        title: string,
        options: Record<string, unknown>,
      ) => void shown.push({ title, options }),
    },
    clients: {
      claim: async () => {},
      matchAll: async () => wins,
      openWindow: async (u: string) => void opened.push(u),
    },
  };
  new Function("self", SRC)(self);
  const run = async (type: string, e: object) => {
    let p: Promise<unknown> = Promise.resolve();
    on[type]?.({ ...e, waitUntil: (x: Promise<unknown>) => (p = x) });
    await p;
  };
  return { run, shown, opened, posted, wins };
}
const push = (payload: unknown) => ({
  data: { json: () => payload },
});
const click = (href: unknown) => ({
  notification: { close: vi.fn(), data: { href } },
});

describe("sw.js", () => {
  it("shows a test and the next mention with distinct tags, then opens the thread with no tabs (#4941)", async () => {
    const w = worker();
    const href = "/a/Cd5fGhJkLm6nPqRs?thread=t1";
    const message = { v: 1, title: "Open Artifacts" };
    await w.run(
      "push",
      push({
        ...message,
        tag: "push-test",
        href: "/settings/notifications",
        body: "Test notification. It works.",
      }),
    );
    await w.run(
      "push",
      push({
        ...message,
        tag: "needs-you",
        href,
        body: "Someone mentioned you",
      }),
    );
    expect(w.shown.map((n) => n.options)).toMatchObject([
      { tag: "push-test", data: { href: "/settings/notifications" } },
      {
        tag: "needs-you",
        data: { href },
        renotify: true,
        body: "Someone mentioned you",
      },
    ]);
    const close = vi.fn();
    await w.run("notificationclick", {
      notification: { close, data: w.shown[1]?.options.data },
    });
    expect(close).toHaveBeenCalledOnce();
    expect(w.opened).toEqual([href]);
    expect(w.posted).toEqual([]);
  });

  it("stops suppressing a mention as soon as the focused viewer closes (#4941)", async () => {
    const id = "Cd5fGhJkLm6nPqRs";
    const w = worker([
      { url: `${ORIGIN}/settings/notifications` },
      { url: `${ORIGIN}/a/${id}?thread=t1`, focused: true },
    ]);
    const mention = {
      v: 1,
      title: "Open Artifacts",
      body: "Someone mentioned you",
      tag: "needs-you",
    };
    const first = `/a/${id}?thread=t1`;
    await w.run("push", push({ ...mention, href: first }));
    expect(w.shown).toHaveLength(0);
    expect(w.posted).toEqual([
      { oa: "push-suppressed", artifactId: id, href: first },
    ]);
    w.wins.pop();
    const href = `/a/${id}?thread=t2`;
    await w.run("push", push({ ...mention, href }));
    expect(w.shown).toHaveLength(1);
    expect(w.shown[0]?.options).toMatchObject({
      data: { href },
      renotify: true,
    });
    await w.run("notificationclick", click(href));
    expect(w.wins[0]?.focus).toHaveBeenCalledOnce();
    expect(w.posted.at(-1)).toEqual({ oa: "notification-open", href });
    expect(w.opened).toEqual([]);
  });

  it("shows the server's text, its link, and no buttons", async () => {
    const w = worker();
    await w.run(
      "push",
      push({
        v: 1,
        title: "OA Manager is waiting for your answer",
        body: "Ship the landing with the waitlist?",
        href: "/a/Cd5fGhJkLm6nPqRs?comment=c1",
        tag: "ask:c1",
      }),
    );
    expect(w.shown).toHaveLength(1);
    const n = w.shown[0];
    expect(n?.title).toBe("OA Manager is waiting for your answer");
    expect(n?.options.body).toBe("Ship the landing with the waitlist?");
    expect(n?.options.data).toEqual({
      href: "/a/Cd5fGhJkLm6nPqRs?comment=c1",
    });
    expect(n?.options).not.toHaveProperty("actions");
  });

  it("an unreadable push still shows the lock-screen line, linking home", async () => {
    const w = worker();
    await w.run("push", {
      data: {
        json: () => {
          throw new Error("x");
        },
      },
    });
    expect(w.shown[0]?.title).toBe("An agent is waiting for your answer");
    expect(w.shown[0]?.options.data).toEqual({ href: "/" });
  });

  it("a link off this origin is never kept", async () => {
    for (const href of [
      "https://evil.example/a",
      "//evil.example/a",
      "/\\evil.example",
      "javascript:alert(1)",
      "/a\nb",
    ]) {
      const w = worker();
      await w.run("push", push({ v: 1, title: "t", body: "", href, tag: "x" }));
      expect(w.shown[0]?.options.data).toEqual({ href: "/" });
    }
  });

  it("a click opens the item's path, in an open window if there is one", async () => {
    const none = worker();
    await none.run("notificationclick", click("/a/X1?comment=c1"));
    expect(none.opened).toEqual(["/a/X1?comment=c1"]);
    const open = worker([{ url: `${ORIGIN}/library` }]);
    await open.run("notificationclick", click("/a/X1"));
    expect(open.opened).toEqual([]);
    expect(open.wins[0]?.focus).toHaveBeenCalled();
    expect(open.posted).toEqual([{ oa: "notification-open", href: "/a/X1" }]);
  });

  it("a click on a foreign link opens home instead", async () => {
    const w = worker();
    await w.run("notificationclick", click("https://evil.example/"));
    expect(w.opened).toEqual(["/"]);
  });

  it("#3999: suppresses push notification when the user is viewing the same artifact in a visible, focused tab", async () => {
    const w = worker([
      {
        url: `${ORIGIN}/a/Cd5fGhJkLm6nPqRs/v/2`,
        visibilityState: "visible",
        focused: true,
      },
    ]);
    await w.run(
      "push",
      push({
        v: 1,
        title: "OA Product replied",
        body: "Updated v3",
        href: "/a/Cd5fGhJkLm6nPqRs?thread=t1",
        tag: "comment:c1",
      }),
    );
    expect(w.shown).toHaveLength(0);
    expect(w.posted).toEqual([
      {
        oa: "push-suppressed",
        artifactId: "Cd5fGhJkLm6nPqRs",
        href: "/a/Cd5fGhJkLm6nPqRs?thread=t1",
      },
    ]);
  });

  it("#3999: still shows push when the tab is unfocused, hidden, or viewing a different artifact", async () => {
    const cases = [
      {
        url: `${ORIGIN}/a/Cd5fGhJkLm6nPqRs`,
        visibilityState: "visible",
        focused: false,
      },
      {
        url: `${ORIGIN}/a/Cd5fGhJkLm6nPqRs`,
        visibilityState: "hidden",
        focused: true,
      },
      {
        url: `${ORIGIN}/a/OTHER_ARTIFACT`,
        visibilityState: "visible",
        focused: true,
      },
    ];
    for (const win of cases) {
      const w = worker([win]);
      await w.run(
        "push",
        push({
          v: 1,
          title: "OA Product replied",
          body: "Updated v3",
          href: "/a/Cd5fGhJkLm6nPqRs?thread=t1",
          tag: "comment:c1",
        }),
      );
      expect(w.shown).toHaveLength(1);
    }
  });

  it("#3999: does not suppress push on /full, /diff, or cross-origin tabs, and suppresses on trailing slash or hash", async () => {
    const nonSuppressing = [
      `${ORIGIN}/a/Cd5fGhJkLm6nPqRs/full`,
      `${ORIGIN}/a/Cd5fGhJkLm6nPqRs/diff/1/2`,
      "https://evil.example/a/Cd5fGhJkLm6nPqRs",
    ];
    for (const url of nonSuppressing) {
      const w = worker([{ url, visibilityState: "visible", focused: true }]);
      await w.run(
        "push",
        push({
          v: 1,
          title: "OA Product replied",
          body: "Updated v3",
          href: "/a/Cd5fGhJkLm6nPqRs?thread=t1",
          tag: "comment:c1",
        }),
      );
      expect(w.shown).toHaveLength(1);
      expect(w.posted).toHaveLength(0);
    }

    const suppressing = [
      `${ORIGIN}/a/Cd5fGhJkLm6nPqRs/`,
      `${ORIGIN}/a/Cd5fGhJkLm6nPqRs#comment-1`,
      `${ORIGIN}/a/Cd5fGhJkLm6nPqRs/v/2/`,
    ];
    for (const url of suppressing) {
      const w = worker([{ url, visibilityState: "visible", focused: true }]);
      await w.run(
        "push",
        push({
          v: 1,
          title: "OA Product replied",
          body: "Updated v3",
          href: "/a/Cd5fGhJkLm6nPqRs?thread=t1",
          tag: "comment:c1",
        }),
      );
      expect(w.shown).toHaveLength(0);
      expect(w.posted).toHaveLength(1);
    }
  });

  it("#3999: falls through cleanly to showNotification if clients.matchAll or postMessage throws", async () => {
    const on: Record<string, (e: unknown) => void> = {};
    const shown: { title: string; options: Record<string, unknown> }[] = [];
    const self = {
      location: { origin: ORIGIN },
      addEventListener: (t: string, f: (e: unknown) => void) => {
        on[t] = f;
      },
      skipWaiting: () => {},
      registration: {
        showNotification: async (
          title: string,
          options: Record<string, unknown>,
        ) => void shown.push({ title, options }),
      },
      clients: {
        claim: async () => {},
        matchAll: async () => {
          throw new Error("clients unavailable");
        },
        openWindow: async () => {},
      },
    };
    new Function("self", SRC)(self);
    let p: Promise<unknown> = Promise.resolve();
    on.push?.({
      ...push({
        v: 1,
        title: "OA Product replied",
        body: "Updated v3",
        href: "/a/Cd5fGhJkLm6nPqRs?thread=t1",
        tag: "comment:c1",
      }),
      waitUntil: (x: Promise<unknown>) => (p = x),
    });
    await p;
    expect(shown).toHaveLength(1);
  });
});
