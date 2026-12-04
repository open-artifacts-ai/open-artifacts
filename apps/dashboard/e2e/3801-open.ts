// #3801: open the comments panel or the phone sheet through whichever control the viewer's width
// and state draw. The same pill is named "Comments" while loading and "N asks for you" once the
// asks arrive, so one retrying locator matches both names.
import type { Page } from "@playwright/test";

export async function openAsks(page: Page): Promise<void> {
  await page
    .getByRole("button", { name: /asks? for you$|comments/i })
    .first()
    .click();
}
