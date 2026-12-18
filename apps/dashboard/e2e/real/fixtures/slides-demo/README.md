# Slides presentation fixture

This four-page English deck is a real toolbar **Export as HTML** from
[Open Slide](https://github.com/open-slide/open-slide) v2.6.0 at
`374f1dbf9325ae8db9cb501df6119f0ff21783cd`. The source deck was authored
for the local Slides presentation test. The exported `public-fixture.html`
contains Open Slide's page and step markup, styling, and navigation script.
`assets/` contains the exported fonts. `slides.json` is the Open Artifacts
manifest added after export. The font license is in `FONT-LICENSE`.

The fixture is designed to make a presentation screenshot useful: a dark
navy/orange cover, a data page, a two-step page, and a closing page. Its text
is invented; it does not contain speaker notes or private data.

Re-export from the original source with Open Slide 2.6.0's **Download → Export
as HTML**. The exported HTML SHA-256 is
`2bfb3c8d4904f1f78d8736f5fc61f094481b0dad457847ca4aebeba8795510d3`.
The browser test publishes each bundle file with the staged upload API and
then opens the native Slides viewer. `cover.webp` is a resized first-slide
capture supplied through the editor-only thumbnail endpoint after publishing;
it is not part of the deck bundle or an automatic Browser Run capture. Keep
the exported HTML, manifest, and cover in sync when changing the deck.
