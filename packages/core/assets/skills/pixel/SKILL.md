---
name: pixel
description: Pixel art sprites, animated spritesheets with JSON atlases, seamless tilesets, 9-slice retro UI panels, lossless pixel animations (.gif/.apng/.webp/crisp .mp4), and crisp pixel-art web rendering. Read it before making any pixel-art asset, pixel animation, or pixel-styled webpage.
---

# Pixel art pipeline

Pixel art obeys a strict integer grid. Every blurred sub-pixel edge, soft gradient, or JPEG artifact breaks the medium immediately. Always author at native pixel resolution (e.g. `16×16`, `32×32`, `64×64`, `240×135`, `320×180`), lock a cohesive palette, and upscale only by integers (`2×`–`8×`) using nearest-neighbor sampling.

## 1. Enabling crisp pixel mode in `paint`

Pass `pixel: true, scale: 4` as top-level `paint` parameters (note: top-level `pixel` is strictly `boolean`), or inside the `doc` YAML set `pixel: true` / `pixel: { palette: 'endesga32', scale: 4 }`. This disables anti-aliasing, skips paper grain and painterly filters, uses integer-zoomed pixelated review sheets with `8px`/`16px` rulers, and switches `cut` + `trim` to zero-margin exact cropping.

Assign `const px = s.px;` (note: `s.px` is an already-initialized object, NOT a function; only call `const px = s.pixel({ palette, lockPalette })` when passing custom options) inside layer scripts:

- **Palettes and hue-shifted ramps**: built-in palettes are `pico8`, `sweetie16`, `endesga32`, `gbc`, `apollo`, `cyber`, and `cozy`, or pass an array of hex colors. Never shade by adding raw black or white. Build hue-shifted ramps with `px.ramp(baseHex, steps)` (shadows shift cooler toward indigo/violet, highlights shift warmer toward cream/yellow).
- **Zero-AA primitives**: `px.dot(x, y, c)`, `px.line(x0, y0, x1, y1, c, { pixelPerfect: true })` (auto-removes L-shaped corner doubles), `px.polyline(pts, c, { closed, pixelPerfect: true })`, `px.bezier(pts, c)`, `px.rect(x, y, w, h, { fill, stroke })`, `px.roundRect(x, y, w, h, r, opts)`, `px.circle(cx, cy, r, opts)`, `px.ellipse(cx, cy, rx, ry, opts)`, `px.poly(pts, opts)`, `px.flood(x, y, c)`.
- **Symmetry and stamps**: `px.mirror({ x: W / 2 })` mirrors front-facing icons, badges, and characters. `px.sprite(x, y, asciiRows, colorMap)` stamps exact hand-crafted pixel grids (ideal for faces, eyes, weapons, and `16×16` icons).
- **Ordered dithering and lighting**: `px.dither(x, y, w, h, colors, { pattern: 'bayer4' | 'bayer2' | 'bayer8' | 'checker', dir: 'v' | 'h' | 'r', onlyOpaque: true })` for skies, water, and shaded volumes; `px.glow(cx, cy, r, color, { pattern: 'bayer4' })` for pixel lanterns and magic auras.
- **Selective outlines (sel-out) and bevels**: finish sprites with `px.outline({ mode: 'selout', light: [-1, -1], shadowShift: 0.45 })` so lit edges pick up darker hue-shifted local color instead of harsh uniform `#000000` wireframes. Apply `px.outline` on dedicated sprite layers (or before `px.glow`) so Bayer glow dots do not receive outlines. Use `px.bevel({ light, shadow })` for stone blocks, buttons, and gems.
- **Pixel craft rules**: avoid single isolated orphan pixels (pillow shading and random noise look muddy); keep silhouettes readable at 1× actual size; unify cluster shapes before adding 1px specular glints.
- **Clustered landscape & reflection primitives**: instead of writing hundreds of manual pixel loops for clouds, rocks, trees, and water, compose `px.clouds({ at: [x, y], radius, baseY, ramp, light, wisps })` (or `px.clouds([[x, y, r], ...], opts)`) for flat-bottomed multi-value cumulus clouds with 1px sunlit rims; `px.cliff([[x, y], ...], { baseY, ramp, turfRamp, light })` for faceted planar rock cliffs with overhanging moss ledges; `px.foliage([x, y], { radius, kind: 'oak' | 'pine' | 'sakura' | 'bush', ramp, trunk: [bx, by], light })` for chunky 3–5px leaf-medallion crowns with zero 1px noise; and `px.water([x, y, w, h], { horizonY, ramp, ripple, foam, shimmer })` on a water layer to mirror all lower sky, cliff, architecture, and lantern layers in crisp integer scanlines. When refining multiple pixel layers, pass `layers: [{ name, mode: 'replace', script }, ...]` in one `paint` call rather than separate calls per layer.
- **High-detail dramatic pixel scenes (`320×180`–`480×270`, exported at `3×`–`4×`)**: build a custom cohesive 24–48 color palette from 4–6 hue-shifted `px.ramp(...)` ramps (sky/atmosphere, distant haze, midground stone/metal, warm focal lights, foreground dark silhouette) instead of forcing 16 cramped colors. Stage monumental scale contrast with a dark foreground framing ledge or tiny lone silhouette (`12–24px` tall) looking into a deep sunlit midground landmark and low-contrast distant silhouettes with zero dark outlines. Sculpt clouds, cliffs, architecture, and foliage as crisp multi-value pixel clusters first; restrict Bayer dithering (`bayer4`/`bayer2`) to sky transitions, atmospheric haze, water shimmer, and localized light falloff rather than covering solid masonry in uniform checkerboard noise. Add 1–3px architectural rhythm (stepped spires, flying buttresses, tiny recessed lit windows, suspension cables, waterfalls, 1px broken water reflections, tiny 2–3px distant birds) on dedicated bottom-to-top layers.

