# Seamless Stocks, Printmaking Plates & UI Harmonization (`refs/print-ui.md`)

When crafting bespoke visual assets for webpages and interfaces, lock every asset directly to the page's CSS `--ground`, `--ink`, and `--accent` hex tokens so artwork belongs natively to the layout with zero rectangular box seams.

## 1. Seamless tactile surface stocks (`s.stock` + `tile: true`)

```js
// doc: { size: [320, 320], tile: true, layers: [{ name: "stock", script: "..." }] }
s.stock({
  base: "#f2ede2",         // exact CSS --ground hex, or "transparent" for an alpha-only paper/linen veil
  tooth: 0.022,            // keep <= 0.05 behind body copy so text contrast stays razor-sharp
  fiber: 0.018,
  weave: 0.0,              // > 0 for linen/canvas cross-weave
  pitch: 8,
  fleck: 0.0012,           // subtle botanical/mineral inclusions
  tile: true,
});
```

## 2. Physical printmaking plates (`s.engrave`, `s.halftone`, `s.inkpress`)

Render shaded forms (`s.fill`, `s.shade`, `s.sweep`, or `s.cam3d` lathe/box geometry) on a layer first, then convert tonal values into crisp graphic print media on `"transparent"` or `--ground` paper:

- **Copperplate / woodcut engraving (`s.engrave`)**:
  `s.engrave({ ink: "#181715", paper: "transparent", pitch: 5.5, angle: 26, curl: 0.16, cross: 0.35 })` — turns continuous shading into variable-width swell-lines with cross-hatched deep shadows.
- **1- or 2-drum Risograph / editorial halftone (`s.halftone`)**:
  `s.halftone({ ink: "#181715", accent: "#c85a32", shift: [1.5, 1.2], paper: "transparent", pitch: 6, angle: 22.5, shape: "dot" })` — organic screen-printed dot or line plates with subtle two-color registration offset.
- **Letterpress / woodblock edge bite (`s.inkpress`)**:
  `s.inkpress({ bleed: 1.25, dry: 0.14, edgePool: 0.18 })` — adds physical capillary ink rim-pooling and dry-paper pores to bold geometric emblems, seals, or monoline illustrations.

## 3. Harmonizing photos & diffusion plates into UI (`s.gradeForUi` & `s.focalPoint`)

When integrating photographic or AI-generated imagery (`items: [{ image: "raw.png", fit: "cover" }]`):

```js
s.gradeForUi({
  ground: "#141517",       // exact webpage --ground hex
  accent: "#c88a36",       // exact webpage --accent hex
  groundLock: 0.82,        // anchors shadow toes (dark UI) or highlight shoulders (light UI) to --ground
  desat: 0.2,
  accentPull: 0.15,
  grain: 0.018,
  edgeFade: { sides: "bottom", width: 0.22, transparent: false }, // melts seam into --ground
});
const fp = s.focalPoint({ ground: "#141517", pin: "focal" });
// Apply reported CSS `object-position: X% Y%` so responsive `object-fit: cover` crops never clip the subject!
```
