# 3D Anatomy, Volume Sweep & Natural Drapery (`refs/anatomy-drape.md`)

Never hand-guess disconnected 2D limb coordinates, and never force characters into stock school-uniform paper dolls. Solve living 3D proportions and foreshortening first with `s.mannequin`, then dress and render the figure in the artwork's own tradition (sumi-e ink, plein-air gouache, theatrical cel, woodblock silhouette, oil portrait, or chibi).

## 1. Solving 3D posture & proportions (`s.mannequin`)

```js
// Layer 1 ("under" or "far-body"): solve once by id; later layers read the exact cached rig via s.mannequin("wanderer")
const m = s.mannequin("wanderer", {
  feet: [620, 740],        // ground contact midpoint (or pass pelvis: [x,y] / waist: [x,y] for seated/half-body)
  height: 410,             // pixel height at this depth (use pr.heightAt(y, 1.72) when paired with s.persp!)
  heads: 6.8,              // 3.0 chibi | 5.2 child | 6.5–7.0 youth/adult | 7.6 heroic | 6.0 hunched elder
  build: "slender",        // "slender" | "average" | "athletic" | "broad" | "stocky" | "elder" (or bulk: 0.7..1.45)
  yaw: -28,                // 3D turn in degrees (-180..180; 0 = front, ±90 = profile, ±150 = 3/4 back view)
  pitch: -8,               // camera elevation (-40 low-angle heroic .. +40 high-angle overview)
  contrapposto: 0.65,      // -1..1: shifts weight onto stance leg & counter-tilts pelvis vs ribcage!
  twist: 14,               // spine axial torsion (deg) between hips and chest
  lean: [0.08, -0.04],     // [forward, side] lean
  pose: "stride",          // "stand"|"contrapposto"|"walk"|"stride"|"run"|"leap"|"sit"|"kneel"|"crouch"|"reach"|"guard"
  rHand: [705, 455],       // optional IK target; lifting above shoulder automatically shrugs that clavicle!
  lHand: [555, 530],
  lookAt: [880, 360],
});
```

### What `m` gives you across layers

- **Depth-sorted parts (`m.order` & `m.part(name)`)**:
  `m.order` lists `['farLeg', 'farArm', 'pelvis', 'ribcage', 'neck', 'nearLeg', 'head', 'nearArm']` sorted back-to-front by camera Z.
  `m.part("rForearm")` (or `"ribcage"`, `"pelvis"`, `"lThigh"`, `"lShin"`, `"nearArm"`, `"farLeg"`, etc.) returns `{ from, to, mid, r0, r1, z, foreshorten, tangent, normal }`.
- **Cranial & facial landmarks without forced face stamps (`m.headFrame()`)**:
  `const hf = m.headFrame();` returns `{ center, radius, cranium, jaw, chin, eyeLine, browLine, lEye, rEye, nose, mouth, lEar, rEar, crown, neckBase, yaw, pitch, tilt }`.
  Render features in your chosen style — minimalist Ghibli brush-dot eyes, angular comic ink planes, soft painterly chiaroscuro sockets, or detailed irises on close-ups — always aligned to `hf.eyeLine` and `hf.yaw`.
- **Optional construction check & anatomical volume block-in**:
  - `m.guide()` draws faint Loomis cranial crosshairs, ribcage ovoid, pelvis box, clavicle bar, and foreshortened cross-contour rings on a scratch check layer.
  - `m.volumes({ color: "#d8b094", shadowColor: "#8c6252", light: "upper-left", medium: "gouache" })` sweeps bare anatomical forms in back-to-front `m.order` with natural asymmetric human musculature (deltoid/bicep, brachioradialis forearm taper, quadriceps, high gastrocnemius calf belly & slender Achilles ankle) and auto-records 3D cylinder normals into `s.relief`!
- **Cached cross-layer pins**: `s.pins["wanderer.rHand"]`, `s.at("wanderer.head")`, `s.at("wanderer.lFoot")`, etc. persist across cached layers so props (staff, lantern, sword, guitar, reins) lock into the hand with zero coordinate drift.

## 2. Sculpting limbs, sleeves, hair & props (`s.sweep` & `s.ink`)

