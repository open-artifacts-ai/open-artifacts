import { expect, type Page, test } from "@playwright/test";

// #5948: persistent single-thread Library @Assistant panel & Settings Erase row
// against design of record 7np4xorrZUzXG41W v1.
const FLAG_OFF = "flags=agents.hosted_ai,slides.enabled";
const FLAG_ON = "flags=agents.hosted_ai,ai.library_thread,slides.enabled";
const INSTALLS = [
  ["self-hosted", ""],
  ["hosted", "&hosted=solo"],
] as const;

const pill = (page: Page) =>
  page.getByRole("button", { name: /^Open Assistant/ }).first();
const dialog = (page: Page) => page.getByRole("dialog");

async function openPanel(page: Page, url: string) {
  await page.goto(url);
  await pill(page).click();
  await expect(dialog(page)).toBeVisible();
}

for (const [install, q] of INSTALLS) {
  test.describe(`Library thread (${install})`, () => {
    test("flag off keeps the existing one-shot panel and hides Settings Erase", async ({
      page,
    }) => {
      await openPanel(page, `/?${FLAG_OFF}${q}`);
      await expect(dialog(page).getByLabel("Prompt")).toBeVisible();
      await expect(dialog(page).getByLabel("Message @Assistant")).toHaveCount(
        0,
      );

      await page.goto(`/settings/agents?${FLAG_OFF}${q}`);
      await expect(
        page.getByRole("heading", { name: "Your built-in assistant" }),
      ).toBeVisible();
      await expect(page.getByText("Your Library conversation")).toHaveCount(0);
    });

    test("flag on: empty suggestions, send to answer, save answer as page inline", async ({
      page,
    }) => {
      await openPanel(page, `/?${FLAG_ON}${q}`);
      const panel = dialog(page);

      // No "new chat", session switcher, or erase control in the panel.
      await expect(panel.getByText(/new chat/i)).toHaveCount(0);
      await expect(panel.getByText(/erase/i)).toHaveCount(0);

      // Hosted vs self-hosted model control difference only.
      if (install === "hosted") {
        await expect(
          panel.getByRole("button", { name: /model/i }),
        ).toBeVisible();
      } else {
        await expect(panel.getByText(/Self-hosted/)).toBeVisible();
        await expect(panel.getByRole("button", { name: /model/i })).toHaveCount(
          0,
        );
      }

      // Clicking a suggestion fills the composer.
      await panel
        .getByRole("button", { name: "What changed recently?" })
        .click();
      await expect(panel.getByLabel("Message @Assistant")).toHaveValue(
        "What changed recently?",
      );

      // Sending shows the message and resolves to an answer with Save as page.
      await panel.getByRole("button", { name: /^Send/ }).click();
      await expect(
        panel.getByText("This is a sample answer for the mock."),
      ).toBeVisible();
      await panel.getByRole("button", { name: "Save as page" }).click();
      await expect(panel.getByText("Library · Only me")).toBeVisible();
      await panel.getByRole("button", { name: "Create Doc" }).click();

      // Created card appears inline in the thread without closing the panel.
      await expect(panel.locator("a.oa-lib-made")).toBeVisible();
      await expect(panel).toBeVisible();
    });

    test("resumed thread: earlier messages, lost access source, folder chip & shared audience gate", async ({
      page,
    }) => {
      await openPanel(
        page,
        `/f/FldQ4Launch00001?folders=1&${FLAG_ON},folders.enabled&thread=resumed${q}`,
      );
      const panel = dialog(page);
      await expect(
        panel.getByText(
          "Older messages are summarized for @Assistant. You can still read them.",
        ),
      ).toBeVisible();
      await expect(
        panel.getByText("A page you can no longer open"),
      ).toBeVisible();
      await expect(panel.locator(".oa-lib-gone a")).toHaveCount(0);

      // Load earlier messages.
      await panel
        .getByRole("button", { name: "Show earlier messages" })
        .click();
      await expect(panel.getByText("An earlier question")).toBeVisible();

      // Folder context chip can be removed.
      await expect(panel.getByText("Q4 Launch folder")).toBeVisible();
      await panel
        .getByRole("button", { name: "Remove Q4 Launch folder" })
        .click();
      await expect(panel.getByText("Q4 Launch folder")).toHaveCount(0);

      // Save as page in a shared folder gates Create Doc on the access checkbox.
      await panel.getByRole("button", { name: "Save as page" }).click();
      const create = panel.getByRole("button", { name: "Create Doc" });
      await expect(create).toBeDisabled();
      await panel
        .getByRole("checkbox", {
          name: "I understand all folder members can access this page.",
        })
        .check();
      await expect(create).toBeEnabled();
    });

    test("working state: live steps, queued message, and Stop stops the turn", async ({
      page,
    }) => {
      await openPanel(page, `/?${FLAG_ON}&thread=working${q}`);
      const panel = dialog(page);
      await expect(
        panel.getByText("Reading December launch review"),
      ).toBeVisible();
      await expect(panel.getByText("Queued. Goes next.")).toBeVisible();

      await panel.getByRole("button", { name: "Stop" }).click();
      await expect(
        panel.getByText("Stopped. Nothing was saved."),
      ).toBeVisible();
      await expect(
        panel.getByRole("button", { name: "Try again" }),
      ).toBeVisible();
    });

    test("living draft replacement, no-match recovery, agent reply, and error rollbacks", async ({
      page,
    }) => {
      // First draft shows Make it shorter; revised draft hides old body & Make it shorter.
      await openPanel(page, `/?${FLAG_ON}&thread=draft${q}`);
      await expect(
        dialog(page).getByRole("button", { name: "Make it shorter" }),
      ).toBeVisible();

      await openPanel(page, `/?${FLAG_ON}&thread=draft2${q}`);
      await expect(
        dialog(page).getByText("Draft replaced by the one below"),
      ).toBeVisible();
      await expect(dialog(page).getByText("Here is a draft.")).toHaveCount(0);
      await expect(
        dialog(page).getByText("Draft, not saved · updated just now"),
      ).toBeVisible();
      await expect(
        dialog(page).getByRole("button", { name: "Make it shorter" }),
      ).toHaveCount(0);

      // No-match offers Closest page link and Search button before Ask an agent.
      await openPanel(page, `/?${FLAG_ON}&thread=nomatch${q}`);
      await expect(dialog(page).getByText("Closest page")).toBeVisible();
      await expect(
        dialog(page).getByRole("link", { name: "Retention notes, November" }),
      ).toBeVisible();
      await expect(
        dialog(page).getByRole("button", { name: /Search “cancellations”/ }),
      ).toBeVisible();
      await expect(
        dialog(page).getByRole("button", { name: "Ask an agent" }),
      ).toBeVisible();
      await expect(
        dialog(page).getByRole("button", { name: "Draft this page" }),
      ).toBeVisible();

      // Agent is away: away line appears after "Sent to Design. Their reply will show here.".
      await openPanel(page, `/?${FLAG_ON}&thread=sent${q}`);
      const sentOrderOk = await dialog(page).evaluate((el) => {
        const reply = el.querySelector(".oa-lib-reply");
        const away = el.querySelector(".oa-lib-away");
        return Boolean(
          reply &&
            away &&
            reply.compareDocumentPosition(away) &
              Node.DOCUMENT_POSITION_FOLLOWING,
        );
      });
      expect(sentOrderOk).toBe(true);

      // Agent reply lets user target the agent via WhoIsNotified (#6043).
      await openPanel(page, `/?${FLAG_ON}&thread=agent${q}`);
      await dialog(page)
        .getByRole("button", { name: "Reply to Design" })
        .click();
      const notifyTrigger = dialog(page).locator("[data-notify-trigger]");
      await expect(notifyTrigger).toBeVisible();
      await notifyTrigger.click();
      await expect(
        page.locator("[data-notify-menu]").getByText("Design"),
      ).toBeVisible();
      await page.keyboard.press("Escape");

      // Send failure rolls back and keeps composer text.
      await openPanel(page, `/?${FLAG_ON}&threadfail=send${q}`);
      const input = dialog(page).getByLabel("Message @Assistant");
      await input.fill("Keep this message");
      await dialog(page).getByRole("button", { name: /^Send/ }).click();
      await expect(dialog(page).getByRole("alert")).toContainText(
        "Couldn’t send",
      );
      await expect(input).toHaveValue("Keep this message");

      // Load failure offers Retry and uses "Ask a follow-up…" placeholder.
      await openPanel(page, `/?${FLAG_ON}&threadfail=load${q}`);
      await expect(dialog(page).getByRole("alert")).toContainText(
        "Couldn’t load your conversation. Nothing is lost.",
      );
      await expect(
        dialog(page).getByLabel("Message @Assistant"),
      ).toHaveAttribute("placeholder", "Ask a follow-up…");
      await expect(
        dialog(page).getByRole("button", { name: "Retry" }),
      ).toBeVisible();
    });

    test("closed panel pill shows spinner when busy and unread dot that clears on open", async ({
      page,
    }) => {
      await page.goto(`/?${FLAG_ON}&thread=closedbusy${q}`);
      await expect(
        page.getByRole("button", { name: "Open Assistant, working" }),
      ).toBeVisible();
      await expect(pill(page).locator(".oa-lib-spin")).toBeVisible();

      await page.goto(`/?${FLAG_ON}&thread=closed${q}`);
      const unreadPill = page.getByRole("button", {
        name: "Open Assistant, new reply",
      });
      await expect(unreadPill).toBeVisible();
      await expect(unreadPill.locator(".oa-lib-dot")).toBeVisible();
      await unreadPill.click();
      await expect(dialog(page)).toBeVisible();
      await dialog(page).getByRole("button", { name: "Close" }).click();
      await expect(
        page.getByRole("button", { name: "Open Assistant", exact: true }),
      ).toBeVisible();
    });

    test("Settings Erase row confirms, handles failure, and erases history", async ({
      page,
    }) => {
      // Failure path shows alert inside dialog and switches CTA to Try again.
      await page.goto(
        `/settings/agents?${FLAG_ON}&thread=resumed&threadfail=erase${q}`,
      );
      await page.getByRole("button", { name: "Erase history…" }).click();
      const failDialog = page.getByRole("alertdialog");
      await expect(
        failDialog.getByText("Erase your @Assistant history?"),
      ).toBeVisible();
      await failDialog.getByRole("button", { name: "Erase history" }).click();
      await expect(
        failDialog.getByText("Couldn’t erase. Nothing was removed."),
      ).toBeVisible();
      await expect(
        failDialog.getByRole("button", { name: "Try again" }),
      ).toBeVisible();

      // Success path erases, shows toast, and disables Erase button.
      await page.goto(`/settings/agents?${FLAG_ON}&thread=resumed${q}`);
      const eraseBtn = page.getByRole("button", { name: "Erase history…" });
      await expect(eraseBtn).toBeEnabled();
      await eraseBtn.click();
      await page
        .getByRole("alertdialog")
        .getByRole("button", { name: "Erase history" })
        .click();
      await expect(page.getByText("History erased")).toBeVisible();
      // Toast sizes to its content (~138px), not stretched to 200px by .oa-erase > div.
      const toastBox = await page.locator(".oa-toast").boundingBox();
      expect(toastBox?.width ?? 999).toBeLessThan(180);
      await expect(page.getByText("Nothing to erase.")).toBeVisible();
      await expect(eraseBtn).toBeDisabled();
    });
  });
}