## 2. Game assets: spritesheets, seamless tiles, and 9-slice UI

- **Spritesheets + automatic JSON atlas**: set canvas size to `[frameW * cols, frameH * rows]` and call `const sh = px.sheet({ frameSize: [32, 32], cols: 4, rows: 1 })`. Draw each cell inside `sh.frame(col, row, (localPx, fw, fh) => { ... })` (coordinates start at `0, 0` and clip automatically to the cell), and register clips with `sh.anim('walk', [0, 1, 2, 3], 8)`. `paint` automatically writes `<out>.json` beside `<out>.png` with scaled pixel coordinates and animation metadata ready for web or game engines.
- **Seamless tiles**: set `tile: true` with `pixel: true` so every `px.*` draw wraps toroidally across all edges. Use `px.tileFill({ kind: 'grass' | 'stone' | 'brick' | 'wood' | 'water' | 'sand' | 'roof', colors, seed, phase })` as a base, then hand-tune clusters on top. Verify the 2×2 repeat panel in the review sheet shows zero seam lines.
- **9-slice UI panels**: call `px.nineSlice(x, y, w, h, { fill, border, innerLight, innerShadow, corner, bevel })` for dialog boxes, inventory slots, health frames, and retro badges.

## 3. Pixel animation with `film`

Render pixel animations at native resolution (for example `size: [32, 32]` or `[240, 135]`, `fps: 8`–`15`) and pass `pixel: true` with an integer `scale` (for example `scale: 4`):

- `.gif`: looping crisp pixel GIF with zero muddy Floyd-Steinberg speckle and transparent alpha support when the HTML page uses `background: transparent`.
- `.apng` / `.webp`: lossless 8-bit alpha animated sprites for modern web and game UIs.
- `.mp4`: lossless PNG capture + integer nearest-neighbor upscale + high-bitrate sharp H.264 (`crf 14`, zero motion blur).
- Inside the animation page, load `<script src="/__favilla/paint.js"></script>` and initialize `const s = PaintStudio(canvas, { pixel: true, palette: 'endesga32' })`. Draw on integer coordinates inside `window.seek(t)`, call `s.flush()`, and step motion on discrete pixel boundaries (`Math.round(...)`) rather than sub-pixel floats.

## 4. Pixel art in web pages

Whenever placing pixel art assets or canvases on a webpage:

- Apply `image-rendering: pixelated; image-rendering: crisp-edges;` on every pixel `<img>`, `<canvas>`, and sprite container.
- Display pixel images at **integer multiples** of their native size (never fractional CSS sizes like `width: 137px` for a `32px` sprite, which causes uneven "mixels").
- For crisp spritesheet CSS animations, use `animation: walk 0.5s steps(4) infinite` moving `background-position` by exact integer frame widths.
- For scalable retro UI containers from a 9-slice asset, use CSS `border-image-source` / `border-image-slice` with `image-rendering: pixelated`.
- Keep pixel density and typography locked to the integer pixel medium (`1px` sprites never mix with `4px` background tiles in the same plane; pure scenes carry zero overlaid text). When a title screen, HUD, or sign asks for words, render integer bitmap glyphs via `px.text(x, y, "标题", { size: 12, scale: 2, align: "center", dir: "h" | "v", color, shadow, outline })`, load a true bitmap font, or place copy inside a dedicated `px.nineSlice` / solid HUD panel — never float smooth vector HTML fonts raw over pixel art.
