// Favilla paint engine — Z-buffered 3D perspective scaffold rendered as 2D anime gouache/cel planes.
  /**
   * True 3D pinhole camera (`cam3d`) with wide-angle perspective, Dutch roll, Sutherland-Hodgman near-plane
   * frustum clipping, normal-lit painterly/cel faces, Z-depth aerial fog, ink contours and lit ridge bevels.
   */
  function createCamera3D(studio, opts = {}, bgSource = null) {
    const W = studio.W, H = studio.H;
    const eye = (opts.eye ?? opts.pos ?? opts.from ?? [0, 3, 16]).map(Number);
    const at = (opts.at ?? opts.target ?? opts.lookAt ?? opts.to ?? [0, 6, 0]).map(Number);
    const fov = clamp(Number(opts.fov ?? 64), 12, 135);
    const rollRad = ((Number(opts.roll ?? 0)) * Math.PI) / 180;
    const near = Math.max(0.15, Number(opts.near ?? 0.35));
    const focal = (H * 0.5) / Math.tan((fov * Math.PI) / 360);
    const px0 = Number(opts.center?.[0] ?? W * 0.5);
    const py0 = Number(opts.center?.[1] ?? H * 0.5);

    const vSub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
    const vAdd = (a, b) => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
    const vScale = (a, k) => [a[0] * k, a[1] * k, a[2] * k];
    const vDot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
    const vCross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
    const vNorm = (a) => {
      const l = Math.hypot(a[0], a[1], a[2]);
      return l > 1e-8 ? [a[0] / l, a[1] / l, a[2] / l] : [0, 0, 1];
    };

    const F = vNorm(vSub(at, eye));
    let upRef = [0, 1, 0];
    if (Math.abs(vDot(F, upRef)) > 0.985) upRef = [0, 0, 1];
    // Standard right-handed 3D camera (OpenGL / Three.js): +X right, +Y up, +Z toward viewer when eye.z > at.z.
    const R0 = vNorm(vCross(F, upRef));
    const U0 = vNorm(vCross(R0, F));
    const cr = Math.cos(rollRad), sr = Math.sin(rollRad);
    const R = [R0[0] * cr + U0[0] * sr, R0[1] * cr + U0[1] * sr, R0[2] * cr + U0[2] * sr];
    const U = [-R0[0] * sr + U0[0] * cr, -R0[1] * sr + U0[1] * cr, -R0[2] * sr + U0[2] * cr];

    const parseLightColor = (val, fallbackHex, scaleBase = [255, 245, 228]) => {
      if (typeof val === 'number' && Number.isFinite(val)) {
        const k = clamp(val, 0.08, 1.5);
        return scaleBase.map((c) => clamp(Math.round(c * k), 0, 255));
      }
      return parseColor(val ?? fallbackHex);
    };
    const lightPt = opts.lightPos && Array.isArray(opts.lightPos) ? opts.lightPos.map(Number) : null;
    const lightDir = vNorm(Array.isArray(opts.light) ? opts.light.map(Number) : [0.42, 0.72, 0.35]);
    const rawAmb = parseLightColor(opts.ambient, '#2b3650', [84, 102, 146]);
    const ambRgb = opts.crushBlack ? rawAmb : [Math.max(26, rawAmb[0]), Math.max(32, rawAmb[1]), Math.max(46, rawAmb[2])];
    const sunRgb = parseLightColor(opts.sun, '#fff5e4', [255, 245, 228]);
    const fog = opts.fog ? {
      rgb: parseColor(opts.fog.color ?? '#cfdbe8'),
      near: Number(opts.fog.near ?? 10),
      far: Math.max(Number(opts.fog.near ?? 10) + 1, Number(opts.fog.far ?? 65)),
      strength: clamp(Number(opts.fog.strength ?? 0.88), 0, 1),
    } : null;

    const toCam = (p) => {
      const dx = p[0] - eye[0], dy = p[1] - eye[1], dz = p[2] - eye[2];
      return [dx * R[0] + dy * R[1] + dz * R[2], dx * U[0] + dy * U[1] + dz * U[2], dx * F[0] + dy * F[1] + dz * F[2]];
    };
    const camToScreen = (c) => [px0 + (c[0] / c[2]) * focal, py0 - (c[1] / c[2]) * focal, c[2], focal / c[2]];
    const project = (p) => {
      const c = toCam(p);
      return c[2] >= near ? camToScreen(c) : null;
    };

    /** Exact inverse raycast from a 2D screen point `(sx, sy)` onto horizontal plane `y = planeY` for foolproof ground planting! */
    const groundAt = (sx, sy, planeY = 0) => {
      const nx = (Number(sx) - px0) / focal;
      const ny = -(Number(sy) - py0) / focal;
      const dir = vNorm([
        F[0] + R[0] * nx + U[0] * ny,
        F[1] + R[1] * nx + U[1] * ny,
        F[2] + R[2] * nx + U[2] * ny,
      ]);
      if (Math.abs(dir[1]) < 1e-5) return null;
      const t = (Number(planeY) - eye[1]) / dir[1];
      if (t <= near) return null;
      const pos = [eye[0] + dir[0] * t, Number(planeY), eye[2] + dir[2] * t];
      const pr = project(pos);
      if (!pr) return null;
      return {
        pos,
        screen: [pr[0], pr[1]],
        depth: pr[2],
        scale: pr[3],
        heightPx: (meters = 1.7) => {
          const top = project([pos[0], pos[1] + Number(meters), pos[2]]);
          return top ? Math.hypot(top[0] - pr[0], top[1] - pr[1]) : Math.abs(Number(meters) * pr[3]);
        },
      };
    };

    /** Project an upright 3D wall span `(p0 -> p1, height h)` directly to an exact 2D screen quad `[TL, TR, BR, BL]` for 2D hand painting! */
    const wallQuad = (p0, p1, h) => {
      const a = p0.map(Number), b = p1.map(Number);
      const pts = [[a[0], a[1] + Number(h), a[2]], [b[0], b[1] + Number(h), b[2]], b, a].map(project);
      return pts.every(Boolean) ? pts.map((q) => [q[0], q[1]]) : null;
    };

    const clipNear = (camPts) => {
      const out = [];
      for (let i = 0; i < camPts.length; i++) {
        const a = camPts[i], b = camPts[(i + 1) % camPts.length];
        const aIn = a[2] >= near, bIn = b[2] >= near;
        if (aIn && bIn) out.push(b);
        else if (aIn && !bIn) {
          const t = (near - a[2]) / (b[2] - a[2]);
          out.push([a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, near]);
        } else if (!aIn && bIn) {
          const t = (near - a[2]) / (b[2] - a[2]);
          out.push([a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, near]);
          out.push(b);
        }
      }
      return out;
    };

    const fogColor = (rgb, depth) => {
      if (!fog) return rgb;
      const fk = smooth(fog.near, fog.far, depth) * fog.strength;
      return fk > 0 ? mixRgb(rgb, fog.rgb, fk) : rgb;
    };

    const lightScreenDir = (() => {
      const lx = vDot(lightDir, R), ly = -vDot(lightDir, U);
      const ll = Math.hypot(lx, ly);
      return ll > 1e-5 ? [lx / ll, ly / ll] : [0, -1];
    })();

    const gTris = [];
    const mats = [];
    const overlayQueue = [];
    const contactShadows = [];
    let nextObjId = 1;
    let lastZBuf = null;

    function clipVertsNear(verts) {
      const out = [];
      for (let i = 0; i < verts.length; i++) {
        const a = verts[i], b = verts[(i + 1) % verts.length];
        const aIn = a[2] >= near, bIn = b[2] >= near;
        if (aIn && bIn) out.push(b);
        else if (aIn && !bIn) {
          const t = (near - a[2]) / (b[2] - a[2]);
          out.push(a.map((av, k) => (k === 2 ? near : av + (b[k] - av) * t)));
        } else if (!aIn && bIn) {
          const t = (near - a[2]) / (b[2] - a[2]);
          out.push(a.map((av, k) => (k === 2 ? near : av + (b[k] - av) * t)));
          out.push(b);
        }
      }
      return out;
    }

    function poly3d(pts3d, mat = {}) {
      if (!Array.isArray(pts3d) || pts3d.length < 3) return;
      const cx = pts3d.reduce((s, p) => s + p[0], 0) / pts3d.length;
      const cy = pts3d.reduce((s, p) => s + p[1], 0) / pts3d.length;
      const cz = pts3d.reduce((s, p) => s + p[2], 0) / pts3d.length;
      const centroid = [cx, cy, cz];

      let faceN = vNorm(vCross(vSub(pts3d[1], pts3d[0]), vSub(pts3d[2], pts3d[0])));
      let flipSign = 1;
      if (mat.outwardFrom) {
        if (vDot(faceN, vSub(centroid, mat.outwardFrom)) < 0) { faceN = vScale(faceN, -1); flipSign = -1; }
        if (mat.cullBack && vDot(faceN, vSub(eye, centroid)) < -0.04) return;
      } else if (vDot(faceN, vSub(eye, centroid)) < 0) {
        faceN = vScale(faceN, -1); flipSign = -1;
      }

      const hasSmooth = Array.isArray(mat.normals) && mat.normals.length === pts3d.length;
      const hasUVs = Array.isArray(mat.uvs) && mat.uvs.length === pts3d.length;
      const vBias = Array.isArray(mat.vertexBias) && mat.vertexBias.length === pts3d.length ? mat.vertexBias : null;
      const sBias = Number(mat.depthBias ?? 0);
      const rawVerts = pts3d.map((p, i) => {
        const c = toCam(p);
        let vn = hasSmooth ? mat.normals[i] : faceN;
        if (hasSmooth && !mat.outwardFrom && flipSign < 0) vn = vScale(vn, -1);
        const uv = hasUVs ? mat.uvs[i] : [0, 0];
        return [c[0], c[1], c[2], vn[0], vn[1], vn[2], vBias ? vBias[i] : sBias, Number(uv[0] ?? 0), Number(uv[1] ?? 0)];
      });
      const clipped = clipVertsNear(rawVerts);
      if (clipped.length < 3) return;
      const proj = clipped.map((v) => {
        const s = camToScreen(v);
        return [s[0], s[1], v[2], 1 / v[2], v[3], v[4], v[5], Math.max(near * 0.25, v[2] + v[6]), v[7] ?? 0, v[8] ?? 0];
      });
      const depth = clipped.reduce((s, v) => s + v[2], 0) / clipped.length;

      // Custom brush or translucent/blended faces composite in `overlayQueue` after the solid G-Buffer pass
      if (!mat._texData && (mat.brush || (mat.opacity !== undefined && Number(mat.opacity) < 0.94) || (mat.blend && mat.blend !== 'normal'))) {
        const L = lightPt ? vNorm(vSub(lightPt, centroid)) : lightDir;
        const ndotl = vDot(faceN, L);
        const baseRgb = parseColor(mat.color ?? '#4a566e');
        const litFactor = mat.cel ? (ndotl > 0.12 ? 0.92 : 0.14) : smooth(-0.08, 0.16, ndotl) * 0.78 + 0.14;
        const shadowTone = mixRgb([baseRgb[0] * 0.56, baseRgb[1] * 0.59, baseRgb[2] * 0.66], ambRgb, 0.36);
        const litTone = mixRgb([Math.min(255, baseRgb[0] * 1.14), Math.min(255, baseRgb[1] * 1.14), Math.min(255, baseRgb[2] * 1.14)], sunRgb, 0.42);
        const faceRgb = fogColor(mat.unlit ? baseRgb : mixRgb(shadowTone, litTone, litFactor), depth);
        overlayQueue.push({
          depth: depth + sBias,
          draw: () => {
            const poly2 = proj.map((q) => [q[0], q[1]]);
            if (mat.brush) {
              studio.fill(poly2, { fill: mat.fill ?? 'wash', brush: mat.brush, color: faceRgb, opacity: mat.opacity ?? 1, blend: mat.blend });
            } else {
              const ctx = studio.ctx;
              ctx.save();
              ctx.globalAlpha = clamp(mat.opacity ?? 1);
              if (mat.blend && BLENDS[mat.blend]) ctx.globalCompositeOperation = BLENDS[mat.blend];
              ctx.beginPath();
              ctx.moveTo(poly2[0][0], poly2[0][1]);
              for (let i = 1; i < poly2.length; i++) ctx.lineTo(poly2[i][0], poly2[i][1]);
              ctx.closePath();
              ctx.fillStyle = rgbCss(faceRgb);
              ctx.fill();
              ctx.restore();
            }
          },
        });
        return;
      }

      // Solid 3D surface -> G-Buffer triangle queue (`2D Anime 美術ボード Shader`)
      let bestLen = -1, tx = 1, ty = 0;
      for (let i = 0; i < proj.length; i++) {
        const a = proj[i], b = proj[(i + 1) % proj.length];
        const dx = b[0] - a[0], dy = b[1] - a[1];
        const l2 = dx * dx + dy * dy;
        if (l2 > bestLen && l2 > 1e-4) {
          bestLen = l2;
          const inv = 1 / Math.sqrt(l2);
          tx = dx * inv; ty = dy * inv;
        }
      }
      let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
      for (const q of proj) {
        if (q[0] < minX) minX = q[0];
        if (q[1] < minY) minY = q[1];
        if (q[0] > maxX) maxX = q[0];
        if (q[1] > maxY) maxY = q[1];
      }
      const flags =
        (mat.unlit ? 1 : 0) |
        (mat.cel ? 2 : 0) |
        (mat.ink === false ? 4 : 0) |
        (hasSmooth || mat.smooth ? 8 : 0) |
        (mat.glowCore ? 16 : 0) |
        (mat.grain === 'none' ? 32 : 0) |
        (mat.bevel === false ? 64 : 0);
      let minW = Infinity, maxW = -Infinity;
      for (const p of pts3d) {
        if (p[1] < minW) minW = p[1];
        if (p[1] > maxW) maxW = p[1];
      }
      const matIdx = mats.length;
      mats.push({
        baseRgb: parseColor(mat.color ?? '#4a566e'),
        glowRgb: mat.glowCore ? parseColor(mat.glowCore) : null,
        inkCustom: typeof mat.ink === 'string' ? parseColor(mat.ink) : typeof mat.outline === 'string' ? parseColor(mat.outline) : null,
        texData: mat._texData ?? null,
        texW: mat._texW ?? 0,
        texH: mat._texH ?? 0,
        shade: Number(mat.shade ?? 1),
        inkOpacity: Number(mat.inkOpacity ?? 0.62),
        inkWidth: Number(mat.inkWidth ?? 1.0),
        courses: Number(mat.courses ?? 0),
        worldH: Math.max(1.5, maxW - minW),
        flags,
        tx,
        ty,
        bx0: minX,
        by0: minY,
        bw: Math.max(1, maxX - minX),
        bh: Math.max(1, maxY - minY),
      });
      const objId = mat._objId ?? nextObjId++;
      for (let i = 1; i < proj.length - 1; i++) {
        gTris.push({ a: proj[0], b: proj[i], c: proj[i + 1], matIdx, objId });
      }
    }

    const quad3d = (p0, p1, p2, p3, mat) => poly3d([p0, p1, p2, p3], mat);

    const rotPoint = (p, origin, yaw = 0, pitch = 0, roll = 0) => {
      let x = p[0] - origin[0], y = p[1] - origin[1], z = p[2] - origin[2];
      if (roll) { const r = (roll * Math.PI) / 180, c = Math.cos(r), s = Math.sin(r); [x, y] = [x * c - y * s, x * s + y * c]; }
      if (pitch) { const r = (pitch * Math.PI) / 180, c = Math.cos(r), s = Math.sin(r); [y, z] = [y * c - z * s, y * s + z * c]; }
      if (yaw) { const r = (yaw * Math.PI) / 180, c = Math.cos(r), s = Math.sin(r); [x, z] = [x * c + z * s, -x * s + z * c]; }
      return [x + origin[0], y + origin[1], z + origin[2]];
    };

    function box(center, size, mat = {}) {
      const [cx, cy, cz] = center.map(Number);
      const [wx, wy, wz] = Array.isArray(size) ? size.map((v) => Number(v) * 0.5) : [size * 0.5, size * 0.5, size * 0.5];
      const yaw = Number(mat.yaw ?? 0), pitch = Number(mat.pitch ?? 0), roll = Number(mat.roll ?? 0);
      const V = [
        [-wx, -wy, -wz], [wx, -wy, -wz], [wx, wy, -wz], [-wx, wy, -wz],
        [-wx, -wy, wz], [wx, -wy, wz], [wx, wy, wz], [-wx, wy, wz],
      ].map((d) => rotPoint([cx + d[0], cy + d[1], cz + d[2]], [cx, cy, cz], yaw, pitch, roll));
      const objId = nextObjId++;
      const m = { ...mat, _objId: objId, outwardFrom: [cx, cy, cz], cullBack: mat.cullBack ?? (mat.opacity === undefined || mat.opacity >= 0.99) };
      const faces = [[0, 1, 2, 3], [5, 4, 7, 6], [4, 0, 3, 7], [1, 5, 6, 2], [3, 2, 6, 7], [4, 5, 1, 0]];
      for (const [a, b, c, d] of faces) poly3d([V[a], V[b], V[c], V[d]], m);
    }

    function prism(a, b, c = {}, d = {}, e = {}) {
      let sidesOrRing, baseCenter, r0, r1, h, mat;
      const aIsPt3 = Array.isArray(a) && a.length === 3 && !Array.isArray(a[0]);
      if (aIsPt3 && b && typeof b === 'object' && !Array.isArray(b)) {
        baseCenter = a;
        sidesOrRing = b.sides ?? b.ring ?? 4;
        r0 = Number(b.radius ?? b.r0 ?? b.baseRadius ?? 3);
        r1 = Number(b.topRadius ?? b.r1 ?? 0);
        h = Number(b.height ?? b.h ?? 8);
        mat = { ...b, ...c };
      } else if (aIsPt3 && typeof b === 'number') {
        // Positional form: `cam.prism([x, y, z], radius, height, [sides], [mat])`
        baseCenter = a;
        r0 = Number(b);
        r1 = 0;
        h = typeof c === 'number' ? Number(c) : 8;
        if (typeof d === 'number' || Array.isArray(d)) {
          sidesOrRing = d;
          mat = e && typeof e === 'object' ? e : {};
        } else {
          sidesOrRing = 4;
          mat = d && typeof d === 'object' ? d : {};
        }
      } else if (aIsPt3 && Array.isArray(b) && b.length >= 3) {
        // `cam.prism([x, y, z], [r0, r1, h], [sidesOrMat], [mat])`
        baseCenter = a;
        [r0, r1, h] = b.map(Number);
        if (typeof c === 'number' || Array.isArray(c)) {
          sidesOrRing = c;
          mat = d && typeof d === 'object' ? d : {};
        } else {
          sidesOrRing = (c && c.sides) ?? 4;
          mat = { ...c, ...d };
        }
      } else {
        sidesOrRing = a;
        baseCenter = b;
        [r0, r1, h] = Array.isArray(c) ? c.map(Number) : [Number(c?.radius ?? 3), Number(c?.topRadius ?? 0), Number(c?.height ?? 8)];
        mat = d;
      }
      const [cx, y0, cz] = baseCenter.map(Number);
      const yaw = Number(mat.yaw ?? 0), pitch = Number(mat.pitch ?? 0), roll = Number(mat.roll ?? 0);
      const origin = [cx, y0 + h * 0.5, cz];
      const ring = Array.isArray(sidesOrRing)
        ? sidesOrRing
        : Array.from({ length: Math.max(3, Math.round(sidesOrRing || 4)) }, (_, k) => {
          const a = (k / Math.max(3, Math.round(sidesOrRing || 4))) * Math.PI * 2 + Math.PI / 4;
          return [Math.cos(a), Math.sin(a)];
        });
      const n = ring.length;
      const objId = nextObjId++;
      const isSmooth = mat.smooth ?? (n >= 8 && !mat.faceted);
      const bot = ring.map(([ux, uz]) => rotPoint([cx + ux * r0, y0, cz + uz * r0], origin, yaw, pitch, roll));
      const top = ring.map(([ux, uz]) => rotPoint([cx + ux * r1, y0 + h, cz + uz * r1], origin, yaw, pitch, roll));
      const sideNorms = isSmooth
        ? ring.map(([ux, uz]) => vNorm(rotPoint([ux * Math.max(0.05, Math.abs(h)), r0 - r1, uz * Math.max(0.05, Math.abs(h))], [0, 0, 0], yaw, pitch, roll)))
        : null;
      const m = { ...mat, _objId: objId, outwardFrom: origin, cullBack: mat.cullBack ?? true };
      for (let i = 0; i < n; i++) {
        const j = (i + 1) % n;
        if (r1 <= 1e-4) {
          const apexN = sideNorms ? vNorm(vAdd(sideNorms[i], sideNorms[j])) : null;
          poly3d([bot[i], bot[j], top[0]], sideNorms ? { ...m, normals: [sideNorms[i], sideNorms[j], apexN] } : m);
        } else {
          poly3d([bot[i], bot[j], top[j], top[i]], sideNorms ? { ...m, normals: [sideNorms[i], sideNorms[j], sideNorms[j], sideNorms[i]] } : m);
        }
      }
      if (r0 > 1e-4 && mat.capBottom !== false) poly3d([...bot].reverse(), m);
      if (r1 > 1e-4 && mat.capTop !== false) poly3d(top, m);
    }

    /** 3D recessed Gothic lancet or Roman arch with reveal soffit thickness and portal-sorted window/opening shadow. */
    function arch(baseCenter, aOpts = {}, mat = {}) {
      const [cx, y0, cz] = baseCenter.map(Number);
      const h = Number(aOpts.height ?? 5.2);
      opening([cx, y0 + h * 0.5, cz], {
        ...aOpts,
        shape: aOpts.pointed !== false ? 'pointed' : 'arch',
        height: h,
      }, mat);
    }

    /**
     * True 3D recessed wall opening (`shape: "pointed" | "arch" | "circle" | "rect"`) with stone/timber jamb depth,
     * portal depth-bias so it carves cleanly into uncut `cam.box` walls without getting occluded, optional `glow`
     * interior, 3D `mullions: [cols, rows]`, rose `spokes`, or foreshortened tower `hands: [hourDeg, minDeg]`.
     */
    function opening(center, oOpts = {}, mat = {}) {
      const [cx, cy, cz] = center.map(Number);
      const shape = String(oOpts.shape ?? (oOpts.hands || oOpts.clock || oOpts.spokes ? 'circle' : oOpts.pointed ? 'pointed' : 'arch'));
      const r = Number(oOpts.radius ?? (oOpts.width !== undefined ? Number(oOpts.width) * 0.5 : 1.15));
      const hw = shape === 'circle' || shape === 'rose' || shape === 'clock' ? r : Number(oOpts.width ?? 2.2) * 0.5;
      const hh = shape === 'circle' || shape === 'rose' || shape === 'clock' ? Number(oOpts.height ? Number(oOpts.height) * 0.5 : r) : Number(oOpts.height ?? 4.0) * 0.5;
      const depth = Math.max(0.06, Math.abs(Number(oOpts.depth ?? Math.min(hw, hh) * 0.45)));
      const frame = Number(oOpts.frame ?? Math.min(hw, hh) * 0.16);

      // Build local tangent basis (uRight, uUp, uOut) on the wall surface
      let uOut, rawFace = null;
      const faceMap = { front: [0, 0, 1], back: [0, 0, -1], right: [1, 0, 0], left: [-1, 0, 0], top: [0, 1, 0] };
      const hasRot = oOpts.yaw !== undefined || oOpts.pitch !== undefined || oOpts.roll !== undefined || mat.yaw !== undefined || mat.pitch !== undefined || mat.roll !== undefined;
      const rYaw = Number(oOpts.yaw ?? mat.yaw ?? 0), rPitch = Number(oOpts.pitch ?? mat.pitch ?? 0), rRoll = Number(oOpts.roll ?? mat.roll ?? 0);
      if (Array.isArray(oOpts.normal) && oOpts.normal.length === 3) {
        uOut = vNorm(oOpts.normal.map(Number));
      } else if (typeof oOpts.face === 'string' && faceMap[oOpts.face]) {
        rawFace = faceMap[oOpts.face];
        uOut = hasRot ? vNorm(rotPoint(rawFace, [0, 0, 0], rYaw, rPitch, rRoll)) : rawFace;
      } else if (hasRot) {
        uOut = vNorm(rotPoint([0, 0, 1], [0, 0, 0], rYaw, rPitch, rRoll));
      } else {
        uOut = eye[2] >= cz ? [0, 0, 1] : [0, 0, -1];
      }
      const toEye = vSub(eye, [cx, cy, cz]);
      if (oOpts.cullBack !== false && vDot(uOut, toEye) <= 0.02) return;
      let uUp = Math.abs(uOut[1]) > 0.92 ? [0, 0, -1] : [0, 1, 0];
      const uRight = vNorm(vCross(uUp, uOut));
      uUp = vNorm(vCross(uOut, uRight));
      const wp = (lx, ly, lz) => [
        cx + uRight[0] * lx + uUp[0] * ly + uOut[0] * lz,
        cy + uRight[1] * lx + uUp[1] * ly + uOut[1] * lz,
        cz + uRight[2] * lx + uUp[2] * ly + uOut[2] * lz,
      ];

      const wallCamZ = toCam([cx, cy, cz])[2];
      if (wallCamZ < near) return;

      // 2D opening contour in wall-local (lx, ly), closed loop counter-clockwise
      const loop = [];
      let closed = true;
      if (shape === 'circle' || shape === 'rose' || shape === 'clock') {
        const segs = 16;
        for (let i = 0; i < segs; i++) {
          const a = (i / segs) * Math.PI * 2;
          loop.push([Math.cos(a) * hw, Math.sin(a) * hh]);
        }
      } else if (shape === 'rect') {
        loop.push([-hw, -hh], [hw, -hh], [hw, hh], [-hw, hh]);
      } else {
        const pointed = shape === 'pointed';
        const springY = -hh + hh * 2 * 0.56;
        const archH = hh - springY;
        const segs = 10;
        loop.push([-hw, -hh], [-hw, springY]);
        for (let i = 1; i < segs; i++) {
          const t = i / segs;
          let x, y;
          if (pointed) {
            if (t <= 0.5) {
              const u = t * 2;
              x = -hw * (1 - u) * (1 - u * 0.25);
              y = springY + archH * Math.sin(u * Math.PI * 0.5);
            } else {
              const u = (t - 0.5) * 2;
              x = hw * u * (0.75 + 0.25 * u);
              y = springY + archH * Math.cos(u * Math.PI * 0.5);
            }
          } else {
            const a = Math.PI * (1 - t);
            x = Math.cos(a) * hw;
            y = springY + Math.sin(a) * archH;
          }
          loop.push([x, y]);
        }
        loop.push([hw, springY], [hw, -hh]);
        closed = oOpts.sill !== false;
      }

      const wallRgb = parseColor(mat.color ?? '#4e5a72');
      const hasClock = Array.isArray(oOpts.hands) || oOpts.clock === true;
      const glowRgb = oOpts.glow ? parseColor(oOpts.glow) : null;
      const backCol = glowRgb
        ? mixRgb(glowRgb, [40, 26, 18], 0.22)
        : oOpts.recessColor
          ? parseColor(oOpts.recessColor)
          : hasClock
            ? parseColor(oOpts.dial ?? rgbCss(mixRgb(wallRgb, [22, 28, 42], 0.42)))
            : mixRgb(wallRgb, [8, 11, 20], 0.76);

      // Exact ray-to-wall-plane portal bias with grazing-angle `1 / cosTheta` compensation so steep side-wall canal/street windows never clip
      const openObjId = nextObjId++;
      const cosTheta = clamp(vDot(vNorm(toEye), uOut), 0.24, 1.0);
      const eyeDist = Math.max(0.25, vDot(toEye, uOut));
      const wallBiasAt = (lx, ly, lz, layerOff) => {
        const P = wp(lx, ly, lz);
        const tWall = lz < -1e-4 ? eyeDist / Math.max(0.25, eyeDist - lz) : 1;
        const pWall = [
          eye[0] + (P[0] - eye[0]) * tWall,
          eye[1] + (P[1] - eye[1]) * tWall,
          eye[2] + (P[2] - eye[2]) * tWall,
        ];
        const wZ = toCam(pWall)[2];
        const aZ = toCam(P)[2];
        const grazeOff = layerOff / cosTheta;
        return Math.max(near * 0.35, wZ - grazeOff) - aZ;
      };

      const dialGlow = glowRgb ? (hasClock ? mixRgb(wallRgb, glowRgb, 0.36) : glowRgb) : null;
      // Rasterize portal backplate across the full `lz=0` opening contour so zero wall pixels leak around tilted reveals
      const backPts = loop.map(([lx, ly]) => wp(lx, ly, 0));
      const backBias = loop.map(([lx, ly]) => wallBiasAt(lx, ly, 0, 0.42));
      poly3d(backPts, {
        ...mat,
        _objId: openObjId,
        color: dialGlow ? dialGlow : backCol,
        glowCore: dialGlow && !hasClock ? mixRgb(dialGlow, [255, 252, 240], 0.62) : null,
        unlit: !!(dialGlow && !hasClock),
        bevel: false,
        smooth: true,
        cullBack: false,
        vertexBias: backBias,
      });

      // Optional recessed mullions, Gothic spokes, or foreshortened 3D clock dial & hands (`layerOff = 0.48`: in front of backplate, behind jamb reveal!)
      const barCol = oOpts.barColor ?? rgbCss(mixRgb(wallRgb, [14, 18, 28], 0.58));
      const detailZ = -depth * 0.55;
      const pushDetailStroke = (lxA, lyA, lzA, lxB, lyB, lzB, wMul = 1, col = barCol) => {
        const p3a = wp(lxA, lyA, lzA), p3b = wp(lxB, lyB, lzB);
        const bA = wallBiasAt(lxA, lyA, lzA, 0.48), bB = wallBiasAt(lxB, lyB, lzB, 0.48);
        stroke3d([p3a, p3b], {
          brush: 'ink',
          color: col,
          width: Math.max(1.1, Number(oOpts.barWidth ?? 1.9) * wMul),
          curve: false,
          depthBias: (bA + bB) * 0.5,
        });
      };
      if (Array.isArray(oOpts.mullions) && oOpts.mullions.length >= 2) {
        const colsN = Math.max(1, Math.round(Number(oOpts.mullions[0])));
        const rowsN = Math.max(1, Math.round(Number(oOpts.mullions[1])));
        for (let c = 1; c < colsN; c++) {
          const x = -hw + (hw * 2 * c) / colsN;
          pushDetailStroke(x, -hh * 0.96, detailZ, x, hh * 0.72, detailZ, 0.95);
        }
        for (let rIdx = 1; rIdx < rowsN; rIdx++) {
          const y = -hh + (hh * 1.75 * rIdx) / rowsN;
          pushDetailStroke(-hw * 0.96, y, detailZ, hw * 0.96, y, detailZ, 0.85);
        }
      }
      if (Number(oOpts.spokes) > 0 && !hasClock) {
        const sp = Math.min(16, Math.round(Number(oOpts.spokes)));
        for (let k = 0; k < sp; k++) {
          const a = (k / sp) * Math.PI * 2;
          pushDetailStroke(0, 0, detailZ, Math.cos(a) * hw * 0.95, Math.sin(a) * hh * 0.95, detailZ, 0.78);
        }
      }
      if (hasClock) {
        const handCol = oOpts.handColor ?? rgbCss(dialGlow ? mixRgb(dialGlow, [18, 22, 32], 0.68) : mixRgb(wallRgb, [215, 224, 238], 0.42));
        const ringPts = [];
        let bSum = 0;
        for (let k = 0; k <= 16; k++) {
          const a = (k / 16) * Math.PI * 2;
          const lx = Math.cos(a) * hw * 0.78, ly = Math.sin(a) * hh * 0.78;
          ringPts.push(wp(lx, ly, detailZ));
          bSum += wallBiasAt(lx, ly, detailZ, 0.485);
        }
        stroke3d(ringPts, { brush: 'ink', color: handCol, width: 1.4, opacity: 0.72, depthBias: bSum / ringPts.length });
        for (let k = 0; k < 12; k++) {
          const a = (k / 12) * Math.PI * 2;
          const rIn = k % 3 === 0 ? 0.66 : 0.76;
          pushDetailStroke(Math.cos(a) * hw * rIn, Math.sin(a) * hh * rIn, detailZ, Math.cos(a) * hw * 0.90, Math.sin(a) * hh * 0.90, detailZ, k % 3 === 0 ? 1.0 : 0.65, handCol);
        }
        const [hDeg, mDeg] = Array.isArray(oOpts.hands) && oOpts.hands.length >= 2 ? oOpts.hands.map(Number) : [125, 22];
        const hRad = ((90 - hDeg) * Math.PI) / 180;
        const mRad = ((90 - mDeg) * Math.PI) / 180;
        pushDetailStroke(-Math.cos(hRad) * hw * 0.12, -Math.sin(hRad) * hh * 0.12, detailZ + 0.02, Math.cos(hRad) * hw * 0.52, Math.sin(hRad) * hh * 0.52, detailZ + 0.02, 1.45, handCol);
        pushDetailStroke(-Math.cos(mRad) * hw * 0.15, -Math.sin(mRad) * hh * 0.15, detailZ + 0.03, Math.cos(mRad) * hw * 0.76, Math.sin(mRad) * hh * 0.76, detailZ + 0.03, 1.05, handCol);
      }

      // 3D recessed stone/timber jamb & soffit reveal strips — smooth curved reveals suppress radial facet seams
      const segCount = closed ? loop.length : loop.length - 1;
      const smoothJamb = shape !== 'rect';
      for (let i = 0; i < segCount; i++) {
        const [ax, ay] = loop[i], [bx, by] = loop[(i + 1) % loop.length];
        const mx = (ax + bx) * 0.5, my = (ay + by) * 0.5;
        let inX = -(by - ay), inY = bx - ax;
        if (inX * (-mx) + inY * (-my) < 0) { inX = -inX; inY = -inY; }
        const inWorld = vNorm([
          uRight[0] * inX + uUp[0] * inY,
          uRight[1] * inX + uUp[1] * inY,
          uRight[2] * inX + uUp[2] * inY,
        ]);
        const segMid = wp(mx, my, -depth * 0.5);
        if (vDot(inWorld, vSub(eye, segMid)) <= -0.05) continue;
        const rawL = [[ax, ay, 0], [bx, by, 0], [bx, by, -depth], [ax, ay, -depth]];
        const qPts = rawL.map(([lx, ly, lz]) => wp(lx, ly, lz));
        const e1 = vSub(qPts[1], qPts[0]), e2 = vSub(qPts[3], qPts[0]);
        const flip = vDot(vCross(e1, e2), inWorld) < 0;
        const ordL = flip ? [rawL[1], rawL[0], rawL[3], rawL[2]] : rawL;
        poly3d(ordL.map(([lx, ly, lz]) => wp(lx, ly, lz)), {
          ...mat,
          _objId: openObjId,
          smooth: smoothJamb,
          bevel: true,
          cullBack: false,
          vertexBias: ordL.map(([lx, ly, lz]) => wallBiasAt(lx, ly, lz, 0.55)),
        });
      }

      // Raised outer stone/wood surround molding (`+0.04` proud of wall)
      if (frame > 0.01) {
        const expandPt = (lx, ly) => {
          const l = Math.max(0.08, Math.hypot(lx, ly));
          const sy = !closed && ly <= -hh + 0.01 ? -hh : ly + (ly / l) * frame;
          return [lx + (lx / l) * frame, sy];
        };
        for (let i = 0; i < segCount; i++) {
          const [ax, ay] = loop[i], [bx, by] = loop[(i + 1) % loop.length];
          const [oax, oay] = expandPt(ax, ay), [obx, oby] = expandPt(bx, by);
          const rawF = [[ax, ay, 0.04], [bx, by, 0.04], [obx, oby, 0.04], [oax, oay, 0.04]];
          const fPts = rawF.map(([lx, ly, lz]) => wp(lx, ly, lz));
          const flip = vDot(vCross(vSub(fPts[1], fPts[0]), vSub(fPts[3], fPts[0])), uOut) < 0;
          const ordF = flip ? [rawF[1], rawF[0], rawF[3], rawF[2]] : rawF;
          poly3d(ordF.map(([lx, ly, lz]) => wp(lx, ly, lz)), {
            ...mat,
            _objId: openObjId,
            smooth: smoothJamb,
            bevel: true,
            cullBack: false,
            vertexBias: ordF.map(([lx, ly, lz]) => wallBiasAt(lx, ly, lz, 0.61)),
          });
        }
      }
    }

    /** Smooth/faceted 3D cylinder or tapered round tower/chimney/pot/pillar/lantern. */
    function cylinder(baseCenter, cOpts = {}, mat = {}, extraMat = {}) {
      if (typeof cOpts === 'number') {
        const rad = cOpts;
        const ht = typeof mat === 'number' ? mat : 6;
        const mObj = typeof mat === 'number' ? extraMat : mat;
        cOpts = { ...(mObj || {}), radius: rad, height: ht };
        mat = mObj || {};
      }
      const segs = Math.max(6, Math.round(Number(cOpts.segs ?? 24)));
      const r0 = Number(cOpts.radius ?? cOpts.r0 ?? 1.5);
      const r1 = Number(cOpts.topRadius ?? cOpts.r1 ?? r0);
      const h = Number(cOpts.height ?? cOpts.h ?? 6);
      const ring = Array.from({ length: segs }, (_, k) => {
        const a = (k / segs) * Math.PI * 2;
        return [Math.cos(a), Math.sin(a)];
      });
      prism(ring, baseCenter, [r0, r1, h], {
        ...mat,
        yaw: cOpts.yaw ?? mat.yaw ?? 0,
        pitch: cOpts.pitch ?? mat.pitch ?? 0,
        roll: cOpts.roll ?? mat.roll ?? 0,
        bevel: cOpts.bevel ?? mat.bevel ?? false,
        outline: cOpts.outline ?? mat.outline ?? false,
        capTop: cOpts.capTop ?? mat.capTop,
        capBottom: cOpts.capBottom ?? mat.capBottom,
      });
    }

    /** Smooth conical roof, spire, bell cap, or turret cone (`topRadius: 0`, `segs: 28` default). */
    function cone(baseCenter, cOpts = {}, mat = {}, extraMat = {}) {
      if (typeof cOpts === 'number') {
        const rad = cOpts;
        const ht = typeof mat === 'number' ? mat : 8;
        const mObj = typeof mat === 'number' ? extraMat : mat;
        cOpts = { ...(mObj || {}), radius: rad, height: ht };
        mat = mObj || {};
      }
      cylinder(baseCenter, { segs: 28, ...cOpts, topRadius: cOpts.topRadius ?? 0 }, mat);
    }

    /**
     * 3D surface of revolution (`profile`: `[[radius, axial], ...]`) around `axis: "y" | "x" | "z"`, rotated by
     * `yaw/pitch/roll`. Builds rigid Zeppelins, cathedral domes, bell roofs, rounded turrets, urns, and lanterns in one call.
     */
    function lathe(profile, origin = [0, 0, 0], lOpts = {}, mat = {}) {
      if (!Array.isArray(profile) || profile.length < 2) return;
      const [ox, oy, oz] = origin.map(Number);
      const segs = Math.max(6, Math.round(Number(lOpts.segs ?? 24)));
      const axis = String(lOpts.axis ?? 'y');
      const yaw = Number(lOpts.yaw ?? mat.yaw ?? 0);
      const pitch = Number(lOpts.pitch ?? mat.pitch ?? 0);
      const roll = Number(lOpts.roll ?? mat.roll ?? 0);
      const sA = Number(lOpts.scaleA ?? lOpts.scaleX ?? 1);
      const sB = Number(lOpts.scaleB ?? lOpts.scaleZ ?? 1);
      const midAx = (Number(profile[0][1]) + Number(profile[profile.length - 1][1])) * 0.5;
      const centerWorld = axis === 'x' ? [ox + midAx, oy, oz] : axis === 'z' ? [ox, oy, oz + midAx] : [ox, oy + midAx, oz];
      const ptAt = (rad, axPos, theta) => {
        const u = Math.cos(theta) * rad * sA;
        const v = Math.sin(theta) * rad * sB;
        const raw = axis === 'x'
          ? [ox + axPos, oy + u, oz + v]
          : axis === 'z'
            ? [ox + u, oy + v, oz + axPos]
            : [ox + u, oy + axPos, oz + v];
        return rotPoint(raw, [ox, oy, oz], yaw, pitch, roll);
      };
      const rotCenter = rotPoint(centerWorld, [ox, oy, oz], yaw, pitch, roll);
      const latheObjId = nextObjId++;
      const isSmooth = !lOpts.ribs && lOpts.smooth !== false && mat.smooth !== false;
      const m = {
        ...mat,
        _objId: latheObjId,
        outwardFrom: rotCenter,
        cullBack: mat.cullBack ?? true,
        bevel: lOpts.ribs ? true : (lOpts.bevel ?? mat.bevel ?? false),
      };
      const normAt = (pIdx, theta) => {
        const i0 = Math.max(0, pIdx - 1), i1 = Math.min(profile.length - 1, pIdx + 1);
        const dr = Number(profile[i1][0]) - Number(profile[i0][0]);
        const dax = Number(profile[i1][1]) - Number(profile[i0][1]);
        const signAx = dax >= 0 ? 1 : -1;
        const radW = Math.max(0.05, Math.abs(dax));
        const axW = -dr * signAx;
        const ru = (Math.cos(theta) / Math.max(0.1, sA)) * radW;
        const rv = (Math.sin(theta) / Math.max(0.1, sB)) * radW;
        const rawN = axis === 'x' ? [axW, ru, rv] : axis === 'z' ? [ru, rv, axW] : [ru, axW, rv];
        return vNorm(rotPoint(rawN, [0, 0, 0], yaw, pitch, roll));
      };
      const rings = profile.map(([r, ax], pIdx) => {
        const rr = Math.max(0, Number(r)), aa = Number(ax);
        if (rr <= 1e-4) {
          const tipSign = pIdx === 0 ? -1 : 1;
          const rawTip = axis === 'x' ? [tipSign, 0, 0] : axis === 'z' ? [0, 0, tipSign] : [0, tipSign, 0];
          return [{ p: ptAt(0, aa, 0), n: vNorm(rotPoint(rawTip, [0, 0, 0], yaw, pitch, roll)) }];
        }
        return Array.from({ length: segs }, (_, k) => {
          const th = (k / segs) * Math.PI * 2;
          return { p: ptAt(rr, aa, th), n: normAt(pIdx, th) };
        });
      });
      for (let i = 0; i < rings.length - 1; i++) {
        const A = rings[i], B = rings[i + 1];
        if (A.length === 1 && B.length === 1) continue;
        if (A.length === 1) {
          for (let k = 0; k < segs; k++) {
            const nk = (k + 1) % segs;
            poly3d([A[0].p, B[k].p, B[nk].p], isSmooth ? { ...m, normals: [A[0].n, B[k].n, B[nk].n] } : m);
          }
        } else if (B.length === 1) {
          for (let k = 0; k < segs; k++) {
            const nk = (k + 1) % segs;
            poly3d([A[k].p, A[nk].p, B[0].p], isSmooth ? { ...m, normals: [A[k].n, A[nk].n, B[0].n] } : m);
          }
        } else {
          for (let k = 0; k < segs; k++) {
            const nk = (k + 1) % segs;
            poly3d([A[k].p, A[nk].p, B[nk].p, B[k].p], isSmooth ? { ...m, normals: [A[k].n, A[nk].n, B[nk].n, B[k].n] } : m);
          }
        }
      }
    }

    /** 3D steel/timber lattice tower or truss bridge between `p0` and `p1`. */
    function truss(p0, p1, tOpts = {}, mat = {}) {
      const w0 = Number(tOpts.width0 ?? tOpts.width ?? 1.6) * 0.5;
      const w1 = Number(tOpts.width1 ?? tOpts.width ?? 0.9) * 0.5;
      const bays = Math.max(2, Math.round(Number(tOpts.bays ?? 6)));
      const thick = Number(tOpts.thickness ?? 2.2);
      const axis = vNorm(vSub(p1, p0));
      let side = vCross(axis, [0, 0, 1]);
      if (Math.hypot(side[0], side[1], side[2]) < 0.1) side = vCross(axis, [1, 0, 0]);
      side = vNorm(side);
      const perp = vNorm(vCross(axis, side));
      const cornersAt = (t) => {
        const c = [p0[0] + (p1[0] - p0[0]) * t, p0[1] + (p1[1] - p0[1]) * t, p0[2] + (p1[2] - p0[2]) * t];
        const w = w0 + (w1 - w0) * t;
        return [
          vAdd(c, vAdd(vScale(side, -w), vScale(perp, -w))),
          vAdd(c, vAdd(vScale(side, w), vScale(perp, -w))),
          vAdd(c, vAdd(vScale(side, w), vScale(perp, w))),
          vAdd(c, vAdd(vScale(side, -w), vScale(perp, w))),
        ];
      };
      const barCol = mat.color ?? '#2a3140';
      const drawBeam = (a, b, mul = 1) => stroke3d([a, b], { brush: mat.brush ?? 'ink', color: barCol, width: thick * mul, opacity: mat.opacity ?? 0.95, curve: false });
      for (let i = 0; i < bays; i++) {
        const A = cornersAt(i / bays), B = cornersAt((i + 1) / bays);
        for (let k = 0; k < 4; k++) {
          const nk = (k + 1) % 4;
          drawBeam(A[k], B[k], 1.15);
          drawBeam(B[k], B[nk], 0.85);
          drawBeam(A[k], B[nk], 0.65);
          if (tOpts.cross !== false) drawBeam(A[nk], B[k], 0.65);
        }
      }
    }

    function stroke3d(pts3d, sOpts = {}) {
      if (!Array.isArray(pts3d) || pts3d.length < 2) return;
      const camPts = pts3d.map(toCam);
      const segs = [];
      let cur = [];
      for (let i = 0; i < camPts.length - 1; i++) {
        const a = camPts[i], b = camPts[i + 1];
        const aIn = a[2] >= near, bIn = b[2] >= near;
        if (aIn && bIn) {
          if (!cur.length) cur.push(a);
          cur.push(b);
        } else if (aIn && !bIn) {
          const t = (near - a[2]) / (b[2] - a[2]);
          if (!cur.length) cur.push(a);
          cur.push([a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, near]);
          segs.push(cur); cur = [];
        } else if (!aIn && bIn) {
          const t = (near - a[2]) / (b[2] - a[2]);
          cur = [[a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, near], b];
        }
      }
      if (cur.length >= 2) segs.push(cur);
      const baseW = Number(sOpts.width ?? sOpts.size ?? 3);
      const defaultRefD = clamp(Math.hypot(at[0] - eye[0], at[1] - eye[1], at[2] - eye[2]), 4, 40);
      const refD = Number(sOpts.refDepth ?? defaultRefD);
      const sBias = Number(sOpts.depthBias ?? -0.04);
      for (const seg of segs) {
        const meanD = seg.reduce((s, c) => s + c[2], 0) / seg.length;
        const strokeScale = clamp(refD / meanD, 0.25, 1.45);
        const projPts = seg.map((c) => {
          const s = camToScreen(c);
          const pr = clamp((refD / c[2]) * 0.72, 0.14, 1.15);
          return [s[0], s[1], pr, Math.max(near * 0.25, c[2] + sBias)];
        });
        const col = fogColor(parseColor(sOpts.color ?? '#1e2536'), meanD);
        overlayQueue.push({
          depth: meanD + sBias,
          draw: () => {
            const zTest = lastZBuf;
            if (!zTest || sOpts.occlude === false) {
              studio.stroke(projPts.map((q) => [q[0], q[1], q[2]]), {
                brush: sOpts.brush ?? 'ink',
                color: col,
                size: Math.max(0.6, baseW * strokeScale),
                opacity: sOpts.opacity ?? 0.92,
                curve: sOpts.curve,
              });
              return;
            }
            // Subdivide against G-Buffer `zTest` so 3D trusses/mullions/wires behind solid walls are cleanly occluded
            let vis = [];
            const flushVis = () => {
              if (vis.length >= 2) {
                studio.stroke(vis, {
                  brush: sOpts.brush ?? 'ink',
                  color: col,
                  size: Math.max(0.6, baseW * strokeScale),
                  opacity: sOpts.opacity ?? 0.92,
                  curve: sOpts.curve,
                });
              }
              vis = [];
            };
            for (let i = 0; i < projPts.length - 1; i++) {
              const p0 = projPts[i], p1 = projPts[i + 1];
              const stepsN = Math.max(1, Math.min(28, Math.ceil(Math.hypot(p1[0] - p0[0], p1[1] - p0[1]) / 5)));
              for (let k = 0; k <= stepsN; k++) {
                if (i > 0 && k === 0) continue;
                const t = k / stepsN;
                const sx = p0[0] + (p1[0] - p0[0]) * t;
                const sy = p0[1] + (p1[1] - p0[1]) * t;
                const sp = p0[2] + (p1[2] - p0[2]) * t;
                const sz = p0[3] + (p1[3] - p0[3]) * t;
                const ix = Math.round(sx), iy = Math.round(sy);
                const ok = ix < 0 || ix >= W || iy < 0 || iy >= H || sz <= zTest[iy * W + ix] + 0.05;
                if (ok) vis.push([sx, sy, sp]);
                else flushVis();
              }
            }
            flushVis();
          },
        });
      }
    }

    /**
     * Paints a flat 2D `PaintStudio` canvas via `drawFn(s2, w, h, ctx2)` and perspective-warps it directly into the
     * 3D G-Buffer with exact `(u/z, v/z, 1/z)` foreshortening, alpha cutout silhouettes (`a >= 28`), Z-occlusion,
     * unified `陽/1影` lighting, `SSAO`, and aerial `fog`. Ideal for hand-painted planks, tiles, masonry, signs,
     * clock faces, wrought-iron gates, murals, or stained glass without flat 2D screen-space drift.
     */
    function plane(cornersOrSpec, optsOrFn = {}, maybeFn = null) {
      const fn = typeof optsOrFn === 'function' ? optsOrFn : maybeFn;
      const pOpts = typeof optsOrFn === 'object' && optsOrFn ? optsOrFn : {};
      let pts;
      if (Array.isArray(cornersOrSpec) && cornersOrSpec.length === 4 && Array.isArray(cornersOrSpec[0])) {
        pts = cornersOrSpec.map((p) => p.map(Number));
      } else if (cornersOrSpec && typeof cornersOrSpec === 'object' && !Array.isArray(cornersOrSpec)) {
        const [cx, cy, cz] = (cornersOrSpec.center ?? [0, 0, 0]).map(Number);
        const hw = Number(cornersOrSpec.width ?? 4) * 0.5;
        const hh = Number(cornersOrSpec.height ?? 4) * 0.5;
        const face = String(cornersOrSpec.face ?? 'front');
        const yaw = Number(cornersOrSpec.yaw ?? pOpts.yaw ?? 0);
        const pitch = Number(cornersOrSpec.pitch ?? pOpts.pitch ?? 0);
        const roll = Number(cornersOrSpec.roll ?? pOpts.roll ?? 0);
        const raw = face === 'top' || face === 'floor'
          ? [[-hw, 0, -hh], [hw, 0, -hh], [hw, 0, hh], [-hw, 0, hh]]
          : face === 'right'
            ? [[0, hh, hw], [0, hh, -hw], [0, -hh, -hw], [0, -hh, hw]]
            : face === 'left'
              ? [[0, hh, -hw], [0, hh, hw], [0, -hh, hw], [0, -hh, -hw]]
              : [[-hw, hh, 0], [hw, hh, 0], [hw, -hh, 0], [-hw, -hh, 0]];
        pts = raw.map(([dx, dy, dz]) => rotPoint([cx + dx, cy + dy, cz + dz], [cx, cy, cz], yaw, pitch, roll));
      } else {
        return;
      }

      const wWorld = (Math.hypot(...vSub(pts[1], pts[0])) + Math.hypot(...vSub(pts[2], pts[3]))) * 0.5;
      const hWorld = (Math.hypot(...vSub(pts[3], pts[0])) + Math.hypot(...vSub(pts[2], pts[1]))) * 0.5;
      let tw, th;
      if (Array.isArray(pOpts.size) && pOpts.size.length >= 2) {
        tw = clamp(Math.round(Number(pOpts.size[0])), 16, 1536);
        th = clamp(Math.round(Number(pOpts.size[1])), 16, 1536);
      } else {
        const pxScale = Number(pOpts.density ?? 84);
        tw = clamp(Math.round(wWorld * pxScale), 64, 1024);
        th = clamp(Math.round(hWorld * pxScale), 64, 1024);
      }
      const texC = canvas(tw, th);
      const tctx = texC.getContext('2d');
      if (pOpts.background || pOpts.fill || pOpts.color) {
        tctx.fillStyle = rgbCss(parseColor(pOpts.background ?? pOpts.fill ?? pOpts.color));
        tctx.fillRect(0, 0, tw, th);
      }
      if (typeof fn === 'function') {
        const subS = window.PaintStudio(texC, { seed: (studio.seed ?? 1) + nextObjId * 19 });
        fn(subS, tw, th, subS.ctx);
        subS.flush();
      }
      const texData = tctx.getImageData(0, 0, tw, th).data;
      poly3d(pts, {
        ...pOpts,
        color: pOpts.color ?? '#d8dfe8',
        cullBack: pOpts.cullBack ?? false,
        grain: pOpts.grain === true ? 'ashlar' : 'none',
        unlit: pOpts.unlit ?? pOpts.emissive ?? (pOpts.lit === false),
        ink: pOpts.ink ?? false,
        bevel: pOpts.bevel ?? false,
        uvs: [[0, 0], [1, 0], [1, 1], [0, 1]],
        _texData: texData,
        _texW: tw,
        _texH: th,
      });
    }

    /** Casts a 3D world-space contact shadow onto G-Buffer floor/beam/shelf surfaces (plus Z-tested 2D ground fallback). */
    function shadow(worldPt, radius = 0.65, sOpts = {}) {
      if (!Array.isArray(worldPt) || worldPt.length < 3) return;
      const [wx, wy, wz] = worldPt.map(Number);
      const rx = Array.isArray(radius) ? Math.max(0.05, Number(radius[0])) : Math.max(0.05, Number(radius));
      const rz = Array.isArray(radius) ? Math.max(0.05, Number(radius[1] ?? radius[0])) : Math.max(0.05, Number(sOpts.rz ?? radius));
      const strength = clamp(Number(typeof sOpts === 'number' ? sOpts : sOpts.strength ?? sOpts.opacity ?? 0.44), 0, 0.9);
      if (strength <= 0.01) return;
      contactShadows.push({ wx, wy, wz, rx, rz, strength });
      // Fallback subtle contact shadow when resting on a 2D-painted ground (`zTest === Infinity`)
      const c0 = toCam([wx, wy, wz]);
      if (c0[2] >= near) {
        const ring3d = Array.from({ length: 16 }, (_, k) => {
          const a = (k / 16) * Math.PI * 2;
          return [wx + Math.cos(a) * rx, wy + 0.005, wz + Math.sin(a) * rz];
        });
        const clipped = clipNear(ring3d.map(toCam));
        if (clipped.length >= 3) {
          const poly2 = clipped.map((c) => { const s = camToScreen(c); return [s[0], s[1]]; });
          const shCol = fogColor(mixRgb(ambRgb, [14, 18, 30], 0.62), c0[2]);
          overlayQueue.push({
            depth: c0[2] + 0.02,
            draw: () => {
              const zTest = lastZBuf;
              const s0 = camToScreen(c0);
              const ix = Math.round(s0[0]), iy = Math.round(s0[1]);
              if (zTest && ix >= 0 && ix < W && iy >= 0 && iy < H && zTest[iy * W + ix] < Infinity) return;
              const ctx = studio._rawCtx ?? studio.ctx;
              ctx.save();
              ctx.globalAlpha = strength * 0.65;
              ctx.globalCompositeOperation = 'multiply';
              ctx.beginPath();
              ctx.moveTo(poly2[0][0], poly2[0][1]);
              for (let i = 1; i < poly2.length; i++) ctx.lineTo(poly2[i][0], poly2[i][1]);
              ctx.closePath();
              ctx.fillStyle = rgbCss(shCol);
              ctx.fill();
              ctx.restore();
            },
          });
        }
      }
    }

    /**
     * Exact perspective grounding & scale lock for 2D characters, lanterns, foliage, or props at `[x, y, z]`.
     * Returns `{ x, y, topX, topY, heightPx, pxPerUnit, tilt, depth, visible }` and optionally casts a grounded contact shadow.
     */
    function anchor(worldPt, aOpts = {}) {
      const [wx, wy, wz] = worldPt.map(Number);
      const hWorld = Number(typeof aOpts === 'number' ? aOpts : aOpts.height ?? 1.7);
      const c0 = toCam([wx, wy, wz]);
      const c1 = toCam([wx, wy + hWorld, wz]);
      const safeZ0 = Math.max(near, c0[2]);
      const safeZ1 = Math.max(near, c1[2]);
      const s0 = [px0 + (c0[0] / safeZ0) * focal, py0 - (c0[1] / safeZ0) * focal];
      const s1 = [px0 + (c1[0] / safeZ1) * focal, py0 - (c1[1] / safeZ1) * focal];
      const heightPx = Math.hypot(s1[0] - s0[0], s1[1] - s0[1]);
      const pxPerUnit = Math.abs(hWorld) > 1e-4 ? heightPx / Math.abs(hWorld) : focal / safeZ0;
      const tilt = Math.atan2(s1[0] - s0[0], s0[1] - s1[1]);
      if (aOpts && typeof aOpts === 'object' && aOpts.shadow) {
        const shOpt = aOpts.shadow;
        if (typeof shOpt === 'number') shadow([wx, wy, wz], Math.max(0.22, Math.abs(hWorld) * 0.28), { strength: shOpt });
        else if (shOpt === true) shadow([wx, wy, wz], Math.max(0.22, Math.abs(hWorld) * 0.28), { strength: 0.44 });
        else if (typeof shOpt === 'object') shadow([wx, wy, wz], shOpt.radius ?? [shOpt.rx ?? 0.5, shOpt.rz ?? 0.5], shOpt);
      }
      return { x: s0[0], y: s0[1], topX: s1[0], topY: s1[1], heightPx, pxPerUnit, scale: pxPerUnit, tilt, depth: c0[2], visible: c0[2] >= near };
    }

    function flush() {
      if (!gTris.length && !overlayQueue.length && !contactShadows.length) return;
      const tris = gTris.splice(0, gTris.length);
      const curMats = mats.splice(0, mats.length);
      const overlays = overlayQueue.splice(0, overlayQueue.length);
      const shadows = contactShadows.splice(0, contactShadows.length);

      if (tris.length) {
        const N = W * H;
        const zBuf = new Float32Array(N);
        zBuf.fill(Infinity);
        const trueZBuf = new Float32Array(N);
        const nBuf = new Float32Array(N * 3);
        const mBuf = new Int32Array(N);
        mBuf.fill(-1);
        const objBuf = new Int32Array(N);
        const hasAnyTex = curMats.some((m) => !!m.texData);
        const rgbBuf = hasAnyTex ? new Uint8ClampedArray(N * 3) : null;

        let gx0 = W, gy0 = H, gx1 = -1, gy1 = -1;
        for (let ti = 0; ti < tris.length; ti++) {
          const { a, b, c, matIdx, objId } = tris[ti];
          const x0 = a[0], y0 = a[1], x1 = b[0], y1 = b[1], x2 = c[0], y2 = c[1];
          const denom = (x1 - x0) * (y2 - y0) - (y1 - y0) * (x2 - x0);
          if (Math.abs(denom) < 0.04) continue;
          const invDen = 1 / denom;
          const bx0 = Math.max(0, Math.floor(Math.min(x0, x1, x2)));
          const by0 = Math.max(0, Math.floor(Math.min(y0, y1, y2)));
          const bx1 = Math.min(W - 1, Math.ceil(Math.max(x0, x1, x2)));
          const by1 = Math.min(H - 1, Math.ceil(Math.max(y0, y1, y2)));
          if (bx0 > bx1 || by0 > by1) continue;
          if (bx0 < gx0) gx0 = bx0;
          if (by0 < gy0) gy0 = by0;
          if (bx1 > gx1) gx1 = bx1;
          if (by1 > gy1) gy1 = by1;

          const iz0 = a[3], iz1 = b[3], iz2 = c[3];
          const ez0 = a[7] * iz0, ez1 = b[7] * iz1, ez2 = c[7] * iz2;
          const nx0 = a[4] * iz0, ny0 = a[5] * iz0, nz0 = a[6] * iz0;
          const nx1 = b[4] * iz1, ny1 = b[5] * iz1, nz1 = b[6] * iz1;
          const nx2 = c[4] * iz2, ny2 = c[5] * iz2, nz2 = c[6] * iz2;
          const tMat = curMats[matIdx];
          const tData = tMat.texData;
          const tW = tMat.texW, tH = tMat.texH;
          const u0z = (a[8] ?? 0) * iz0, u1z = (b[8] ?? 0) * iz1, u2z = (c[8] ?? 0) * iz2;
          const v0z = (a[9] ?? 0) * iz0, v1z = (b[9] ?? 0) * iz1, v2z = (c[9] ?? 0) * iz2;

          const dw1dx = (y2 - y0) * invDen, dw1dy = -(x2 - x0) * invDen;
          const dw2dx = -(y1 - y0) * invDen, dw2dy = (x1 - x0) * invDen;

          for (let py = by0; py <= by1; py++) {
            const fy = py + 0.5 - y0;
            const fxStart = bx0 + 0.5 - x0;
            let w1 = fxStart * dw1dx + fy * dw1dy;
            let w2 = fxStart * dw2dx + fy * dw2dy;
            let rowIdx = py * W + bx0;
            for (let px = bx0; px <= bx1; px++, rowIdx++, w1 += dw1dx, w2 += dw2dx) {
              const w0 = 1 - w1 - w2;
              if (w0 < -1e-4 || w1 < -1e-4 || w2 < -1e-4) continue;
              const invZ = w0 * iz0 + w1 * iz1 + w2 * iz2;
              if (invZ <= 1e-6) continue;
              const trueZ = 1 / invZ;
              const effZ = (w0 * ez0 + w1 * ez1 + w2 * ez2) * trueZ;
              if (effZ < zBuf[rowIdx]) {
                let tr = 0, tg = 0, tb = 0;
                if (tData) {
                  const u = clamp((w0 * u0z + w1 * u1z + w2 * u2z) * trueZ, 0, 1) * (tW - 1);
                  const v = clamp((w0 * v0z + w1 * v1z + w2 * v2z) * trueZ, 0, 1) * (tH - 1);
                  const iu = Math.min(tW - 2, Math.max(0, Math.floor(u)));
                  const iv = Math.min(tH - 2, Math.max(0, Math.floor(v)));
                  const fu = u - iu, fv = v - iv;
                  const i00 = (iv * tW + iu) * 4, i10 = i00 + 4;
                  const i01 = i00 + tW * 4, i11 = i01 + 4;
                  const ta = (tData[i00 + 3] * (1 - fu) + tData[i10 + 3] * fu) * (1 - fv) + (tData[i01 + 3] * (1 - fu) + tData[i11 + 3] * fu) * fv;
                  if (ta < 28) continue;
                  tr = Math.round((tData[i00] * (1 - fu) + tData[i10] * fu) * (1 - fv) + (tData[i01] * (1 - fu) + tData[i11] * fu) * fv);
                  tg = Math.round((tData[i00 + 1] * (1 - fu) + tData[i10 + 1] * fu) * (1 - fv) + (tData[i01 + 1] * (1 - fu) + tData[i11 + 1] * fu) * fv);
                  tb = Math.round((tData[i00 + 2] * (1 - fu) + tData[i10 + 2] * fu) * (1 - fv) + (tData[i01 + 2] * (1 - fu) + tData[i11 + 2] * fu) * fv);
                }
                zBuf[rowIdx] = effZ;
                trueZBuf[rowIdx] = trueZ;
                mBuf[rowIdx] = matIdx;
                objBuf[rowIdx] = objId;
                const ni = rowIdx * 3;
                nBuf[ni] = (w0 * nx0 + w1 * nx1 + w2 * nx2) * trueZ;
                nBuf[ni + 1] = (w0 * ny0 + w1 * ny1 + w2 * ny2) * trueZ;
                nBuf[ni + 2] = (w0 * nz0 + w1 * nz1 + w2 * nz2) * trueZ;
                if (tData && rgbBuf) {
                  rgbBuf[ni] = tr;
                  rgbBuf[ni + 1] = tg;
                  rgbBuf[ni + 2] = tb;
                }
              }
            }
          }
        }
        lastZBuf = zBuf;

        if (gx0 <= gx1 && gy0 <= gy1) {
          const pad = 2;
          const sx0 = Math.max(0, gx0 - pad), sy0 = Math.max(0, gy0 - pad);
          const sx1 = Math.min(W - 1, gx1 + pad), sy1 = Math.min(H - 1, gy1 + pad);
          const sw = sx1 - sx0 + 1, sh = sy1 - sy0 + 1;
          const rawTargetCtx = studio._rawCtx ?? studio.canvas.getContext('2d');
          const tdSnap = rawTargetCtx.getImageData(sx0, sy0, sw, sh).data;
          const bdSnap = bgSource && bgSource !== studio.canvas ? bgSource.getContext('2d').getImageData(sx0, sy0, sw, sh).data : null;
          const bgAt = (lx, ly) => {
            const bi = (clamp(ly, 0, sh - 1) * sw + clamp(lx, 0, sw - 1)) * 4;
            const ta = tdSnap[bi + 3] / 255;
            if (bdSnap) {
              const ba = bdSnap[bi + 3] / 255;
              const r = tdSnap[bi] * ta + bdSnap[bi] * ba * (1 - ta);
              const g = tdSnap[bi + 1] * ta + bdSnap[bi + 1] * ba * (1 - ta);
              const b = tdSnap[bi + 2] * ta + bdSnap[bi + 2] * ba * (1 - ta);
              return [r, g, b, (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255];
            }
            const r = tdSnap[bi] * ta, g = tdSnap[bi + 1] * ta, b = tdSnap[bi + 2] * ta;
            return [r, g, b, (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255];
          };
          const sub = canvas(sw, sh);
          const sctx = sub.getContext('2d');
          const img = sctx.createImageData(sw, sh);
          const od = img.data;
          const ndotlBuf = new Float32Array(sw * sh);
          const nBrush = noise2(9187);
          const nWash = noise2(4421);
          const aoDirs = [[4, 0], [-4, 0], [0, 4], [0, -4], [8, 7], [-8, 7], [8, -7], [-8, -7]];

          // Pass 1: 2D Anime `美術ボード` quantized brush-stepped gouache lighting + SSAO (`隅の溜まり`) + Contact Shadows
          for (let py = sy0; py <= sy1; py++) {
            const ly = py - sy0;
            for (let px = sx0; px <= sx1; px++) {
              const lx = px - sx0;
              const idx = py * W + px;
              const mi = mBuf[idx];
              if (mi < 0) continue;
              const mat = curMats[mi];
              const flags = mat.flags;
              const trueZ = trueZBuf[idx];
              const ni = idx * 3;
              let nx = nBuf[ni], ny = nBuf[ni + 1], nz = nBuf[ni + 2];
              const nl = Math.hypot(nx, ny, nz) || 1;
              nx /= nl; ny /= nl; nz /= nl;

              const cxCam = ((px - px0) * trueZ) / focal;
              const cyCam = -((py - py0) * trueZ) / focal;
              const wx = eye[0] + R[0] * cxCam + U[0] * cyCam + F[0] * trueZ;
              const wy = eye[1] + R[1] * cxCam + U[1] * cyCam + F[1] * trueZ;
              const wz = eye[2] + R[2] * cxCam + U[2] * cyCam + F[2] * trueZ;

              let Lx = lightDir[0], Ly = lightDir[1], Lz = lightDir[2];
              if (lightPt) {
                const dx = lightPt[0] - wx, dy = lightPt[1] - wy, dz = lightPt[2] - wz;
                const dl = Math.hypot(dx, dy, dz) || 1;
                Lx = dx / dl; Ly = dy / dl; Lz = dz / dl;
              }
              const ndotl = nx * Lx + ny * Ly + nz * Lz;
              ndotlBuf[ly * sw + lx] = ndotl;

              const fogFade = fog ? 1 - smooth(fog.near, fog.far, trueZ) * 0.85 : 1;
              // 3D world-space wall/floor tangent coords (`wh`, `wv`) so gouache brush strokes & stone courses foreshorten in true perspective
              const horizLen = Math.hypot(nx, nz);
              const wh = horizLen > 0.25 ? (wx * nz - wz * nx) / horizLen : wx;
              const wv = horizLen > 0.25 ? wy : wz;
              const brStroke = fbm(nBrush, wh * 0.34, wv * 0.92, 1, 2) - 0.5;
              const washCloud = fbm(nWash, wh * 0.12 + px * 0.005, wv * 0.14 + py * 0.005, 1, 2) - 0.5;
              const tooth = (nBrush(px * 0.18, py * 0.18) - 0.5) * 0.5;

              const base = mat.texData && rgbBuf ? [rgbBuf[ni], rgbBuf[ni + 1], rgbBuf[ni + 2]] : mat.baseRgb;
              let r, g, b;
              if (flags & 16 && mat.glowRgb) {
                // Warm interior room/lantern depth inside window opening
                const ux = (px - (mat.bx0 + mat.bw * 0.5)) / (mat.bw * 0.55);
                const uy = (py - (mat.by0 + mat.bh * 0.42)) / (mat.bh * 0.58);
                const fall = clamp(Math.hypot(ux, uy));
                const core = mixRgb(mat.glowRgb, base, smooth(0.0, 0.68, fall));
                const edge = mixRgb(base, [28, 18, 14], 0.34 * smooth(0.55, 1.05, fall));
                const gCol = fall < 0.62 ? core : edge;
                r = gCol[0]; g = gCol[1]; b = gCol[2];
              } else if (flags & 1) {
                r = base[0]; g = base[1]; b = base[2];
              } else {
                const isCel = (flags & 2) !== 0;
                const termWarp = isCel ? 0 : brStroke * 0.18 + washCloud * 0.09;
                const sN = ndotl + termWarp;
                // Quantized 2D anime `陽 / 1影` ramp — eliminates 3D Gouraud facet banding on cones, pots, and Zeppelins
                const litK = isCel
                  ? (sN > 0.48 ? 1.0 : sN > 0.02 ? 0.80 : 0.08)
                  : (0.08 + 0.72 * smooth(-0.05, 0.11, sN) + 0.20 * smooth(0.45, 0.82, sN));
                const skyUp = clamp(ny * 0.5 + 0.5);
                const bounce = clamp(-ny - 0.18, 0, 0.75);
                const shScale = mat.shade;
                let shadowCol = mixRgb(
                  [base[0] * 0.56 * shScale, base[1] * 0.59 * shScale, base[2] * 0.66 * shScale],
                  ambRgb,
                  0.38 - skyUp * 0.08,
                );
                if (bounce > 0.02) {
                  shadowCol = mixRgb(shadowCol, mixRgb(sunRgb, base, 0.62), bounce * 0.18);
                }
                const litCol = mixRgb(
                  [Math.min(255, base[0] * 1.15 * shScale), Math.min(255, base[1] * 1.15 * shScale), Math.min(255, base[2] * 1.15 * shScale)],
                  sunRgb,
                  0.42,
                );
                const mixed = mixRgb(shadowCol, litCol, litK);
                r = mixed[0]; g = mixed[1]; b = mixed[2];

                // Chromatic subsurface terminator (`明暗境界の彩度帯`) right along the light-shadow transition
                const termBell = Math.exp(-Math.pow((sN - 0.03) / 0.11, 2));
                if (termBell > 0.06 && fogFade > 0.12) {
                  const [mh, ms, ml] = rgbToHsl(clamp(r, 0, 255), clamp(g, 0, 255), clamp(b, 0, 255));
                  const [shHue] = rgbToHsl(sunRgb[0], sunRgb[1], sunRgb[2]);
                  const warmH = ((mh * 0.78 + shHue * 0.22) + 1) % 1;
                  const chromaCol = hslToRgb(warmH, clamp(ms * 1.36 + 0.12), clamp(ml * 1.02));
                  const tk = termBell * 0.24 * fogFade;
                  r += (chromaCol[0] - r) * tk;
                  g += (chromaCol[1] - g) * tk;
                  b += (chromaCol[2] - b) * tk;
                }

                if (!isCel) {
                  // Painterly gouache `色ムラ` + subtle vertical sky-to-ground wash
                  const muraScale = mat.texData ? 0.42 : 1.0;
                  const mura = (brStroke * 0.78 + washCloud * 0.65) * fogFade * muraScale;
                  r += mura * 22 + tooth * 4;
                  g += mura * 16 + tooth * 4;
                  b -= mura * 9 - tooth * 4;
                  const vAtm = clamp((py - mat.by0) / Math.max(24, mat.bh)) * 0.16 * fogFade;
                  const atmCol = fog ? fog.rgb : ambRgb;
                  r += (atmCol[0] - r) * vAtm;
                  g += (atmCol[1] - g) * vAtm;
                  b += (atmCol[2] - b) * vAtm;

                  // Perspective-foreshortened ashlar block `色ムラ`, weathered courses & roof slate hints on 3D architecture
                  const pxPerWorld = focal / Math.max(1, trueZ);
                  const cFreq = mat.courses > 0 ? clamp(mat.courses / mat.worldH, 0.25, 2.2) : 0.68;
                  const coursePx = pxPerWorld / cFreq;
                  const detailFade = smooth(6.5, 19.0, coursePx) * fogFade;
                  if (!(flags & 8) && !(flags & 32) && mat.bh > 28 && detailFade > 0.08) {
                    if (Math.abs(ny) < 0.35) {
                      // Non-uniform course heights & irregular stone widths (`画三省七`: broken weathered joints, fade with distance)
                      const cyBase = wv * cFreq;
                      const cyF = cyBase + 0.24 * Math.sin(cyBase * 1.55 + 0.7) + 0.14 * Math.cos(cyBase * 0.73 - 1.2);
                      const cyIdx = Math.floor(cyF);
                      const rowSeed = Math.sin(cyIdx * 127.1 + 19.7) * 43758.5453;
                      const stagger = (rowSeed - Math.floor(rowSeed)) * 0.85;
                      const cxBase = wh * cFreq * 0.48;
                      const cxF = cxBase + stagger + 0.26 * Math.sin(cxBase * 1.65 + cyIdx * 2.1);
                      const cxIdx = Math.floor(cxF);
                      const blockTint = (nWash(cxIdx * 3.17 + 0.37, cyIdx * 5.71 + 0.61) - 0.5) * detailFade;
                      const clusterGate = smooth(-0.08, 0.36, brStroke + washCloud * 0.6);
                      r += blockTint * 24;
                      g += blockTint * 20;
                      b -= blockTint * 10;
                      const fy = cyF - cyIdx;
                      const fx = cxF - cxIdx;
                      const seamY = Math.min(fy, 1 - fy);
                      const seamX = Math.min(fx, 1 - fx);
                      if (seamY < 0.052 && clusterGate > 0.28) {
                        const kSeam = 1 - 0.18 * detailFade * clusterGate;
                        r *= kSeam; g *= kSeam; b *= kSeam;
                      } else if (seamX < 0.042 && clusterGate > 0.44) {
                        const kSeam = 1 - 0.13 * detailFade * clusterGate;
                        r *= kSeam; g *= kSeam; b *= kSeam;
                      } else if (fy < 0.14 && ndotl > 0.14 && clusterGate > 0.24) {
                        const lip = 14 * ndotl * detailFade * clusterGate;
                        r += lip; g += lip * 0.95; b += lip * 0.85;
                      }
                    } else if (ny >= 0.25 && ny <= 0.94) {
                      // Sloping spire / pitched roof slate courses (faded cleanly at small pixel scales so spires never look wireframed)
                      const ryF = wv * 0.95 + 0.16 * Math.sin(wv * 1.4);
                      const ryIdx = Math.floor(ryF);
                      const rxF = wh * 0.58 + (ryIdx & 1) * 0.48;
                      const rxIdx = Math.floor(rxF);
                      const tileTint = (nWash(rxIdx * 4.13 + 1.1, ryIdx * 6.31 + 0.7) - 0.5) * detailFade;
                      const fy = ryF - ryIdx;
                      const slateGate = smooth(-0.02, 0.38, brStroke);
                      r += tileTint * 16;
                      g += tileTint * 14;
                      b += tileTint * 12;
                      if (fy > 0.87 && slateGate > 0.32) {
                        const kOverlap = 1 - 0.15 * detailFade * slateGate;
                        r *= kOverlap; g *= kOverlap; b *= kOverlap;
                      } else if (fy < 0.15 && ndotl > 0.12 && slateGate > 0.35) {
                        const crest = 10 * detailFade * slateGate;
                        r += crest; g += crest; b += crest * 1.08;
                      }
                    }
                  }
                }
              }

              // 3D world-space contact shadows (`cam.anchor` / `cam.shadow`): clips naturally to narrow beams, ledges, and shelves
              if (shadows.length && ny > 0.32 && !(flags & 16)) {
                let cOcc = 0;
                for (let si = 0; si < shadows.length; si++) {
                  const cs = shadows[si];
                  if (Math.abs(wy - cs.wy) > 0.26) continue;
                  const du = (wx - cs.wx) / cs.rx;
                  const dv = (wz - cs.wz) / cs.rz;
                  const d2 = du * du + dv * dv;
                  if (d2 < 1) cOcc = Math.max(cOcc, Math.pow(1 - d2, 1.55) * cs.strength);
                }
                if (cOcc > 0.01) {
                  const poolCol = mixRgb(ambRgb, [12, 15, 26], 0.62);
                  const ck = cOcc * fogFade;
                  r += (poolCol[0] - r) * ck;
                  g += (poolCol[1] - g) * ck;
                  b += (poolCol[2] - b) * ck;
                }
              }

              // Screen-space Ambient Occlusion (`SSAO / 隅の溜まり`) under eaves, inside openings, and at ground contacts
              if (!(flags & 1) && !(flags & 16) && fogFade > 0.1) {
                const zc = zBuf[idx];
                const range = Math.max(1.6, zc * 0.13);
                let occ = 0;
                for (let k = 0; k < 8; k++) {
                  const txp = px + aoDirs[k][0], typ = py + aoDirs[k][1];
                  if (txp < 0 || txp >= W || typ < 0 || typ >= H) continue;
                  const zn = zBuf[typ * W + txp];
                  if (zn === Infinity) continue;
                  const dz = zc - zn;
                  if (dz > 0.05 && dz < range) {
                    const nni = (typ * W + txp) * 3;
                    const ndot = nx * nBuf[nni] + ny * nBuf[nni + 1] + nz * nBuf[nni + 2];
                    occ += (1 - dz / range) * (ndot < 0.85 ? 1.0 : 0.35);
                  }
                }
                if (occ > 0.05) {
                  const ao = clamp(occ * 0.14, 0, 0.52) * fogFade;
                  const poolCol = mixRgb(ambRgb, [14, 18, 30], 0.56);
                  r += (poolCol[0] - r) * ao;
                  g += (poolCol[1] - g) * ao;
                  b += (poolCol[2] - b) * ao;
                }
              }

              // Optical Backlight Rim Wrap (`逆光ハレーション`): bright sky/glow behind dark 3D forms bleeds 1–5px across silhouette edges
              if (!(flags & 16) && fogFade > 0.08) {
                const fgLum = (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
                if (fgLum < 0.48) {
                  let bestBg = null, bestW = 0;
                  for (const [dx, dy, wDist] of [[-2, 0, 1.0], [2, 0, 1.0], [0, -2, 1.0], [0, 2, 1.0], [-5, 0, 0.52], [5, 0, 0.52], [0, -5, 0.52], [0, 5, 0.52]]) {
                    const txp = px + dx, typ = py + dy;
                    if (txp < sx0 || txp > sx1 || typ < sy0 || typ > sy1) continue;
                    if (mBuf[typ * W + txp] < 0) {
                      const bg = bgAt(txp - sx0, typ - sy0);
                      const score = bg[3] * wDist;
                      if (bg[3] > 0.56 && score > bestW) { bestW = score; bestBg = bg; }
                    }
                  }
                  if (bestBg) {
                    const wrap = smooth(0.56, 0.94, bestBg[3]) * (1 - smooth(0.10, 0.48, fgLum)) * bestW * 0.34;
                    r += (bestBg[0] - r) * wrap;
                    g += (bestBg[1] - g) * wrap;
                    b += (bestBg[2] - b) * wrap;
                  }
                }
              }

              const fg = fogColor([r, g, b], trueZ);
              const oi = (ly * sw + lx) * 4;
              od[oi] = clamp(Math.round(fg[0]), 0, 255);
              od[oi + 1] = clamp(Math.round(fg[1]), 0, 255);
              od[oi + 2] = clamp(Math.round(fg[2]), 0, 255);
              od[oi + 3] = 255;
            }
          }

          // Pass 2: 2D Anime `外輪郭 + 折れ線 + 色トレス` Ink, Drybrush Breakup & Sunlit Gouache Ridge Catchlight
          const inkCopy = new Uint8ClampedArray(od);
          for (let ly = 1; ly < sh - 1; ly++) {
            const py = sy0 + ly;
            for (let lx = 1; lx < sw - 1; lx++) {
              const px = sx0 + lx;
              const idx = py * W + px;
              const mi = mBuf[idx];
              const z0 = zBuf[idx];

              // Check neighborhood for foreground-only silhouette jump & single-sided forward crease (prevents ghosted 2px double-lines!)
              let isSil = false, isCrease = false, nearIdx = idx, maxLight = -1, skyBg = null;
              const n0i = idx * 3;
              const n0x = nBuf[n0i], n0y = nBuf[n0i + 1], n0z = nBuf[n0i + 2];
              for (const [dx, dy] of [[1, 0], [0, 1], [-1, 0], [0, -1]]) {
                const nIdx = (py + dy) * W + (px + dx);
                const zn = zBuf[nIdx];
                if (z0 === Infinity && zn !== Infinity) {
                  // Outer 1px anti-alias border strictly on forward neighbor so silhouette never doubles on both sides
                  if (dx === 1 || dy === 1) {
                    isSil = true;
                    nearIdx = nIdx;
                    skyBg = bgAt(lx, ly);
                  }
                  break;
                }
                if (z0 !== Infinity && zn === Infinity) {
                  isSil = true;
                  nearIdx = idx;
                  skyBg = bgAt(lx + dx, ly + dy);
                  break;
                }
                if (z0 === Infinity) continue;
                const minZ = Math.min(z0, zn);
                // Strictly foreground object (`z0 < zn`) owns the occlusion silhouette — prevents double-line ghosting on occluded surfaces!
                if (z0 < zn && (zn - z0 > Math.max(0.28, minZ * 0.055) || (objBuf[idx] !== objBuf[nIdx] && zn - z0 > 0.08))) {
                  isSil = true;
                  nearIdx = idx;
                  break;
                }
                // Forward-only (`dx === 1 || dy === 1`) normal crease so ridge never paints parallel bright+dark double lines!
                if ((dx === 1 || dy === 1) && mi >= 0 && mBuf[nIdx] >= 0 && objBuf[idx] === objBuf[nIdx] && !(curMats[mi].flags & 8) && !(curMats[mBuf[nIdx]].flags & 8)) {
                  const n1i = nIdx * 3;
                  const dot = n0x * nBuf[n1i] + n0y * nBuf[n1i + 1] + n0z * nBuf[n1i + 2];
                  if (dot < 0.52) {
                    isCrease = true;
                    maxLight = Math.max(maxLight, ndotlBuf[ly * sw + lx], ndotlBuf[(ly + dy) * sw + (lx + dx)]);
                  }
                }
              }

              if (!isSil && !isCrease) continue;
              const useMi = mBuf[nearIdx];
              if (useMi < 0) continue;
              const mat = curMats[useMi];
              if (mat.flags & 4) continue;
              const nearZ = trueZBuf[nearIdx];
              const fogFade = fog ? 1 - smooth(fog.near, fog.far, nearZ) * 0.88 : 1;
              if (fogFade <= 0.08) continue;

              const oi = (ly * sw + lx) * 4;
              const brkFine = nBrush(px * 0.09, py * 0.09);
              // Base pixel if current pixel was empty sky border next to silhouette
              if (mi < 0) {
                if (skyBg && skyBg[3] > 0.60) continue; // Backlit sky dissolves dark outer ink (`逆光抜け`)
                const nLy = clamp(Math.floor((nearIdx / W) | 0) - sy0, 0, sh - 1);
                const nLx = clamp((nearIdx % W) - sx0, 0, sw - 1);
                const noi = (nLy * sw + nLx) * 4;
                const dryMod = clamp(0.45 + brkFine * 0.75, 0.25, 1.0);
                const pr = 0.52 * fogFade * mat.inkOpacity * dryMod;
                const inkBase = mat.inkCustom
                  ? mixRgb([inkCopy[noi], inkCopy[noi + 1], inkCopy[noi + 2]], mat.inkCustom, 0.55)
                  : mixRgb([inkCopy[noi], inkCopy[noi + 1], inkCopy[noi + 2]], mixRgb(ambRgb, [16, 15, 26], 0.65), 0.56);
                const fc = fogColor(inkBase, nearZ);
                od[oi] = clamp(Math.round(fc[0]), 0, 255);
                od[oi + 1] = clamp(Math.round(fc[1]), 0, 255);
                od[oi + 2] = clamp(Math.round(fc[2]), 0, 255);
                od[oi + 3] = Math.round(clamp(pr * 0.62) * 255);
                continue;
              }

              const handMod = clamp(0.56 + 0.68 * nBrush(px * 0.045, py * 0.045) * (0.65 + 0.55 * brkFine), 0.30, 1.12);
              if (isSil) {
                const surf = [inkCopy[oi], inkCopy[oi + 1], inkCopy[oi + 2]];
                if (skyBg && skyBg[3] > 0.58 && !mat.inkCustom) {
                  // Backlit `色トレス`: tint silhouette line toward glowing sky instead of heavy black ink
                  const rimK = smooth(0.58, 0.94, skyBg[3]) * 0.44 * handMod * fogFade;
                  od[oi] = clamp(Math.round(surf[0] + (skyBg[0] - surf[0]) * rimK), 0, 255);
                  od[oi + 1] = clamp(Math.round(surf[1] + (skyBg[1] - surf[1]) * rimK), 0, 255);
                  od[oi + 2] = clamp(Math.round(surf[2] + (skyBg[2] - surf[2]) * rimK), 0, 255);
                } else {
                  const inkAlpha = clamp(mat.inkOpacity * 0.74 * handMod * fogFade);
                  const inkTarget = mat.inkCustom
                    ? mixRgb(surf, mat.inkCustom, 0.58)
                    : mixRgb(surf, mixRgb(ambRgb, [16, 15, 26], 0.68), 0.60);
                  const inkRgb = fogColor(inkTarget, nearZ);
                  od[oi] = Math.round(surf[0] + (inkRgb[0] - surf[0]) * inkAlpha);
                  od[oi + 1] = Math.round(surf[1] + (inkRgb[1] - surf[1]) * inkAlpha);
                  od[oi + 2] = Math.round(surf[2] + (inkRgb[2] - surf[2]) * inkAlpha);
                }
              } else if (isCrease) {
                const surf = [inkCopy[oi], inkCopy[oi + 1], inkCopy[oi + 2]];
                const brk = nBrush(px * 0.06, py * 0.06);
                if (!(mat.flags & 64) && maxLight > 0.24 && brk > 0.34) {
                  // Broken warm gouache sunlit ridge catchlight (`ハイライト線`)
                  const hiRgb = fogColor(mixRgb(surf, sunRgb, 0.45), nearZ);
                  const ha = clamp(0.42 * fogFade * (brk - 0.34) * 2.2);
                  od[oi] = Math.round(surf[0] + (hiRgb[0] - surf[0]) * ha);
                  od[oi + 1] = Math.round(surf[1] + (hiRgb[1] - surf[1]) * ha);
                  od[oi + 2] = Math.round(surf[2] + (hiRgb[2] - surf[2]) * ha);
                } else {
                  const ca = clamp(mat.inkOpacity * 0.36 * handMod * fogFade);
                  const cTarget = mat.inkCustom
                    ? mixRgb(surf, mat.inkCustom, 0.48)
                    : mixRgb(surf, mixRgb(ambRgb, [18, 18, 28], 0.58), 0.46);
                  const cRgb = fogColor(cTarget, nearZ);
                  od[oi] = Math.round(surf[0] + (cRgb[0] - surf[0]) * ca);
                  od[oi + 1] = Math.round(surf[1] + (cRgb[1] - surf[1]) * ca);
                  od[oi + 2] = Math.round(surf[2] + (cRgb[2] - surf[2]) * ca);
                }
              }
            }
          }

          sctx.putImageData(img, 0, 0);
          rawTargetCtx.drawImage(sub, sx0, sy0);
        }
      }

      if (overlays.length) {
        overlays.sort((a, b) => b.depth - a.depth);
        for (const item of overlays) item.draw();
      }
    }
    studio._autoFlush.push(flush);

    return {
      project,
      groundAt,
      wallQuad,
      anchor,
      pin: anchor,
      place: anchor,
      shadow,
      plane,
      surface: plane,
      canvas3d: plane,
      poly3d,
      quad3d,
      box,
      prism,
      cylinder,
      cone,
      lathe,
      arch,
      opening,
      truss,
      stroke3d,
      flush,
      render: flush,
      fogColor,
    };
  }
