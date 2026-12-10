// These rules apply only to Artboards that opted into the edge-to-edge surface.
// Canvas and versioned HTML use the same layout, with different interaction.
export const DESIGN_SURFACE_CSS = `
  [data-design-surface][data-design-surface] {
    box-sizing: border-box;
    display: grid;
    align-content: start;
    justify-items: start;
    gap: var(--oa-board-gap);
    color: #15181c;
    font: 1rem/1.5 system-ui;
    min-height: 0;
    max-width: none;
    border: 0;
    border-radius: 0;
    padding: 0;
    container-type: inline-size;
  }
  [data-design-surface="transparent"][data-design-surface="transparent"] {
    color: var(--oa-text, #15181c);
  }
  [data-design-surface][data-design-surface] [data-surface-layer] {
    appearance: none;
    box-sizing: border-box;
    display: block;
    position: relative;
    margin: 0;
    min-width: 0;
    max-width: 100%;
    padding: 0;
    border: 0;
    background: transparent;
    color: inherit;
    font: inherit;
    text-align: left;
    text-decoration: none;
    overflow-wrap: anywhere;
  }
  [data-design-surface][data-design-surface] [data-surface-layer="heading"] {
    font-size: 24px;
    font-weight: 600;
    line-height: 1.25;
  }
  @container (min-width: 480px) {
    [data-design-surface][data-design-surface] [data-surface-layer="heading"] {
      font-size: 36px;
    }
  }
  [data-design-surface][data-design-surface] [data-surface-layer="input"] {
    min-height: 36px;
    border: 1px solid #cbd5e1;
    border-radius: 6px;
    background: white;
    color: #475569;
    padding: 0 12px;
    align-content: center;
  }
  [data-design-surface][data-design-surface] [data-surface-layer="input"] input {
    appearance: none;
    display: block;
    box-sizing: border-box;
    width: 100%;
    min-height: 0;
    padding: 0;
    border: 0;
    border-radius: 0;
    background: transparent;
    color: inherit;
    font: inherit;
  }
  [data-design-surface] [data-surface-layer="input"] input::placeholder {
    color: inherit;
    opacity: 1;
  }
  [data-design-surface][data-design-surface] [data-surface-layer="button"] {
    display: grid;
    align-content: center;
    background: #18181b;
    color: white;
    border-radius: var(--oa-board-corner);
    padding: 8px 16px;
  }
  [data-design-surface][data-design-surface] [data-surface-layer="container"] {
    min-height: 28px;
    flex-wrap: wrap;
  }
  [data-design-surface] [data-surface-layer] img {
    display: block;
    width: 100%;
    height: 100%;
    object-fit: contain;
  }
`;

// A stacking context per model shell keeps each subtree in its sibling's paint order.
export const DESIGN_HYBRID_CSS = `
  [data-design-hybrid] {
    position: relative;
    isolation: isolate;
  }
  [data-design-hybrid] [data-design-element][data-design-element] {
    position: relative;
    z-index: 0;
  }
  [data-design-hybrid] [data-design-element][data-design-element][data-design-free] {
    position: absolute;
    max-width: none;
    max-height: none;
    z-index: 1;
  }
  [data-design-hybrid]:not([data-design-surface]) [data-design-kind="input"][data-design-free] {
    min-height: 36px;
    width: max-content;
    border: 1px solid #cbd5e1;
    border-radius: 6px;
    background: white;
    color: #475569;
    padding: 0 12px;
    align-content: center;
  }
  [data-design-hybrid]:not([data-design-surface]) [data-design-kind="input"][data-design-free] input {
    box-sizing: border-box;
    display: block;
    width: 100%;
    min-height: 0;
    border: 0;
    padding: 0;
    background: transparent;
    font: inherit;
    color: inherit;
  }
  [data-design-hybrid] [data-container] {
    overflow: visible;
  }
`;
