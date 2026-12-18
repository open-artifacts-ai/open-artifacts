// Classic script for the opaque-origin preview and the downloadable example.
// Keep it self-contained. All state belongs to this document.
(() => {
  // Only dashboard previews set an initial theme. Standalone copies follow
  // their own browser's preference.
  const root = document.documentElement;
  if (root.hasAttribute("data-theme")) {
    // Key events do not bubble out of the sandbox. Send no control values.
    window.addEventListener("keydown", (event) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      window.parent.postMessage({ oa: 1, type: "example-escape" }, "*");
    });
    window.addEventListener("message", ({ source, data }) => {
      if (source !== window.parent || data?.oa !== 1 || data.type !== "theme")
        return;
      if (data.theme === "light" || data.theme === "dark")
        root.dataset.theme = data.theme;
    });
  }
  const card = document.querySelector("fieldset.card");
  if (!card) return; // Static document preview.

  const byId = (id) => document.getElementById(id);
  const progress = byId("prog");
  if (progress) {
    const boxes = Array.from(
      document.querySelectorAll('input[type="checkbox"]'),
    );
    const sync = () => {
      progress.textContent = `${boxes.filter((box) => box.checked).length} / ${boxes.length} complete`;
    };
    for (const box of boxes) box.addEventListener("change", sync);
    sync();
  }

  const slides = document.querySelectorAll(".os-page");
  if (slides.length) {
    let index = 0;
    const show = (next) => {
      index = (next + slides.length) % slides.length;
      slides.forEach((slide, i) => {
        slide.hidden = i !== index;
      });
      byId("os-cur").textContent = String(index + 1);
    };
    byId("prev").addEventListener("click", () => show(index - 1));
    byId("next").addEventListener("click", () => show(index + 1));
    // The native Slides viewer drives the same keys as the standalone deck.
    window.addEventListener("keydown", (event) => {
      if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey)
        return;
      if (event.key === "ArrowRight") show(index + 1);
      else if (event.key === "ArrowLeft") show(index - 1);
      else if (event.key === "Home") show(0);
      else if (event.key === "End") show(slides.length - 1);
      else return;
      event.preventDefault();
    });
  }

  const calculator = document.querySelector("[data-model]");
  const usd = new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: "USD",
  });
  const number = new Intl.NumberFormat("en-US", { maximumFractionDigits: 2 });
  const over = (used, included) => Math.max(0, used - included);
  const roundCost = (cost) => Math.round(cost * 100) / 100;

  // Traffic in millions of requests/month. At steady state a retention
  // window holds (days / 30) months' writes. R2 rounds up to billing units.
  function cloudCost(traffic, days) {
    const workers = 5 + over(traffic, 10) * 0.3 + over(traffic * 7, 30) * 0.02;
    const d1GB = (traffic * 0.1 * days) / 30;
    const d1 = roundCost(over(traffic, 50) + over(d1GB, 5) * 0.75);
    const r2GB = (traffic * 10 * days) / 30;
    const r2 = roundCost(
      over(Math.ceil(traffic / 10), 1) * 4.5 +
        over(Math.ceil(r2GB), 10) * 0.015,
    );
    byId("requests").textContent = `${traffic}M requests`;
    byId("rows").textContent = `${number.format(d1GB)} GB`;
    byId("objects").textContent = `${number.format(r2GB)} GB`;
    byId("workers").textContent = usd.format(workers);
    byId("d1").textContent = usd.format(d1);
    byId("r2").textContent = usd.format(r2);
    return workers + d1 + r2;
  }

  if (calculator) {
    const models = {
      eng: (traffic, days) => usd.format(cloudCost(traffic, days)),
      founder: (burn, hires) => number.format(2400 / (burn + hires * 10)),
      marketing: (budget, searchPercent) => {
        const search = budget * (searchPercent / 100);
        return number.format(
          Math.round(search / 100 + (budget - search) / 200),
        );
      },
      product: (price, conversion) =>
        usd.format(1000 * price * (conversion / 100)),
      research: (accounts, contract) => usd.format(accounts * contract),
      all: (seats, hours) => usd.format(seats * hours * 75),
    };
    const estimate = models[calculator.dataset.model];
    const sliders = calculator.querySelectorAll('input[type="range"]');
    function calculate() {
      const inputs = Array.from(sliders, (slider) => {
        const value = slider.valueAsNumber;
        byId(`${slider.id}-value`).textContent = number.format(value);
        return value;
      });
      byId("out").textContent = estimate(...inputs);
    }
    calculator.addEventListener("input", calculate);
    calculate();
  }
  card.disabled = false;
})();
