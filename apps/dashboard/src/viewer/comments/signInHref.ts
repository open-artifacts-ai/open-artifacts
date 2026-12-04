/** The sign-in link that returns to this page (a signed-out visitor's way in). */
export const signInHref = () =>
  `/sign-in?next=${encodeURIComponent(
    `${window.location.pathname}${window.location.search}`,
  )}`;