for (const [label, viewport] of [
  ["desktop-1280", { width: 1280, height: 800 }],
  ["mobile-390", { width: 390, height: 844 }],
] as const) {
  for (const scheme of ["light", "dark"] as const) {
    test(`layout fits ${label} in ${scheme} mode without overflow`, async ({
      page,
    }) => {
      await page.setViewportSize(viewport);
      await page.emulateMedia({ colorScheme: scheme });
      await openPanel(page, `/?${FLAG_ON}&hosted=solo&thread=draft`);
      const box = await dialog(page).boundingBox();
      expect(box?.x ?? -1).toBeGreaterThanOrEqual(0);
      expect((box?.x ?? 0) + (box?.width ?? 9999)).toBeLessThanOrEqual(
        viewport.width,
      );
      if (viewport.width === 390) {
        await expect(dialog(page).getByLabel("Message @Assistant")).toHaveCSS(
          "font-size",
          "16px",
        );
      }
      // Changing format scrolls Keep Doc and Redraft as Slides cleanly into view.
      await dialog(page).getByLabel("Format").selectOption("slides");
      await expect(
        dialog(page).getByRole("button", { name: "Keep Doc" }),
      ).toBeInViewport({ ratio: 1 });
      await expect(
        dialog(page).getByRole("button", { name: "Redraft as Slides" }),
      ).toBeInViewport({ ratio: 1 });

      // Settings Erase row also fits cleanly without horizontal overflow.
      await page.goto(`/settings/agents?${FLAG_ON}&hosted=solo&thread=resumed`);
      const eraseBtn = page.getByRole("button", { name: "Erase history…" });
      await expect(eraseBtn).toBeVisible();
      const btnBox = await eraseBtn.boundingBox();
      expect((btnBox?.x ?? 0) + (btnBox?.width ?? 9999)).toBeLessThanOrEqual(
        viewport.width,
      );
    });
  }
}

