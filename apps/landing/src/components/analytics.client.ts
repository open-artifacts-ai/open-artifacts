import { analytics } from "../lib/analytics-config";
import { type Capture, createCapture } from "../lib/posthog";

export function observe(allowed: () => boolean) {
  if (!analytics) return;
  // Use only the static page's canonical URL, never visitor-provided paths.
  const canonical = document.querySelector<HTMLLinkElement>(
    'link[rel="canonical"]',
  );
  if (!canonical) return;
  const page = new URL(canonical.href);
  const capture = createCapture(analytics, page, allowed);
  capture("$pageview");
  window.addEventListener("pagehide", () => capture("$pageleave"));
  window.addEventListener("pageshow", (event) => {
    if (event.persisted) capture("$pageview");
  });

  const path = page.pathname;
  if (path === "/") {
    for (const [selector, placement, cta] of [
      [
        '.nav a[href="/pricing"], .nav-home a[href="#pricing"]',
        "nav",
        "pricing",
      ],
      ['.nav a[href^="/docs/"], .nav-home a[href^="/docs/"]', "nav", "docs"],
      ['.nav a[href="#get"], .nav [data-signup]', "nav", "get_started"],
      ['.nav-home a[href="#self-host"]', "nav", "self_host"],
      [".nav-home .login", "nav", "sign_in"],
      ["[data-browser], .hero .btns .p", "hero", "get_started"],
      ['.hero a[href="#self-host"]', "hero", "self_host"],
      ['.facts a[href="/pricing#self-host"]', "download", "self_host"],
      ['.facts a[href="/download/"]', "download", "download_desktop"],
      ["#get [data-signup], .x-close .btns .p", "closer", "get_started"],
      ['footer a[href^="/docs/"]', "footer", "docs"],
      ['footer a[href="/pricing"]', "footer", "pricing"],
    ] as const) {
      for (const link of document.querySelectorAll(selector)) {
        link.addEventListener("click", () =>
          capture("landing_cta_clicked", { placement, cta }),
        );
      }
    }
  }

  if (path === "/" || path === "/pricing/") {
    observeDownloads(capture, path === "/");
    observePricing(capture, path === "/pricing/");
  }
  if (
    path === "/docs/get-started/" ||
    path === "/docs/desktop/" ||
    path.startsWith("/docs/connectors/")
  ) {
    for (const link of document.querySelectorAll(
      ".prose a[href]:not(.md-link a)",
    )) {
      link.addEventListener("click", () =>
        capture("docs_cta_clicked", { page_path: path }),
      );
    }
    document.addEventListener("copy", () => {
      const selection = document.getSelection();
      if (!selection || selection.isCollapsed) return;
      const range = selection.getRangeAt(0);
      const node = range.commonAncestorContainer;
      const element = node instanceof Element ? node : node.parentElement;
      if (element?.closest(".prose :is(pre, code, blockquote)")) {
        capture("docs_snippet_copied", { page_path: path });
      }
    });
  }

  for (const video of document.querySelectorAll<HTMLVideoElement>(
    ".film video[data-video-id]",
  )) {
    const id = video.dataset.videoId;
    if (!id) continue;
    const properties = { video_id: id, page_path: path };
    // A seek or resume can fire playing again. Count one start per run.
    let started = false;
    video.addEventListener("playing", () => {
      if (!started) capture("landing_video_played", properties);
      started = true;
    });
    video.addEventListener("ended", () => {
      if (started) capture("landing_video_completed", properties);
      started = false;
    });
    video.closest("dialog")?.addEventListener("close", () => {
      started = false;
    });
  }
}

function observeDownloads(capture: Capture, home: boolean) {
  const dialog = document.querySelector<HTMLDialogElement>("#dl-dialog");
  let placement: "hero" | "closer" | undefined;
  document.addEventListener("click", (event) => {
    if (!(event.target instanceof Element)) return;
    const link = event.target.closest<HTMLElement>(
      "[data-download], #dl-dialog a[data-installer]",
    );
    if (!link) return;
    if (link.hasAttribute("data-download")) {
      placement = link.closest("#get") ? "closer" : "hero";
      if (home)
        capture("landing_cta_clicked", { placement, cta: "download_desktop" });
      if (dialog?.open) {
        capture("landing_download_dialog_opened", { placement, os: "other" });
        return;
      }
    }
    const id = link.dataset.installer;
    if (id && placement) {
      const os =
        id === "mac-arm64"
          ? "macos_arm64"
          : id === "mac-x64"
            ? "macos_x64"
            : id === "win-x64"
              ? "windows"
              : "other";
      capture("landing_download_selected", { placement, os });
    }
  });
}

function observePricing(capture: Capture, pricing: boolean) {
  const current = (): "annual" | "monthly" =>
    document.querySelector('[data-p="y"][aria-pressed="true"]')
      ? "annual"
      : "monthly";
  let billing = current();
  document.addEventListener("click", (event) => {
    if (!(event.target instanceof Element)) return;
    if (
      event.target.closest("[data-p], #year-offer") &&
      billing !== current()
    ) {
      billing = current();
      capture("pricing_billing_toggled", { billing });
    }
  });
  for (const plan of ["pro", "team", "business", "self_host"] as const) {
    document
      .querySelector(`[data-plan-key="${plan}"] a`)
      ?.addEventListener("click", () => {
        capture("pricing_plan_cta_clicked", {
          plan,
          billing,
          placement: pricing ? "cards" : "comparison",
        });
      });
  }
  if (pricing) {
    document
      .querySelector("#get [data-signup]")
      ?.addEventListener("click", () => {
        capture("pricing_plan_cta_clicked", {
          plan: "free",
          billing,
          placement: "footer",
        });
      });
  }
}