`s.sweep(points, widths, opts)` sweeps a smooth tapered, asymmetric, or anatomical volume along solved bones or curves (recording smooth 3D relief into `s.relief`):

```js
const arm = m.part("nearArm");
s.sweep([m.joints.rShoulder, m.joints.rElbow, m.joints.rHand], [arm.r0 * 1.45, arm.r0 * 1.3, arm.r1 * 1.7], {
  limb: "forearm",         // optional anatomical preset: "upperArm" | "forearm" | "thigh" | "shin" | "neck"
  color: "#2b3a4a",
  shadowColor: "#16202c",
  rimColor: "#8fb3cc",
  light: "upper-left",
  medium: "gouache",       // "gouache" | "cel" | "ink" | "wash" | "flat"
  cap: "flat",             // wide cuff at wrist ("round" | "taper" | "flat")
  ink: { color: "#12161f", width: 1.8, broken: 0.3, dry: 0.2, light: "upper-left" },
});
```

- `ink: { width, broken, dry, light }` and standalone `s.ink(pts, opts)` render **continuous pressure-tapered wet/dry calligraphy ribbons** (swelling in tight bends/shadow contours and tapering to hairline dry-brush bristle filaments at sunlit grazing peaks — never mechanical dashed lines).
- Use `s.sweep` for kimono/haori sleeves, bare limbs (`limb: "shin"|"forearm"`), boots, trousers, flowing hair locks, scarves, weapon shafts, horns, and tree limbs.

## 3. Gravity, wind & joint compression garments (`s.drape`)

Instead of rigid polygon pleats, `s.drape(spec)` solves natural catenary pipe folds plus radiating compression creases at bent joints or waist gathers:

```js
const cloak = s.drape({
  top: [m.joints.lShoulder, m.joints.rShoulder],
  length: m.height * 0.62,
  flare: 1.45,
  wind: [-42, 8],          // wind deflection [wx, wy] in px
  folds: 5,                // 2..8 seeded organic catenary ridges (never equal mechanical stripes)
  joints: m,               // auto-adds radiating compression creases at bent (>25°) elbows/knees & waist!
  pinch: [m.joints.waist], // optional explicit gather/brooch/belt cinch points (or [{ at: [x,y], radius, count }])
  color: "#7a2e26",
  shadowColor: "#3d1518",
  rimColor: "#e29a6b",
  backColor: "#281014",
  light: "upper-left",
  medium: "gouache",
  ink: { color: "#1c0d10", width: 1.6, broken: 0.3, light: "upper-left" },
});
s.material(cloak, "woven", { pitch: 5, contrast: 0.1 }); // clips linen weave strictly to cloak.outline, never bare skin!
```

Split multi-layer garments cleanly around the body (`far-cloak` layer behind `body`, `near-cloak` + `nearArm` layer in front) so weapons, guitars, or lanterns sit naturally between torso and foreground arm.

## 4. Hands, creatures & `2.5D` volumetric light marriage

- **Articulated hands**: `s.hand({ wrist: m.joints.rHand, angle: -25, size: m.headSize * 0.28, pose: "grip"|"open"|"point"|"rest", side: "right", skin, shadow, ink })`.
- **Animals & flocks**: `s.creature({ kind: "fox"|"bird"|"cat"|"dog"|"deer"|"horse"|"owl"|"fish", at: [x, y], size, pose, yaw, colors, light })` and `s.flock({ at: [x, y], count, spread, size, color })`.
- **Unified `2.5D` volumetric pass (`s.light3d`)**: Because `m.volumes`, `s.sweep`, `s.drape`, and `s.material` populate `s.relief` with 3D normals and depth, calling `s.light3d({ azimuth: "upper-left", altitude: 38, key: { color: "#fff1d4", intensity: 0.42 }, bounce: { color: "#6886b4", intensity: 0.2 }, rim: { color: "#fff8eb", intensity: 0.32 }, ao: 0.35, shadow: 0.22, sss: 0.14 })` at the end of the character layer unifies cross-limb self-shadowing, fold crevice AO, warm skin/cloth terminator SSS, and backlit Fresnel rim while keeping dark ink contours crisp! Pair with layer `lightWrap: 0.3` against bright skies.
