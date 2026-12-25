import type { FrameState } from "./film.ts";

// Runs inside the stage page. Each call draws one frame from scratch.
export async function paint({
  state,
  card,
  ticks,
}: {
  state: FrameState;
  card: string;
  ticks: number;
}) {
  const clamp = (n: number) => Math.min(1, Math.max(0, n));
  const settle = (t: number) => 1 - (1 - clamp(t)) ** 4;
  const find = (id: string) => document.getElementById(id) as HTMLElement;
  const { time, seconds, tiles, title } = state;
  // The last ten frames of a shot belong to the way out.
  const leaving = clamp((time - (seconds - 0.17)) / 0.17);

  const root = find("card");
  if (root.dataset.shot !== `${state.shot}`) {
    root.dataset.shot = `${state.shot}`;
    root.innerHTML = card;
    const heading = find("title");
    heading.innerHTML = title ? "<h1 data-words data-in='.12'></h1>" : "";
    if (title && heading.firstElementChild)
      heading.firstElementChild.textContent = title.text;
    heading.className = title?.phone ? "phone" : "";
    for (const el of document.querySelectorAll("[data-words]")) {
      for (const node of [...el.childNodes]) {
        if (node.nodeType !== Node.TEXT_NODE) continue;
        const words = (node.textContent ?? "").split(/(?<= )/);
        node.replaceWith(
          ...words.map((word) => {
            const mask = document.createElement("span");
            mask.className = "w";
            mask.append(document.createElement("span"));
            (mask.firstChild as HTMLElement).textContent = word;
            return mask;
          }),
        );
      }
    }
  }
  for (const el of document.querySelectorAll<HTMLElement>("[data-in]")) {
    const start = Number(el.dataset.in);
    const out = el.dataset.out
      ? clamp((time - Number(el.dataset.out)) / 0.24)
      : 0;
    if ("words" in el.dataset) {
      for (const [i, word] of [
        ...el.querySelectorAll<HTMLElement>(".w > span"),
      ].entries())
        word.style.transform = `translateY(${118 * (1 - settle((time - start - i * 0.06) / 0.62))}%)`;
      el.style.opacity = String(1 - out);
      el.style.transform = `translateY(${-26 * out}px)`;
      continue;
    }
    const p = settle((time - start) / 0.7);
    const far = "far" in el.dataset ? 190 : 34;
    const [x, y] = (el.dataset.from ?? `0,${far}`).split(",").map(Number);
    el.style.opacity = String(clamp((time - start) / 0.3) * (1 - out));
    el.style.transform = `translate(${x * (1 - p)}px,${y * (1 - p)}px)`;
  }
  for (const el of document.querySelectorAll<HTMLElement>("[data-scroll]"))
    el.style.transform = `translateY(${(Number(el.dataset.scroll) * time) / seconds}px)`;
  for (const el of document.querySelectorAll<HTMLElement>("[data-move]")) {
    const [x, y, scale] = (el.dataset.move ?? "").split(",").map(Number);
    const t = time / seconds;
    el.style.transform = `translate(${x * t}px,${y * t}px) scale(${1 + (scale - 1) * t})`;
  }
  for (const el of document.querySelectorAll<HTMLElement>("[data-type]")) {
    el.dataset.text ??= el.textContent ?? "";
    const count = Math.floor((time - Number(el.dataset.type)) * 21);
    el.textContent = el.dataset.text.slice(0, Math.max(0, count));
  }
  for (const el of document.querySelectorAll<HTMLElement>("[data-grow]")) {
    const p = settle(time / 0.75);
    el.style.transform = `translateY(${1120 * (1 - p)}px)`;
  }
  // Drawn cards hand over with a short fade. The film's last frame holds.
  root.style.opacity = String(root.querySelector(".address") ? 1 : 1 - leaving);
  find("title").style.opacity = String(1 - leaving);
  find("title").style.transform = `translateY(${-22 * leaving}px)`;

  const holder = find("tiles");
  while (holder.children.length > tiles.length) holder.lastChild?.remove();
  for (const [i, tile] of tiles.entries()) {
    let el = holder.children[i] as HTMLElement | undefined;
    if (!el) {
      el = document.createElement("div");
      el.innerHTML = `<div class="glass"><img><img></div><div class="ring"></div>
<div class="pointer"><i></i><b></b><svg viewBox="0 0 23 27"><path d="M1.5 1.5L20 15.6L11.6 16.7L7.4 24.4Z" fill="#15181c" stroke="#fff" stroke-width="1.9" stroke-linejoin="round"/></svg></div>`;
      holder.append(el);
    }
    const { lens, image, pointer, ring } = tile;
    el.className = `tile ${tile.touch ? "phone touch" : ""}`;
    el.style.cssText = `left:${lens.x}px;top:${lens.y}px;width:${lens.width}px;height:${lens.height}px;border-radius:${lens.radius}px;
opacity:${tile.opacity};transform:translateY(${tile.lift}px) scale(${tile.scale})`;
    for (const [n, img] of [...el.querySelectorAll("img")].entries()) {
      const still = tile.images[n];
      img.hidden = !still;
      if (!still) continue;
      if (img.getAttribute("src") !== still.src) img.src = still.src;
      img.style.cssText = `width:${image.width}px;height:${image.height}px;transform:translate(${image.x}px,${image.y}px);opacity:${still.opacity}`;
    }
    const outline = el.querySelector<HTMLElement>(".ring");
    if (outline)
      outline.style.cssText = ring
        ? `left:${ring.x}px;top:${ring.y}px;width:${ring.width}px;height:${ring.height}px;opacity:${ring.opacity}`
        : "display:none";
    const hand = el.querySelector<HTMLElement>(".pointer");
    if (!hand) continue;
    hand.style.cssText = pointer
      ? `transform:translate(${pointer.x}px,${pointer.y}px);opacity:${pointer.opacity}`
      : "display:none";
    if (!pointer) continue;
    const [ripple, touch, arrow] = hand.children as unknown as HTMLElement[];
    const p = settle(pointer.ripple);
    ripple.style.cssText = `transform:scale(${0.25 + p});opacity:${1 - p}`;
    touch.style.transform = `scale(${1 - 0.2 * pointer.press})`;
    touch.hidden = !tile.touch;
    arrow.style.transform = `scale(${1 - 0.17 * pointer.press})`;
  }

  const brand = find("brand");
  brand.hidden = !ticks || !title;
  for (const [i, tick] of [
    ...document.querySelectorAll<HTMLElement>("#ticks b"),
  ].entries())
    tick.style.width = `${100 * clamp(state.shot - i + time / seconds)}%`;
  await Promise.all(
    [...document.images]
      .filter((img) => !img.hidden && img.getAttribute("src"))
      .map((img) => img.decode()),
  );
}
