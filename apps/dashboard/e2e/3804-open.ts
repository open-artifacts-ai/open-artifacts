// #3804: open the comments sheet through whichever control the viewer's width and state draw.
// At 390 the phone shows "N asks for you" and may draw no Comments button; wider widths draw
// the Comments button. The control's name can change as the page loads, so match either name
// in one retrying locator.
import type { Page } from "@playwright/test";

export async function openAsks(page: Page): Promise<void> {
  // One locator for either name: the same pill is named "Comments" while loading and
  // "N asks for you" once the asks arrive, so a name checked once can go stale.
  await page
    .getByRole("button", { name: /asks? for you$|comments/i })
    .first()
    .click();
}
