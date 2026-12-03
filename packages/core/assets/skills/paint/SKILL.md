---
name: paint
description: Painting pictures, illustrations, landscapes, character art, seamless textures, printmaking plates, and clean background cutouts on a layered canvas. Read before calling paint; open refs/*.md inside this skill folder only for characters/drapery, 2D/3D architecture, or UI printmaking.
---

# Painting with `paint`

`paint` runs a layered Studio canvas (`s.*` scripts and/or declarative `items`) and returns both the saved PNG and a compact visual inspection sheet (full frame, 3-value squint, horizontal mirror, and auto-loupe crops). Work like a visual director and painter: lock silhouette, value hierarchy, and light direction first, keep peripheral planes calm (`画三省七`), and never stamp stock templates or unrequested text onto the canvas.

## Modular reference cards (open with `read` only when your scene needs them)

- **`refs/anatomy-drape.md`**: Living 3D character proportions, anatomical musculature & cranial landmarks (`s.mannequin`, `m.volumes`, `m.headFrame`), limb/hair/prop sweeps (`s.sweep`), gravity/wind cloth & joint compression folds (`s.drape` with `joints`/`pinch`), continuous wet/dry calligraphy (`s.ink`), hands (`s.hand`), creatures (`s.creature`, `s.flock`), and `2.5D` volumetric relighting (`s.light3d`, `s.relight`).
- **`refs/world-3d.md`**: 2D perspective planes & joinery (`s.persp`), projective 4-corner micro-materials (`s.material`: `masonry`, `shingle`, `bark`, `foliage`, `waterRipple`, `woven`), perspective blue-noise prop instancing (`s.scatter`), and z-buffered 3D camera primitives (`s.cam3d`).
- **`refs/print-ui.md`**: Seamless paper/linen/mineral stocks (`s.stock`), copperplate/woodcut engraving (`s.engrave`), Risograph halftone (`s.halftone`), letterpress ink bite (`s.inkpress`), photo/diffusion UI harmonization (`s.gradeForUi`), and CSS crop salience (`s.focalPoint`).
- **Pixel art (`pixel` skill)**: For integer-grid sprites, pixel scenes, tilesets, or pixel wallpapers, read `<skills>/pixel/SKILL.md` and pass `pixel: true`.

## 1. Visual conception before brushwork

1. **Choose the right visual tradition (and medium)**: Reject generic centered postcards. Commit to one clear 2D visual language suited to the subject — sun-washed plein-air gouache, bold graphic poster / woodblock silhouette, moody chiaroscuro / theatrical anime `美術ボード`, calligraphic ink-wash with generous negative space, or tactile editorial print. (When an ask calls for real 3D worlds/shaders or crisp vector motion graphics rather than 2D raster painting, build directly in Three.js/GLSL or SVG/Anime.js instead of forcing `paint`.)
2. **3-value readability & focal contrast**: Squint at the `3-value` thumbnail. Place your highest value contrast, sharpest edge, and richest color accent (`~10%` of canvas) at the single story focal point; let `~70%` of the canvas breathe in cohesive muted/dominant tones and `~20%` in supporting hues.
3. **Zero unrequested lettering**: Paint pure imagery. Never bake titles, subtitles, watermarks, or poetic captions onto a canvas unless explicitly asked; when a poster genuinely requires crisp typography over painted art, reserve clean tonal space in `paint` and set HTML/CSS type via `browser(..., out: "poster.png")` from scratch.

## 2. Fast, cache-friendly layer workflow (`2–4` calls total)

Every named layer (`layers: [{ name, script, blend?, opacity?, lightWrap?, clip? }]`) caches in RAM on `canvas: "id"`. Always pass `out: "path/to/art.png"` on your first call so disk stays updated:

1. **Call 1 — Ground, atmosphere, micro-materials & primary masses**: Set `size: [W, H]`, `seed`, optional `paper: { type: "cold-press"|"hot-press"|"rough"|"linen"|"none", color }`, and batch sky, terrain, architecture, scattered props (`s.scatter`), and primary subject block-in together (`inspect: true` when you want the 4-up diagnostic sheet).
2. **Call 2 — Volumetric `2.5D` lighting, focal craft & atmosphere**: Run `s.light3d(...)` on solid/character layers for unified key/sky-bounce/rim/crevice-AO, add cast light (`s.projectLight`, `s.dapple`, `s.rays`), water reflections (`s.water`), `lightWrap`, and medium-matched `adjust`.
3. **Surgical edits (`0` re-render of lower layers)**: Replace or insert one layer via `paint(canvas: "id", layer: "hero", mode: "replace", script: "...", out: "...")`. Zoom into hands, faces, or joinery with `look: [x, y, w, h]`, or roll back cleanly with `paint(canvas: "id", restore: "best", out: "...")`.

## 3. Core Studio API (`s.*` inside `script`)

Inside any layer `script` (`s` is the Studio facade; `s.W`, `s.H`, `s.ctx`, `s.rand(min, max)`, `s.pins` are live):

- **Color & pigment**:
  - `s.pigment(hexA, hexB, t)` — subtractive Kubelka-Munk pigment mix (yellow + ultramarine -> olive green, never dead grey).
  - `s.mix(hexA, hexB, t)` / `s.color(hex, alpha)` — clean value, temperature, and alpha control.
- **Sky washes, clouds, terrain & water**:
  - `s.wash({ from: [0, 0], to: [0, s.H], stops: [[0, "#3b6598"], [0.65, "#9ec2dc"], [1, "#efe5d4"]] })` (or `s.wash(polyPts, { from, to, stops })`) — atmospheric or planar wash.
  - `s.cloud({ at: [x, y], w, h, light: [lx, ly], lit, shadow, belly, glow, wisps, puffs })` — cumulus/stratus volume with shaded base, translucent rim, and wind-frayed wisps.
  - `s.ridge({ profile: [[x, y], ...], baseY, lit, shadow, ridgeBias, snow, mist })` — faceted mountain/cliff planes (auto-registers rock normals in `s.relief`).
  - `s.meadow({ y0, y1, farColor, nearColor, mounds, clumps, flowers, light, path })` & `s.water({ y, horizon, deep, shallow, ripple, sun: [sx, sy], sparkle, shore })`.
- **Brushwork, wet/dry calligraphy, micro-materials & blue-noise scatter**:
  - `s.fill(ptsOrPath, { color, rough, opacity, blend, inflate, bevel, z })` — organic mass silhouette; pass `inflate: 0.35` (or `bevel: 14`, `z`) when lighting with `s.light3d`.
  - `s.ink(pts, { color, width, taper: 0.18, broken: 0.35, dry: 0.25, light: "upper-left" })` — continuous variable-pressure calligraphy ribbon that swells in tight turns/shadows and tapers to dry-brush filaments on sunlit grazing edges (never dashed lines); `s.stroke(pts, { autoTrace: 0.65, broken: 0.25 })` also supports `色トレス` local pigment tracing.
  - `s.brush(pts, { media: "gouache"|"watercolor"|"oil"|"ink"|"charcoal"|"pastel", color, width, pressure, bristle, dry, broken })`, `s.knife(pts, opts)`, `s.dabs(regionOrSpec, opts)`, `s.foliage(opts)`, `s.ribbon(pts, opts)`, `s.locks(spine, opts)`.
  - `s.paintField(boxOrPoly, (x, y, u, v) => [r, g, b, a])` & `s.overpaint(boxOrPoly, { length: 16, width: 4, filaments: 4, jitter: 0.08, preserveEdges: true })` — two-pass painterly craft: lay a continuous analytical light/material field (or base shapes), then resample its exact colors with curved multi-filament bristles tangent to local contours so cliffs, clouds, water, and architecture share one hand-brushed surface without muddying silhouettes.
  - `s.impasto({ strength: 0.45, light: [-0.7, -0.7], weave: 0.35 })` (or `adjust: { impasto: 0.45 }`) — directional pigment-ridge catchlights and subtle linen weave over finished brushwork.
  - `s.material(target, kind, opts)` — procedural micro-relief (`"foliage"` | `"bark"` | `"masonry"` | `"shingle"` | `"woven"` | `"waterRipple"`) clipped to a rect `[x, y, w, h]`, polygon, 4-corner perspective quad (true 3D projective homography), or `s.material("woven", opts)` over current layer alpha.
  - `s.scatter(region, { count: 40, horizonY, farScale: 0.22, nearScale: 1, avoid: [[cx, cy, r]], wind: [wx, wy], seed }, (item, i) => { ... })` — deterministic blue-noise perspective instancing sorted back-to-front by `y` (`item = { x, y, scale, depth, fog, lean, angle, rand }`), saving huge manual loop boilerplate.
  - Cross-layer anchors: `s.pin("lantern", [x, y])` saves a landmark across cached layers (`s.mannequin(id, ...)` auto-pins `id.joint`); read via `s.at("id.joint")` or `s.pins`.
- **`2.5D` volumetric relief lighting, atmosphere & finish**:
  - `s.light3d({ azimuth: "upper-left", altitude: 38, key: { color: "#fff2d6", intensity: 0.42 }, bounce: { color: "#6e8bb8", intensity: 0.18 }, rim: { color: "#fff7e8", intensity: 0.3 }, ao: 0.34, shadow: 0.22, sss: 0.12, specular: 0.16 })` — lights the layer's accumulated `2.5D` normals & depth (`s.mannequin`, `s.sweep`, `s.drape`, `s.ridge`, `s.foliage`, `s.material`, `s.fill({ inflate })`, `s.relief.dome/poly`) while preserving dark ink lines.
  - `s.projectLight(...)`, `s.dapple(...)`, `s.rays(...)`, `s.mist(...)`, `s.glaze(...)`, `s.motes(...)`, layer `lightWrap: 0.3`, and medium-matched document `adjust`.

## 4. Declarative items & 1-call cutouts

- **Declarative `items`** remain available alongside `script` (`fill`, `shade`, `texture`, `strands`, `scatter`, `cast`, `image`).
- **Clean background cutout (`1` call)**: `paint(cut: "raw/subject.png", out: "assets/subject.png", trim: true, tolerance: 0.12, soft: 0.08)`.