test("failed agent reply never redirects newly typed message to that agent", async ({
  page,
}) => {
  await openPanel(page, `/?${FLAG_ON}&hosted=solo&thread=agent`);
  await page.evaluate(() => {
    const orig = window.fetch.bind(window);
    const sent: Array<{
      prompt: string;
      to?: { name: string };
      targets?: Array<{ name: string }>;
    }> = [];
    let releaseFirst!: () => void;
    const holdFirst = new Promise<void>((r) => {
      releaseFirst = r;
    });
    const w = window as unknown as {
      __sent5948: typeof sent;
      __releaseFirst5948: () => void;
    };
    w.__sent5948 = sent;
    w.__releaseFirst5948 = () => releaseFirst();
    window.fetch = async (input, init) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.href
            : input.url;
      if (
        url.includes("/api/v1/assistant/thread/messages") &&
        (init?.method ?? "GET").toUpperCase() === "POST"
      ) {
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          prompt: string;
          to?: { name: string };
          targets?: Array<{ name: string }>;
        };
        sent.push(body);
        if (sent.length === 1) {
          await holdFirst;
          return new Response(null, { status: 503 });
        }
      }
      return orig(input, init);
    };
  });

  const panel = dialog(page);
  await panel.getByRole("button", { name: "Reply to Design" }).click();
  const input = panel.getByLabel("Message @Assistant");
  await expect(input).toHaveValue("@Design ");
  await input.fill("@Design Check signup spacing");
  await panel.getByRole("button", { name: /^Send/ }).click();

  // Type newer general message while the first reply is still in flight.
  await input.fill("Summarize launch notes");
  await page.evaluate(() => {
    (
      window as unknown as { __releaseFirst5948: () => void }
    ).__releaseFirst5948();
  });

  await expect(panel.getByRole("alert")).toContainText("Couldn’t send");
  await expect(input).toHaveValue("Summarize launch notes");
  await expect(
    panel.locator("[data-notify-trigger] [data-avatar='agent']"),
  ).toHaveCount(0);

  await panel.getByRole("button", { name: /^Send/ }).click();
  await expect
    .poll(() =>
      page.evaluate(
        () =>
          (window as unknown as { __sent5948: unknown[] }).__sent5948.length,
      ),
    )
    .toBe(2);
  const sent = await page.evaluate(
    () =>
      (
        window as unknown as {
          __sent5948: Array<{
            prompt: string;
            to?: { name: string };
            targets?: Array<{ name: string }>;
          }>;
        }
      ).__sent5948,
  );
  expect(sent[0]).toMatchObject({
    prompt: "@Design Check signup spacing",
    targets: [expect.objectContaining({ name: "Design" })],
  });
  expect(sent[1]).toMatchObject({ prompt: "Summarize launch notes" });
  expect(sent[1].to).toBeUndefined();
  expect(sent[1].targets).toBeUndefined();
});

