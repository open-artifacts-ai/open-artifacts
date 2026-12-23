import { desktopPlatform, isMac } from "../../lib/desktop-platform";
import type { InstallerId } from "../../lib/desktop-release";
import { device, icon } from "../../lib/download-icons";
import {
  chipHint,
  computerNames,
  type DetectedComputer,
  type DownloadRelease,
  downloadView,
  guideHtml,
  statusHtml,
} from "../../lib/download-view";

const byId = <T extends HTMLElement>(id: string) =>
  document.getElementById(id) as T;
const release: DownloadRelease | null = JSON.parse(
  byId("main").dataset.release ?? "null",
);
const platform = byId<HTMLButtonElement>("platform");
const menu = byId("choices");
const download = byId<HTMLAnchorElement>("download");

let detected: DetectedComputer = "unknown";
// A manual choice, or the installer a page link asked for, always wins over
// what the browser reports later. Only installers in the release can win.
let choice = new URLSearchParams(location.search).get("installer") ?? "";

function close() {
  menu.hidden = true;
  platform.setAttribute("aria-expanded", "false");
}

function open() {
  menu.hidden = false;
  platform.setAttribute("aria-expanded", "true");
  (
    menu.querySelector<HTMLElement>("[aria-checked=true]") ??
    (menu.firstElementChild as HTMLElement | null)
  )?.focus({ preventScroll: true });
}

function render() {
  const view = downloadView(release, detected, choice);
  platform.hidden = view.none;
  platform.innerHTML =
    (view.selected ? device(view.selected) : "") +
    view.platformLabel +
    icon("down");
  platform.classList.toggle("unknown", !view.selected);

  menu.replaceChildren();
  for (const id of view.available) {
    const item = document.createElement("button");
    item.setAttribute("role", "menuitemradio");
    item.setAttribute("aria-checked", String(id === view.selected));
    item.dataset.k = id;
    item.innerHTML =
      device(id) +
      computerNames[id] +
      (id === view.selected ? icon("yes") : "");
    item.addEventListener("click", () => {
      choice = id;
      close();
      render();
      platform.focus();
    });
    menu.append(item);
  }
  const note = document.createElement("p");
  note.textContent = chipHint;
  menu.append(note);

  download.hidden = !view.download;
  if (view.download) {
    download.href = view.download.href;
    download.title = `SHA-256: ${view.download.sha256}`;
    download.setAttribute(
      "aria-description",
      `SHA-256: ${view.download.sha256}`,
    );
  } else {
    download.removeAttribute("href");
    download.removeAttribute("title");
    download.removeAttribute("aria-description");
  }
  byId("status").innerHTML = statusHtml(view.status);
  byId("heading").textContent = view.heading;
  byId("requirements").textContent = view.requirements;
  byId("hash").hidden = view.none;
  byId("guide").innerHTML = guideHtml(view.guide);
}

platform.addEventListener("click", () => (menu.hidden ? open() : close()));
platform.addEventListener("keydown", (event) => {
  if (event.key === "ArrowDown") {
    event.preventDefault();
    open();
  }
});
menu.addEventListener("keydown", (event) => {
  const items = [...menu.querySelectorAll("button")];
  const index = items.indexOf(document.activeElement as HTMLButtonElement);
  if (event.key === "Escape") {
    close();
    platform.focus();
  } else if (event.key === "Tab") {
    close();
  } else if (["ArrowUp", "ArrowDown", "Home", "End"].includes(event.key)) {
    event.preventDefault();
    const step = event.key === "ArrowUp" ? -1 : 1;
    items[
      event.key === "Home"
        ? 0
        : event.key === "End"
          ? items.length - 1
          : (index + step + items.length) % items.length
    ]?.focus();
  }
});
document.addEventListener("pointerdown", (event) => {
  if (!byId("picker").contains(event.target as Node)) close();
});

// The sample workspace is drawn at a fixed size and scaled to its tile.
function fit() {
  const scene = byId("scene");
  scene.style.transform = `scale(${Math.min(1, innerWidth <= 1080 ? (innerWidth - 58) / 620 : (innerWidth * 0.58) / 880)})`;
}
fit();
addEventListener("resize", fit);

render();
// Never download on load. Detection only chooses what the button offers.
void desktopPlatform(navigator).then((id: InstallerId | null) => {
  detected = id ?? (isMac(navigator) ? "mac" : "unknown");
  render();
});
