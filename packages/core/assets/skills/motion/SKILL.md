---
name: motion
description: Directing, animating, rendering, and critiquing cinema, product launches, trailers, MVs, kinetic typography, 2D/2.5D multiplane shorts, and 3D/shader worlds with film and watch. Read before building any animation or video; open refs/cinema-kit.md for @favilla/cel, @favilla/npr, Three.js/Anime.js vendor imports, MotionKit, and Foley SFX.
---

# Cinema & Motion Direction (`film` & `watch`)

Work like a film director and technical artist: choose the aesthetic and native engine that fit the subject without locking into any house style, keep geometry honest to the chosen medium, decouple simulation/timing from rendering, inspect full-resolution `stills` and `0.1s` `strip` sheets before full renders, and verify final continuity with `watch`.

## 1. Pick any aesthetic freely — keep geometry honest to the medium

`film` serves your workspace locally and **auto-injects an offline `<script type="importmap">`** for `"three"`, `"three/addons/"`, `"@favilla/npr"`, `"@favilla/cel"`, `"animejs"`, and `"@favilla/transitions"` (plus `/__favilla/motion.js` and `/__favilla/paint.js`):

- **Medium-form honesty (zero primitive-mesh snowmen or plastic defaults)**: Never assemble organic humans, birds, animals, hands, drapery, or clouds out of bare `SphereGeometry` / `ConeGeometry` / `CylinderGeometry` primitives — they immediately look like rough CG toys regardless of lighting. For organic subjects without sculpted 3D meshes, use continuous 2D Bezier/ribbon silhouettes, IK, and multiplane plates (`@favilla/cel` + `PaintStudio` or `createPaintedCard`); for 3D architecture, machinery, products, landscapes, and abstract worlds, pair beveled/displaced geometry with `createSkyEnv` + coupled procedural `surfaceMaterial` (`normal + roughness + anisotropy`) + HDR `createComposer`.
- **3D Worlds, Product Reels & Custom Shaders (`Three.js` + GLSL + `@favilla/npr`)**: Attach procedural IBL via `createSkyEnv(renderer, { scene, ... })`, build physical micro-surfaces via `surfaceMaterial((u, v) => ({ h, rough, ax, ay }))` (or `machinedMaterial`), add real planar reflections via `createPlanarMirror`, and render through `createComposer(renderer, scene, camera, { preset: 'cinematic' | 'anime' | 'watercolor' })`.
- **Kinetic Typography, UI Showcases & Vector Motion (`HTML/SVG + Anime.js`)**: Import `{ createTimeline, animate, stagger, spring, svg }` from `'animejs'` on a paused timeline (`autoplay: false`, `window.seek = (t) => tl.seek(t * 1000)`), pairing crisp `1920×1080` layouts with `@favilla/transitions`.
- **2D / 2.5D Multiplane Illustration & Character Cinema (`@favilla/cel` + `PaintStudio` + `MotionKit`)**: Stage parallax planes with `createStage2D(1920, 1080)` (`stage.camera`), variable-width Frenet curves (`ribbonPath`, `taperStroke`, `capsuleSegment`), analytical `solveIK` & `verletChain` follow-through, `warpQuad` curved surfaces, and silhouette `rimLight` / `halo` / `castShadow` (or mount 2D canvases onto `createPaintedCard` in 3D space).
- **Blender CLI & Pixel Art**: Use headless `blender -b -P scene.py` when installed and sculpted/raytraced 3D pays off, or `pixel: true, scale: 4` (`<skills>/pixel/SKILL.md`) for integer-grid pixel motion.

## 2. Rhythm, spatial staging & deterministic architecture

1. **Pacing & musical structure**: Read `m.audio(t)` (`bpm`, `beat`, `pulse`, `bass`, `mid`, `high`, `onset`, `isOnset`) when scoring to audio; lock cut points, camera impulses, and primary motion accents in `cuts.yaml` to real phrasing (`WIDE -> MEDIUM -> CLOSE` with motion overlap or match-cuts rather than static slides).
2. **Spatial hierarchy & restraint**: Separate foreground parallax, clear focal subject, and calm background with deliberate negative space; never stamp unrequested left-pinned title/subtitle blocks onto scenes.
3. **Decoupled ES modules & pure `window.seek(t)`**: Split complex pieces cleanly (`index.html`, `cuts.yaml`, `sim/`, `scene/`, `shots/`, `events.js`); pre-bake expensive static textures/plates once at startup and compute every frame purely from `t` and a seeded PRNG (zero cross-frame `pos += vel` drift, `Math.random()`, or `Date.now()`).

## 3. Fast 3-stage director loop

1. **Timeline & audio spine (`cuts.yaml` + `sound` + `sfx`)**: Lock shot boundaries and accents in `cuts.yaml`, pair with `music` or external `sound`, and emit `window.filmEvents` (`whoosh`, `impact`, `sub-drop`, `riser`, `click`, `shimmer`, `boom`, `footstep`) where Foley sharpens edits.
2. **Pass 1 & 2 — Full-res `stills` + `0.1s` `strip` (`0` encode cost)**: Inspect `film(page, stills: [t1, t2, t3, t4])` at native `1920×1080` (plus `crop` on focal details and `strip: { from, to, step: 0.1 }` across fast cuts). Fix geometry, lighting, or layout defects *before* video encoding.
3. **Pass 3 — Cached parallel render & `watch`**: Render `.mp4` (`film` caches ~2s segments and instant-remuxes audio-only changes), then run `watch(path, cuts: "cuts.yaml")` once to confirm zero freezes, clipping, or sync drift.

## 4. Minimal Deterministic Entry Contract (`index.html`)

```html
<!doctype html><meta charset="utf-8"><style>html,body,canvas{margin:0;width:100%;height:100%;overflow:hidden;background:#101216;display:block}</style>
<script src="/__favilla/motion.js"></script>
<script type="module">
// Import whichever engine fits your chosen direction: 'three', '@favilla/npr', '@favilla/cel', 'animejs', '@favilla/transitions'
const m = MotionKit({ seed: 11 });
window.duration = 12;
window.filmEvents = [{ at: 0.2, type: 'riser', duration: 1.2 }, { at: 1.4, type: 'impact', gain: 0.8 }];
window.seek = (t) => {
  const a = m.audio(t); // deterministic render at timestamp t (seconds)
};
</script>
```