test("shared Create refuses stale draft revision with 409 and resets consent for the new revision", async ({
  page,
}) => {
  await openPanel(
    page,
    `/f/FldQ4Launch00001?folders=1&${FLAG_ON},folders.enabled&hosted=solo&thread=draft`,
  );
  await page.evaluate(() => {
    const orig = window.fetch.bind(window);
    let bumped = false;
    window.fetch = async (input, init) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.href
            : input.url;
      const method = (init?.method ?? "GET").toUpperCase();
      if (
        url.includes("/api/v1/assistant/thread/promote") &&
        method === "POST"
      ) {
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          draftRevision?: number;
        };
        if (body.draftRevision === 1) {
          bumped = true;
          return new Response(
            JSON.stringify({
              error: {
                code: "conflict",
                message: "A newer draft arrived. Review it before creating.",
                details: { reason: "draft_changed", revision: 2 },
              },
            }),
            { status: 409, headers: { "content-type": "application/json" } },
          );
        }
      }
      const res = await orig(input, init);
      if (
        bumped &&
        url.includes("/api/v1/assistant/thread") &&
        !url.includes("/thread/") &&
        method === "GET"
      ) {
        const json = await res.json();
        if (json.draft) {
          json.draft = {
            ...json.draft,
            revision: 2,
            title: "Revised v2 launch note",
            content: "Revised content that must be reviewed first.",
          };
        }
        return new Response(JSON.stringify(json), {
          status: res.status,
          headers: { "content-type": "application/json" },
        });
      }
      return res;
    };
  });

  const panel = dialog(page);
  const create = panel.getByRole("button", { name: "Create Doc" });
  const box = panel.getByRole("checkbox", {
    name: "I understand all folder members can access this page.",
  });
  await box.check();
  await expect(create).toBeEnabled();
  await create.click();

  await expect(panel.getByRole("alert")).toContainText("newer draft");
  await expect(
    panel.getByText("Revised content that must be reviewed first."),
  ).toBeVisible();
  await expect(box).not.toBeChecked();
  await expect(create).toBeDisabled();
});

test("delayed reply targeting a prompt outside the 50-row window previews canonical saveTitle before shared consent", async ({
  page,
}) => {
  await openPanel(
    page,
    `/f/FldQ4Launch00001?folders=1&${FLAG_ON},folders.enabled&hosted=solo&thread=delayed50`,
  );
  await page.evaluate(() => {
    const orig = window.fetch.bind(window);
    const promoted: Array<Record<string, unknown>> = [];
    (window as unknown as { __promoted5948: typeof promoted }).__promoted5948 =
      promoted;
    window.fetch = async (input, init) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.href
            : input.url;
      const method = (init?.method ?? "GET").toUpperCase();
      if (
        url.includes("/api/v1/assistant/thread/promote") &&
        method === "POST"
      ) {
        promoted.push(JSON.parse(String(init?.body ?? "{}")));
      }
      return orig(input, init);
    };
  });

  const panel = dialog(page);
  await expect(panel.getByText("Legal signed off.")).toBeVisible();
  await panel.getByRole("button", { name: "Save as page" }).click();

  const preview = panel.locator(".oa-lib-preview");
  await expect(
    preview.getByText("Confidential Q1 merger brief").first(),
  ).toBeVisible();
  await expect(preview.getByText("Saved answer")).toHaveCount(0);

  await panel
    .getByRole("checkbox", {
      name: "I understand all folder members can access this page.",
    })
    .check();
  await panel.getByRole("button", { name: "Create Doc" }).click();
  await expect
    .poll(() =>
      page.evaluate(
        () =>
          (window as unknown as { __promoted5948: unknown[] }).__promoted5948
            .length,
      ),
    )
    .toBe(1);
  const promoted = await page.evaluate(
    () =>
      (
        window as unknown as {
          __promoted5948: Array<Record<string, unknown>>;
        }
      ).__promoted5948,
  );
  expect(promoted[0]).toMatchObject({
    title: "Confidential Q1 merger brief",
    audience: "folder",
  });
});

test("Stop keeps Create and Discard disabled while in flight and after a failed Stop", async ({
  page,
}) => {
  await openPanel(page, `/?${FLAG_ON}&hosted=solo&thread=draftworking`);
  await page.evaluate(() => {
    const orig = window.fetch.bind(window);
    let releaseStop!: () => void;
    const holdStop = new Promise<void>((r) => {
      releaseStop = r;
    });
    (window as unknown as { __releaseStop5948: () => void }).__releaseStop5948 =
      () => releaseStop();
    window.fetch = async (input, init) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.href
            : input.url;
      const method = (init?.method ?? "GET").toUpperCase();
      if (url.includes("/api/v1/assistant/thread/stop") && method === "POST") {
        await holdStop;
        return new Response(null, { status: 503 });
      }
      return orig(input, init);
    };
  });

  const panel = dialog(page);
  const create = panel.getByRole("button", { name: "Create Doc" });
  const discard = panel.getByRole("button", { name: "Discard" });
  const stopBtn = panel.getByRole("button", { name: "Stop" });

  await expect(stopBtn).toBeVisible();
  await expect(create).toBeDisabled();
  await expect(discard).toBeDisabled();

  await stopBtn.click();
  // While Stop is in flight, Create and Discard stay disabled.
  await expect(create).toBeDisabled();
  await expect(discard).toBeDisabled();

  // When Stop fails, server is still working so Create and Discard remain disabled.
  await page.evaluate(() => {
    (
      window as unknown as { __releaseStop5948: () => void }
    ).__releaseStop5948();
  });
  await expect(panel.getByRole("alert")).toContainText("Couldn’t stop");
  await expect(create).toBeDisabled();
  await expect(discard).toBeDisabled();
});

