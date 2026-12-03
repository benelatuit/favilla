# 2D Perspective Joinery & 3D Camera Forms (`refs/world-3d.md`)

Lock architectural exteriors, interiors, streets, and hard-surface props to a single horizon and vanishing structure so figures and props sit on solid ground.

## 1. Fast 2D architectural perspective (`s.persp`)

Ideal for streets, interiors, shrines, bridges, courtyards, and rooms where painterly surface texture matters:

```js
const pr = s.persp({
  horizon: 360,            // eye-level Y on canvas
  vpLeft: [-220, 360],     // left vanishing point (omit for 1-point perspective centered on vpRight/vp)
  vpRight: [1480, 360],    // right vanishing point
  vpVert: [640, -1800],    // optional 3rd vertical vanishing point for towering spires/canyons
});
```

- **Scale lock for figures & props**: `const h = pr.heightAt(footY, 1.7, { refY: 720, refH: 380 });` — computes exact perspective pixel height at any ground `footY` relative to the horizon!
- **Perspective planes & architectural joinery**:
  - `pr.wall(side, x0, x1, yTopRef, yBotRef, { color, material: "stone"|"brick"|"plaster"|"wood"|"tile"|"slate", light })`
  - `pr.inset(wallSpec, u0, u1, v0, v1, { depth, jambColor, fill, mullion })` — recessed windows, arches, alcoves, doorways with visible thickness jambs!
  - `pr.shoji(wallSpec, u0, u1, v0, v1, { cols, rows, frameColor, paperColor, glow })` / `pr.frame(...)`
  - `pr.railing(p0, p1, { height, posts, railColor, balusterWidth })`
  - `pr.tiers(rectOrPts, { steps, riserColor, treadColor, light })` — stone steps, terraced roofs, bleachers
  - `pr.pave({ y0, y1, vp, cols, rows, material: "cobble"|"flagstone"|"plank", colors, wear })` — receding ground paving

Concentrate crisp mortar/plank joinery near the focal plane and let distant walls quiet down into broad wash planes (`疏密对比`).

## 2. Z-buffered 3D hard-surface & prop studio (`s.cam3d`)

Ideal for mechanical instruments, turntables, vehicles, clockwork, monuments, isometric dioramas, or multi-tower skylines:

```js
const cam = s.cam3d({
  eye: [18, 12, 24],
  target: [0, 3, 0],
  fov: 38,
  light: [-0.6, 0.75, 0.45],
  ambient: "#263244",
  sunColor: "#ffe9c8",
});

cam.box({ at: [0, 2, 0], size: [8, 4, 6], rotY: 0.35, color: "#5c6470", edge: "#1b1f26" });
cam.arch({ at: [0, 4, 3.1], span: 3.4, height: 3.2, depth: 0.8, color: "#787f8a" });
cam.lathe({ at: [5, 0, 2], profile: [[0, 0], [1.4, 0], [1.1, 0.6], [0.4, 3.2], [0.9, 3.6]], segs: 28, color: "#c88a36" });
cam.flush(); // auto-flushed before 2D strokes, or call explicitly before overpainting painterly washes/moss/weathering
```

- **Primitives**: `cam.box`, `cam.prism`, `cam.cylinder`, `cam.cone`, `cam.sphere`, `cam.arch`, `cam.lathe`, `cam.extrude`, `cam.plane`, `cam.repeat` (instanced colonnades/bridges).
- **Painterly finish over 3D**: Never leave raw flat CAD polygons as the final look — overpaint focal edges with `s.brush` / `s.dabs`, add weathering/moss, or pass a hard-surface render through `s.engrave` / `s.halftone` (see `refs/print-ui.md`) for editorial technical plates.

## 3. Projective micro-materials (`s.material`) & blue-noise scatter (`s.scatter`)

Replace repetitive 60-line tile/stone/wildflower `for` loops with perspective-correct micro-materials and Poisson blue-noise instancing:

```js
// 4-corner quad uses true 3D projective homography for courses, cross-joints, and shingle overlap!
s.material([[240, 290], [610, 240], [630, 520], [220, 560]], "masonry", {
  color: "#8b847a", mortarColor: "#48433d", rows: 9, cols: 6, jitter: 0.24, wear: 0.32, moss: 0.18, light: "upper-left",
});
s.material([[205, 285], [635, 225], [685, 260], [180, 320]], "shingle", {
  color: "#46515c", rows: 8, cols: 14, arch: 0.35, overlap: 0.24, wear: 0.22, light: "upper-left",
});
// Other kinds: "foliage" (directional leaf-card clusters), "bark" (anisotropic fissures + moss), "waterRipple" (horizonY wave foreshortening), "woven" (2-arg s.material("woven", opts) over layer alpha).

// Perspective blue-noise scatter: auto-scales by horizonY, avoids hero focal zones, sorts back-to-front by y!
s.scatter([[0, 480], [s.W, 460], [s.W, s.H], [0, s.H]], {
  count: 54, horizonY: 360, farScale: 0.2, nearScale: 1.05, wind: [14, 2], avoid: [[640, 560, 110]],
}, ({ x, y, scale, fog, lean, rand }) => {
  const c = s.mix(rand > 0.35 ? "#f2d16b" : "#e87a5d", "#9eb8c9", fog * 0.65);
  s.dabs({ circle: [x + lean * 6 * scale, y, 9 * scale] }, { count: 4, size: [3 * scale, 6 * scale], colors: [c] });
});
```
