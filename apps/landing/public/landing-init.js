// Blocking and same-origin so redirects and theme selection precede first paint.
(() => {
  function redirect() {
    const path = {
      "#pricing": "/pricing",
      "#self-host": "/pricing#self-host",
    }[location.hash];
    if (path) {
      const url = new URL(path, location.origin);
      url.search = location.search;
      location.replace(url);
    }
  }
  if (location.pathname === "/") {
    redirect();
    addEventListener("hashchange", redirect);
  }
  let theme = new URLSearchParams(location.search).get("theme");
  try {
    theme ||= localStorage.getItem("oa-theme");
  } catch {
    // Storage is optional in private windows.
  }
  document.documentElement.dataset.theme =
    theme === "light" || theme === "dark"
      ? theme
      : matchMedia("(prefers-color-scheme: dark)").matches
        ? "dark"
        : "light";
})();