test.describe("mobile 390px touch targets", () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true });

  test("Show earlier messages, chip remove, and Settings Erase keep >=44px touch targets", async ({
    page,
  }) => {
    await openPanel(
      page,
      `/f/FldQ4Launch00001?folders=1&${FLAG_ON},folders.enabled&hosted=solo&thread=resumed`,
    );
    const panel = dialog(page);

    const measureTouchTarget = async (locator: ReturnType<Page["locator"]>) =>
      locator.evaluate((el) => {
        const rect = el.getBoundingClientRect();
        const after = getComputedStyle(el, "::after");
        const afterH = Number.parseFloat(after.height) || rect.height;
        const afterW = Number.parseFloat(after.width) || rect.width;
        const cx = rect.left + rect.width / 2;
        const cy = rect.top + rect.height / 2;
        const topHit = document.elementFromPoint(cx, cy - 20);
        const botHit = document.elementFromPoint(cx, cy + 20);
        return {
          afterH,
          afterW,
          topHitsSelf: topHit === el || el.contains(topHit),
          botHitsSelf: botHit === el || el.contains(botHit),
        };
      });

    // Scroll trail to top so Show earlier messages is visible and tappable.
    await panel.locator(".oa-lib-trail").evaluate((el) => {
      el.scrollTop = 0;
    });
    const older = await measureTouchTarget(
      panel.getByRole("button", { name: "Show earlier messages" }),
    );
    expect(older.afterH).toBeGreaterThanOrEqual(44);
    expect(older.topHitsSelf).toBe(true);
    expect(older.botHitsSelf).toBe(true);

    const chipRemove = await measureTouchTarget(
      panel.getByRole("button", { name: "Remove Q4 Launch folder" }),
    );
    expect(chipRemove.afterH).toBeGreaterThanOrEqual(44);
    expect(chipRemove.afterW).toBeGreaterThanOrEqual(44);
    expect(chipRemove.topHitsSelf).toBe(true);
    expect(chipRemove.botHitsSelf).toBe(true);

    // Settings Erase button also keeps >=44px touch height on 390px touch.
    await page.goto(`/settings/agents?${FLAG_ON}&hosted=solo&thread=resumed`);
    const eraseBtn = page.getByRole("button", { name: "Erase history…" });
    await eraseBtn.scrollIntoViewIfNeeded();
    const erase = await measureTouchTarget(eraseBtn);
    expect(erase.afterH).toBeGreaterThanOrEqual(44);
    expect(erase.topHitsSelf).toBe(true);
    expect(erase.botHitsSelf).toBe(true);
  });
});

test("selecting a page in Library shows a removable page chip and sends context.pageIds", async ({
  page,
}) => {
  await page.goto(`/?${FLAG_ON}&hosted=solo`);
  await page.getByRole("button", { name: "Select", exact: true }).click();
  const firstCheckbox = page
    .locator('input[type="checkbox"][aria-label^="Select "]')
    .first();
  await expect(firstCheckbox).toBeVisible();
  const label = (await firstCheckbox.getAttribute("aria-label")) ?? "";
  const title = label.replace(/^Select /, "");
  await firstCheckbox.check();

  // Pill stays accessible while pages are selected.
  await expect(pill(page)).toBeVisible();
  await pill(page).click();
  const panel = dialog(page);
  const chip = panel.locator(".oa-lib-chip").filter({ hasText: title });
  await expect(chip).toBeVisible();
  await expect(chip).toHaveAttribute("title", title);
  const removeBtn = panel.getByRole("button", { name: `Remove ${title}` });
  await expect(removeBtn).toBeVisible();

  // Long page titles stay clamped to <=260px (#6078 DoR v2) with ellipsis and keep the remove button inside.
  const chipLayout = await chip.evaluate((el) => {
    const span = el.querySelector(":scope > span") as HTMLElement | null;
    const btn = el.querySelector("button") as HTMLElement | null;
    if (span) {
      span.textContent =
        "Extremely Long Page Title That Should Truncate With An Ellipsis Inside The Chip";
    }
    const chipRect = el.getBoundingClientRect();
    const btnRect = btn?.getBoundingClientRect();
    const spanStyle = span ? getComputedStyle(span) : null;
    return {
      width: chipRect.width,
      height: chipRect.height,
      btnInside: btnRect ? btnRect.right <= chipRect.right + 1 : false,
      overflow: spanStyle?.overflow,
      textOverflow: spanStyle?.textOverflow,
      whiteSpace: spanStyle?.whiteSpace,
    };
  });
  expect(chipLayout.width).toBeLessThanOrEqual(260.5);
  expect(chipLayout.height).toBeLessThanOrEqual(24);
  expect(chipLayout.btnInside).toBe(true);
  expect(chipLayout.overflow).toBe("hidden");
  expect(chipLayout.textOverflow).toBe("ellipsis");
  expect(chipLayout.whiteSpace).toBe("nowrap");

  // Failed send + Retry preserves context.pageIds even after moving on in the composer.
  await page.evaluate(() => {
    const orig = window.fetch.bind(window);
    const payloads: Array<Record<string, unknown>> = [];
    let releaseFirst!: () => void;
    const gate = new Promise<void>((r) => {
      releaseFirst = r;
    });
    let calls = 0;
    const win = window as unknown as {
      __pageRetryPayloads: Array<Record<string, unknown>>;
      __releasePageFirst: () => void;
    };
    win.__pageRetryPayloads = payloads;
    win.__releasePageFirst = () => releaseFirst();
    window.fetch = async (input, init) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.href
            : input.url;
      const method = (init?.method ?? "GET").toUpperCase();
      if (
        url.includes("/api/v1/assistant/thread/messages") &&
        method === "POST"
      ) {
        payloads.push(JSON.parse(String(init?.body ?? "{}")));
        calls += 1;
        if (calls === 1) {
          await gate;
          return new Response(JSON.stringify({ error: "unavailable" }), {
            status: 503,
            headers: { "content-type": "application/json" },
          });
        }
      }
      return orig(input, init);
    };
  });

  const input = panel.getByLabel("Message @Assistant");
  await input.fill("Summarize this page");
  await panel.getByRole("button", { name: /^Send/ }).click();
  await expect
    .poll(() =>
      page.evaluate(
        () =>
          (window as unknown as { __pageRetryPayloads: unknown[] })
            .__pageRetryPayloads.length,
      ),
    )
    .toBe(1);
  await input.fill("Next question");
  await page.evaluate(() =>
    (
      window as unknown as { __releasePageFirst: () => void }
    ).__releasePageFirst(),
  );
  await expect(panel.getByRole("button", { name: "Retry" })).toBeVisible();
  await removeBtn.click();
  await panel.getByRole("button", { name: "Retry" }).click();
  await expect
    .poll(() =>
      page.evaluate(
        () =>
          (window as unknown as { __pageRetryPayloads: unknown[] })
            .__pageRetryPayloads.length,
      ),
    )
    .toBe(2);
  const payloads = await page.evaluate(
    () =>
      (
        window as unknown as {
          __pageRetryPayloads: Array<{
            prompt?: string;
            context?: { pageIds?: string[] };
          }>;
        }
      ).__pageRetryPayloads,
  );
  expect(payloads[0]?.context?.pageIds?.length).toBe(1);
  expect(payloads[1]).toMatchObject({
    prompt: "Summarize this page",
    context: { pageIds: payloads[0]?.context?.pageIds },
  });
});

