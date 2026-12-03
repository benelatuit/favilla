# Cinema Vendor Imports, `@favilla/npr`, Transitions, MotionKit & Foley Reference

All virtual assets below are served offline by `film` (never search disk or fetch external CDNs) and are **100% deterministic from `t`**.

## 1. Auto-Injected Offline ES Module Importmap

- `import { createStage2D, inside, sampleBezier, frenetFrames, ribbonPath, taperStroke, capsuleSegment, solveIK, solveVerletChain, ink, limb, plume, dryBrush, paperLayer, softGlow, warpQuad, stepTime } from '@favilla/cel'` -> `/__favilla/cel.js`
- `import * as THREE from 'three'` -> `/__favilla/vendor/three.module.js` (`three@0.187` WebGL2)
- `import { ... } from 'three/addons/...'` -> `/__favilla/vendor/three-addons/...` (`EffectComposer`, `RenderPass`, `UnrealBloomPass`, `ShaderPass`, `OutputPass`, `SMAAPass`, `BokehPass`, `RoomEnvironment`, `Sky`, `Water`, `Reflector`, `MarchingCubes`, `Line2`, `RoundedBoxGeometry`, `GLTFLoader`, `SVGLoader`, `HDRLoader`, `OrbitControls`, `BufferGeometryUtils`, etc.)
- `import { createSkyEnv, createComposer, createPlanarMirror, createPaintedCard, paintedCardMaterial, surfaceMaterial, machinedMaterial, toonMaterial, stylizeScene, InkOutlinePass, PainterlyPass, stepTime } from '@favilla/npr'` -> `/__favilla/npr.js`
- `import { createTimeline, animate, stagger, spring, svg } from 'animejs'` -> `/__favilla/vendor/anime.esm.js` (`autoplay: false`, scrub via `tl.seek(t * 1000)`)
- `import { crossWarp, lumaWipe, zoomBlur, lightLeak, flashCut } from '@favilla/transitions'` -> `/__favilla/transitions.js`

## 2. `@favilla/cel` — Universal 2D Curve Geometry, Kinematics & Multiplane Compositing

- `sampleBezier(svgOrPts, segs = 28)`, `frenetFrames(pts)` & `ribbonPath(svgOrFrames, widthFn, offsetFn)`:
  Samples SVG `M/L/H/V/C/Q/Z` curves or polylines into Frenet frames `{ x, y, tx, ty, nx, ny, u, total }` and sweeps closed `Path2D` ribbons with variable width `widthFn(u)` and lateral wave `offsetFn(u)`.
- `taperStroke(ctx, d, width = 2, color, startTaper = 0.28, endTaper = 0.38, waveFn)` (alias `ink`) & `capsuleSegment(ctx, d, w0, w1, fill, edgeColor, edgeWidth, openStart, waveFn)` (alias `limb`):
  Variable-taper curve strokes and seamless-outlined anatomical/mechanical segments whose outer contour renders behind fill so joints never show internal line seams.
- `solveIK(ax, ay, tx, ty, l1, l2, bend = 1) -> [jx, jy, ex, ey]` & `solveVerletChain(ax, ay, lengths, t, { gravity, wind, freq, amp, phase }) -> pts`:
  Deterministic 2-bone analytical IK and time-pure secondary-motion chain for articulated linkages, limbs, cables, tails, ribbons, and foliage.
- `inside(ctx, pathOrSvg, fn)`, `warpQuad(ctx, [tl, tr, br, bl], { curl, fill, stroke, lineWidth }, ({ ctx, at, path }) => ...)`, `softGlow`, `plume`, `dryBrush`, `paperLayer`:
  Clipped interior shading, curved bilinear 2D surface patches (`at(u, v)`) without 3D polygon facets, plus optional organic/textured stroke helpers.
- `createStage2D(width = 1920, height = 1080, scale = 1)`:
  `stage.layer(w?, h?)`, `stage.put(dstCtx, src, { alpha, blend, blur, dx, dy })`, `stage.camera(dstCtx, { x, y, zoom, roll, parallax }, drawFn)` (multiplane parallax camera), `stage.rimLight`, `stage.halo`, and `stage.castShadow`.

## 3. `@favilla/npr` — Procedural PBR Surface Maps, HDR Composer, Planar Mirrors & Stylized Passes

