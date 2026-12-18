const table = document.querySelector<HTMLElement>("#pricing");
if (table) setupPricing(table);

function setupPricing(table: HTMLElement) {
  const tw = table.querySelector<HTMLElement>(".tw");
  const fade = table.querySelector<HTMLElement>("#twf");
  if (!tw || !fade) return;
  table.closest(".lp")?.classList.add("lp-js");
  const $$ = (s: string) => [...table.querySelectorAll<HTMLElement>(s)];

  // Show that the table can scroll until the last plan comes into view.
  const update = () =>
    fade.classList.toggle(
      "x-end",
      tw.scrollLeft + tw.clientWidth >= tw.scrollWidth - 4,
    );
  tw.addEventListener("scroll", update, { passive: true });
  addEventListener("resize", update);
  update();
  for (const b of $$(".toggle button"))
    b.addEventListener("click", () => {
      const p = b.dataset.p as string;
      for (const x of $$(".toggle button"))
        x.setAttribute("aria-pressed", String(x === b));
      for (const el of $$("[data-m]")) el.textContent = el.dataset[p] ?? "";
      requestAnimationFrame(alignPlans);
    });
  // The plan buttons share one baseline: each header row is as tall as the
  // tallest one, however a name, blurb or price wraps.
  function alignPlans() {
    for (const c of [".pn", ".x-pd", ".amt"]) {
      const els = $$(`thead th ${c}`);
      for (const e of els) e.style.minHeight = "";
      const h = Math.max(
        0,
        ...els.map((e) => e.getBoundingClientRect().height),
      );
      for (const e of els) e.style.minHeight = `${Math.ceil(h)}px`;
    }
  }
  alignPlans();
  addEventListener("resize", alignPlans);
  addEventListener("load", alignPlans);
  document.fonts?.ready.then(alignPlans);
}

export {};