// #5999: failed send scrolls the "Couldn’t send" row (Retry + Dismiss) fully into view,
// at 1280px and 390px, in light & dark, self-hosted & hosted, including tall conversations.
async function expectRowFullyInTrailAndViewport(
  panel: ReturnType<Page["locator"]>,
) {
  const alertRow = panel
    .locator(".oa-lib-trail .oa-lib-result[role='alert']")
    .last();
  const retryBtn = alertRow.getByRole("button", { name: "Retry" });
  const dismissBtn = alertRow.getByRole("button", { name: "Dismiss" });
  await expect(alertRow).toBeVisible();
  await expect(alertRow).toContainText("Couldn’t send");
  await expect(alertRow).toBeInViewport({ ratio: 1 });
  await expect(retryBtn).toBeInViewport({ ratio: 1 });
  await expect(dismissBtn).toBeInViewport({ ratio: 1 });

  const geom = await panel.evaluate((el) => {
    const trail = el.querySelector(".oa-lib-trail");
    const rows = el.querySelectorAll(
      ".oa-lib-trail .oa-lib-result[role='alert']",
    );
    const row = rows[rows.length - 1];
    if (!trail || !row) return null;
    const tRect = trail.getBoundingClientRect();
    const rRect = row.getBoundingClientRect();
    const retry = Array.from(row.querySelectorAll("button")).find(
      (b) => b.textContent?.trim() === "Retry",
    );
    const retryRect = retry?.getBoundingClientRect();
    return {
      trailScrollable: trail.scrollHeight > trail.clientHeight,
      rowTopClearance: rRect.top - tRect.top,
      rowBottomClearance: tRect.bottom - rRect.bottom,
      rowRightClearance: tRect.right - rRect.right,
      retryTopClearance: retryRect ? retryRect.top - tRect.top : -1,
      retryBottomClearance: retryRect ? tRect.bottom - retryRect.bottom : -1,
    };
  });
  expect(geom).not.toBeNull();
  expect(geom?.trailScrollable).toBe(true);
  expect(geom?.rowTopClearance).toBeGreaterThanOrEqual(0);
  expect(geom?.rowBottomClearance).toBeGreaterThanOrEqual(0);
  expect(geom?.rowRightClearance).toBeGreaterThanOrEqual(0);
  expect(geom?.retryTopClearance).toBeGreaterThanOrEqual(0);
  expect(geom?.retryBottomClearance).toBeGreaterThanOrEqual(0);
}

for (const [install, q] of INSTALLS) {
  for (const [label, viewport] of [
    ["desktop-1280", { width: 1280, height: 800 }],
    ["mobile-390", { width: 390, height: 844 }],
  ] as const) {
    for (const scheme of ["light", "dark"] as const) {
      test(`failed send scrolls Retry row fully into view in tall thread (${install}, ${label}, ${scheme})`, async ({
        page,
      }) => {
        await page.setViewportSize(viewport);
        await page.emulateMedia({ colorScheme: scheme });
        await page.addInitScript(() => {
          const orig = window.fetch.bind(window);
          const now = Date.now();
          const entries = Array.from({ length: 16 }, (_, idx) => {
            const seq = idx + 1;
            const isUser = seq % 2 === 1;
            const turn = Math.ceil(seq / 2);
            return {
              id: `tallEntry${String(seq).padStart(7, "0")}`,
              seq,
              role: isUser ? "user" : "assistant",
              body: isUser
                ? `Launch question ${turn}: what changed in milestone ${turn}?`
                : `Milestone ${turn} wrapped on schedule. Sign-in latency dropped, docs shipped, and the review notes are linked in Launch.`,
              ...(isUser
                ? { status: "answered" }
                : { replyTo: seq - 1, saveable: seq === 16 }),
              createdAt: new Date(now - (20 - seq) * 60_000).toISOString(),
            };
          });
          const resolvers: Array<() => void> = [];
          let postCount = 0;
          const w = window as unknown as {
            __postCount5999: () => number;
            __releaseNext5999: () => void;
          };
          w.__postCount5999 = () => postCount;
          w.__releaseNext5999 = () => {
            const next = resolvers.shift();
            if (next) next();
          };
          window.fetch = async (input, init) => {
            const url =
              typeof input === "string"
                ? input
                : input instanceof URL
                  ? input.href
                  : input.url;
            const method = (
              init?.method ?? (input instanceof Request ? input.method : "GET")
            ).toUpperCase();
            if (
              url.includes("/api/v1/assistant/thread") &&
              !url.includes("/thread/") &&
              method === "GET"
            ) {
              return new Response(
                JSON.stringify({
                  status: "answered",
                  entries,
                  hasEarlier: false,
                  summarized: false,
                  draft: null,
                  steps: [],
                  pending: [],
                  unread: false,
                  empty: false,
                }),
                {
                  status: 200,
                  headers: { "content-type": "application/json" },
                },
              );
            }
            if (
              url.includes("/api/v1/assistant/thread/messages") &&
              method === "POST"
            ) {
              postCount += 1;
              await new Promise<void>((resolve) => {
                resolvers.push(resolve);
              });
              return new Response(null, { status: 503 });
            }
            return orig(input, init);
          };
        });

        await openPanel(page, `/?${FLAG_ON}${q}`);
        const panel = dialog(page);
        await expect(
          panel.getByText("Milestone 8 wrapped on schedule.", { exact: false }),
        ).toBeVisible();

        const trail = panel.locator(".oa-lib-trail");
        const isTall = await trail.evaluate(
          (el) => el.scrollHeight > el.clientHeight + 100,
        );
        expect(isTall).toBe(true);

        // 1. At the bottom of a tall conversation: send, type a follow-up, let first send fail.
        const input = panel.getByLabel("Message @Assistant");
        await input.fill("Compare launch notes for Q4");
        await panel.getByRole("button", { name: /^Send/ }).click();
        await expect
          .poll(() =>
            page.evaluate(() =>
              (
                window as unknown as { __postCount5999: () => number }
              ).__postCount5999(),
            ),
          )
          .toBe(1);
        await input.fill("Draft a summary for Monday");

        await page.evaluate(() =>
          (
            window as unknown as { __releaseNext5999: () => void }
          ).__releaseNext5999(),
        );
        await expectRowFullyInTrailAndViewport(panel);
        await expect(input).toHaveValue("Draft a summary for Monday");

        // 2. Manual scroll-up stays put while reading older messages and editing composer.
        await trail.evaluate((el) => {
          el.scrollTop = 0;
        });
        await input.fill("Draft a shorter summary for Monday");
        const stayedAtTop = await trail.evaluate((el) => el.scrollTop);
        expect(stayedAtTop).toBe(0);

        // 3. Clicking Retry while scrolled up (scroll back to Retry, click, scroll up, fail again)
        // reliably brings the new failed row back into view.
        const retryBtn = panel.getByRole("button", { name: "Retry" });
        await retryBtn.scrollIntoViewIfNeeded();
        await retryBtn.click();
        await expect
          .poll(() =>
            page.evaluate(() =>
              (
                window as unknown as { __postCount5999: () => number }
              ).__postCount5999(),
            ),
          )
          .toBe(2);
        await trail.evaluate((el) => {
          el.scrollTop = 0;
        });
        await page.evaluate(() =>
          (
            window as unknown as { __releaseNext5999: () => void }
          ).__releaseNext5999(),
        );
        await expectRowFullyInTrailAndViewport(panel);
      });
    }
  }
}