- `createSkyEnv(renderer, { scene?, zenith = '#1b2b4b', horizon = '#6c8ab5', ground = '#231f28', sunDir = [0.4, 0.55, -0.6], sunColor = '#ffd9a6', sunSize = 0.08, intensity = 1 }) -> { texture, apply(scene) }`:
  Boxless procedural atmospheric PMREM IBL so PBR metals/stone/water never crush to pitch-black or reflect white studio boxes.
- `createComposer(renderer, scene, camera, { preset = 'cinematic', bloom = 0.4, bloomThreshold = 0.82, bloomRadius = 0.38, ink = 0.75, inkColor = '#1c1826', inkWidth = 1.25, boil = 0, brush = 0, halation = 0.22, grain = 0.025, vignette = 0.24, samples = 4 }) -> { composer, render(t?), setSize(w, h), passes }`:
  Uses a `HalfFloatType` MSAA HDR target and sets `renderer.toneMapping = NoToneMapping` so `OutputPass` tone-maps exactly once (zero double-ACES shadow crush). Presets: `'anime'` (`色トレス` normal+depth ink outlines + warm `撮影` halation), `'watercolor'` (edge-preserving gouache brush + sepia trace + paper tooth), `'cinematic'` (clean HDR bloom + subtle halation), `'clean'`.
- `toonMaterial({ color, shadowColor?, highlightColor?, rimColor = '#fff4e0', steps = 3, softness = 0.04, rimPower = 3.2, rimStrength = 0.35, map?, emissive?, emissiveIntensity? })` & `stylizeScene(root, opts?)`:
  Multi-band cel/gouache shading with hue-shifted cool shadows (never black multiply) + Fresnel rim light + ground bounce; `stylizeScene` upgrades an entire group/GLTF while keeping `mesh.userData.keepMaterial` untouched.
- `createPaintedCard(texOrCanvas, { size?, height = 2, anchorY = 0, position?, sway = 0.06, windSpeed = 1.35, gust?, sunDir?, rimColor = '#ffdca4', rimStrength = 0.45, litMap?, litIntensity = 1 })`:
  2.5D anime `美術ボード` plate in 3D space (accepts `THREE.Texture` or `HTMLCanvasElement`): bottom-anchored `y = 0`, quadratic height-bent breeze/gust sway, optical edge-alpha sunset rim translucency, `_lit` window cross-fade (`card.setLit(v)`), and zero box-outline artifacts.
- `createPlanarMirror(renderer, scene, camera, { y = 0, width = 120, depth = 120, mode = 'asphalt' | 'water', wetness = 0.78, puddleCoverage = 0.48, roughSmear = 0.55, ripples = 0.3, baseColor = '#1c1f2b' })`:
  Real offscreen planar reflection (`uMirror`) automatically updated inside `composer.render(t)` — crisp puddle/water mirror with wind/raindrop ripples plus vertical roughness smear on damp asphalt.
- `surfaceMaterial((u, v, x, y, size) => ({ h, rough?, ax?, ay? }), { size = 256, bump = 1, color, metalness, roughness, anisotropy, clearcoat, cacheKey? })` & `machinedMaterial(kind, opts)`:
  Universal finite-difference procedural surface synthesizer generating coupled `normalMap` + `roughnessMap` + directional `anisotropyMap` on `MeshPhysicalMaterial` for any physical material (stone, timber, fabric, leather, ceramic, brushed/machined metal, asphalt).
- `stepTime(t, fps = 12) -> number`: Quantizes character/cloth/FX animation to `12fps` twos (`一拍二`) while keeping camera `t` smooth at `24/30fps`.

## 4. Procedural Foley SFX (`window.filmEvents` / `sfx`) & `MotionKit` (`/__favilla/motion.js`)

- **Foley cues**: `{ at: number, type: 'whoosh' | 'impact' | 'sub-drop' | 'riser' | 'click' | 'shimmer' | 'boom' | 'footstep', gain?: 0..1.5, pitch?: 0.5..2.0, duration?: number, pan?: -1..1 }`. Mixed at 48kHz stereo with `sound` (BGM) and optional `voice` ducking.
- **`const m = MotionKit({ seed: 7 })`**: `m.spring(t, kf, opts)`, `m.follow(t, kf, idx, opts)`, `m.relay(t, shots, opts)`, `m.eyeTrace(t, anchors)`, `m.audio(t)` (`bpm`, `bass`, `mid`, `high`, `onset`), plus Canvas2D `m.stage3D(...)` and `m.compositor(canvas, opts)`. Pre-bake 2D `PaintStudio` (`/​​__favilla/paint.js`) layers in `window.ready`.