for (const [install, q] of INSTALLS) {
  for (const [label, viewport] of [
    ["desktop-1280", { width: 1280, height: 800 }],
    ["mobile-390", { width: 390, height: 844 }],
  ] as const) {
    test(`delayed Show earlier messages settling after a failed send keeps Retry in view (${install}, ${label})`, async ({
      page,
    }) => {
      await page.setViewportSize(viewport);
      await page.addInitScript(() => {
        const orig = window.fetch.bind(window);
        const now = Date.now();
        const makeEntries = (startSeq: number, count: number, prefix: string) =>
          Array.from({ length: count }, (_, idx) => {
            const seq = startSeq + idx;
            const isUser = seq % 2 === 1;
            const turn = Math.ceil((idx + 1) / 2);
            return {
              id: `${prefix}${String(seq).padStart(7, "0")}`,
              seq,
              role: isUser ? "user" : "assistant",
              body: isUser
                ? `${prefix} question ${turn}: what changed in milestone ${turn}?`
                : `${prefix} milestone ${turn} wrapped on schedule. Sign-in latency dropped, docs shipped, and the review notes are linked in Launch.`,
              ...(isUser ? { status: "answered" } : { replyTo: seq - 1 }),
              createdAt: new Date(now - (40 - seq) * 60_000).toISOString(),
            };
          });
        const recentEntries = makeEntries(11, 16, "recent");
        const earlierEntries = makeEntries(1, 10, "earlier");
        let earlierCount = 0;
        let postCount = 0;
        let releaseEarlier!: () => void;
        let releaseSend!: () => void;
        const w = window as unknown as {
          __earlierCount5999: () => number;
          __postCount5999: () => number;
          __releaseEarlier5999: () => void;
          __releaseSend5999: () => void;
        };
        w.__earlierCount5999 = () => earlierCount;
        w.__postCount5999 = () => postCount;
        w.__releaseEarlier5999 = () => releaseEarlier?.();
        w.__releaseSend5999 = () => releaseSend?.();

        window.fetch = async (input, init) => {
          const url =
            typeof input === "string"
              ? input
              : input instanceof URL
                ? input.href
                : input.url;
          const method = (
            init?.method ?? (input instanceof Request ? input.method : "GET")
          ).toUpperCase();
          if (
            url.includes("/api/v1/assistant/thread") &&
            !url.includes("/thread/") &&
            method === "GET"
          ) {
            if (url.includes("before=")) {
              earlierCount += 1;
              await new Promise<void>((resolve) => {
                releaseEarlier = resolve;
              });
              return new Response(
                JSON.stringify({
                  status: "answered",
                  entries: earlierEntries,
                  hasEarlier: false,
                  summarized: false,
                  draft: null,
                  steps: [],
                  pending: [],
                  unread: false,
                  empty: false,
                }),
                {
                  status: 200,
                  headers: { "content-type": "application/json" },
                },
              );
            }
            return new Response(
              JSON.stringify({
                status: "answered",
                entries: recentEntries,
                hasEarlier: true,
                summarized: false,
                draft: null,
                steps: [],
                pending: [],
                unread: false,
                empty: false,
              }),
              { status: 200, headers: { "content-type": "application/json" } },
            );
          }
          if (
            url.includes("/api/v1/assistant/thread/messages") &&
            method === "POST"
          ) {
            postCount += 1;
            await new Promise<void>((resolve) => {
              releaseSend = resolve;
            });
            return new Response(null, { status: 503 });
          }
          return orig(input, init);
        };
      });

      await openPanel(page, `/?${FLAG_ON}${q}`);
      const panel = dialog(page);
      await expect(
        panel.getByText("recent milestone 8 wrapped on schedule.", {
          exact: false,
        }),
      ).toBeVisible();

      // 1. Scroll to top and trigger Show earlier messages (held in flight).
      const trail = panel.locator(".oa-lib-trail");
      await trail.evaluate((el) => {
        el.scrollTop = 0;
      });
      await panel
        .getByRole("button", { name: "Show earlier messages" })
        .click();
      await expect
        .poll(() =>
          page.evaluate(() =>
            (
              window as unknown as { __earlierCount5999: () => number }
            ).__earlierCount5999(),
          ),
        )
        .toBe(1);

      // 2. While Show earlier is still in flight, send a message, type a follow-up, and let send fail.
      const input = panel.getByLabel("Message @Assistant");
      await input.fill("Compare Q4 launch checklists");
      await panel.getByRole("button", { name: /^Send/ }).click();
      await expect
        .poll(() =>
          page.evaluate(() =>
            (
              window as unknown as { __postCount5999: () => number }
            ).__postCount5999(),
          ),
        )
        .toBe(1);
      await input.fill("Next message");
      await page.evaluate(() =>
        (
          window as unknown as { __releaseSend5999: () => void }
        ).__releaseSend5999(),
      );
      await expectRowFullyInTrailAndViewport(panel);

      // 3. Now delayed Show earlier resolves and prepends 10 older rows -> Retry row must STAY in view!
      await page.evaluate(() =>
        (
          window as unknown as { __releaseEarlier5999: () => void }
        ).__releaseEarlier5999(),
      );
      await expect(
        panel.getByText("earlier question 1:", { exact: false }),
      ).toBeAttached();
      await expectRowFullyInTrailAndViewport(panel);
    });

    test(`mid-list failed send scrolls Retry row into view with zero subpixel clip (${install}, ${label})`, async ({
      page,
    }) => {
      await page.setViewportSize(viewport);
      await page.addInitScript(() => {
        const orig = window.fetch.bind(window);
        const now = Date.now();
        const entries = Array.from({ length: 12 }, (_, idx) => {
          const seq = idx + 1;
          const isUser = seq % 2 === 1;
          const turn = Math.ceil(seq / 2);
          return {
            id: `midEntry${String(seq).padStart(7, "0")}`,
            seq,
            role: isUser ? "user" : "assistant",
            body: isUser
              ? `Mid question ${turn}: summarize milestone ${turn}`
              : `Milestone ${turn} shipped with updated telemetry, review links, and release notes.`,
            ...(isUser ? { status: "answered" } : { replyTo: seq - 1 }),
            createdAt: new Date(now - (20 - seq) * 60_000).toISOString(),
          };
        });
        const resolvers: Array<() => void> = [];
        let postCount = 0;
        const w = window as unknown as {
          __midPostCount5999: () => number;
          __releaseMidFirst5999: () => void;
        };
        w.__midPostCount5999 = () => postCount;
        w.__releaseMidFirst5999 = () => {
          const first = resolvers.shift();
          if (first) first();
        };
        window.fetch = async (input, init) => {
          const url =
            typeof input === "string"
              ? input
              : input instanceof URL
                ? input.href
                : input.url;
          const method = (
            init?.method ?? (input instanceof Request ? input.method : "GET")
          ).toUpperCase();
          if (
            url.includes("/api/v1/assistant/thread") &&
            !url.includes("/thread/") &&
            method === "GET"
          ) {
            return new Response(
              JSON.stringify({
                status: "answered",
                entries,
                hasEarlier: false,
                summarized: false,
                draft: null,
                steps: [],
                pending: [],
                unread: false,
                empty: false,
              }),
              { status: 200, headers: { "content-type": "application/json" } },
            );
          }
          if (
            url.includes("/api/v1/assistant/thread/messages") &&
            method === "POST"
          ) {
            postCount += 1;
            await new Promise<void>((resolve) => {
              resolvers.push(resolve);
            });
            return new Response(null, { status: 503 });
          }
          return orig(input, init);
        };
      });

      await openPanel(page, `/?${FLAG_ON}${q}`);
      const panel = dialog(page);
      await expect(
        panel.getByText("Milestone 6 shipped with updated telemetry", {
          exact: false,
        }),
      ).toBeVisible();

      const input = panel.getByLabel("Message @Assistant");
      // 1. Send message A (held in flight).
      await input.fill("First message that fails above a tall follow-up");
      await panel.getByRole("button", { name: /^Send/ }).click();
      await expect
        .poll(() =>
          page.evaluate(() =>
            (
              window as unknown as { __midPostCount5999: () => number }
            ).__midPostCount5999(),
          ),
        )
        .toBe(1);

      // 2. Send a tall multi-line message B so message A is pushed above the top of .oa-lib-trail.
      const tallMessage = Array.from(
        { length: 28 },
        (_, i) =>
          `Follow-up detail line ${i + 1} with extra context for launch.`,
      ).join("\n");
      await input.fill(tallMessage);
      await panel.getByRole("button", { name: /^Send/ }).click();
      await expect
        .poll(() =>
          page.evaluate(() =>
            (
              window as unknown as { __midPostCount5999: () => number }
            ).__midPostCount5999(),
          ),
        )
        .toBe(2);

      // Keep composer non-empty and fail message A while tall message B sits below it.
      await input.fill("Third draft");
      await page.evaluate(() =>
        (
          window as unknown as { __releaseMidFirst5999: () => void }
        ).__releaseMidFirst5999(),
      );
      await expectRowFullyInTrailAndViewport(panel);
    });
  }
}
