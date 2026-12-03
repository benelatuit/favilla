/* Cinema extension for MotionKit: true 3D perspective camera (stage3D + Vertigo dolly-zoom + volumetric 3D particles)
 * and WebGL2 anime photography post-processing (compositor: halation, bloom, Sakuga impact frames, radial zoom-blur,
 * chromatic aberration, film grain & S-curve grade, with deterministic seek(t) and Canvas2D fallback). */
(function () {
  'use strict';

  const baseFactory = globalThis.MotionKit;
  if (typeof baseFactory !== 'function' || baseFactory.__cinemaWrapped) return;

  const DEG = Math.PI / 180;
  const TURN = Math.PI * 2;
  let glState = null;

  const VS_SRC = `#version 300 es
in vec2 a_pos;
out vec2 v_uv;
void main() {
  v_uv = a_pos * 0.5 + 0.5;
  gl_Position = vec4(a_pos, 0.0, 1.0);
}`;

  const FS_SRC = `#version 300 es
precision highp float;
in vec2 v_uv;
out vec4 fragColor;
uniform sampler2D u_tex;
uniform vec2 u_res;
uniform vec2 u_focus;
uniform float u_bloom;
uniform float u_halation;
uniform float u_threshold;
uniform float u_impact;
uniform float u_aberration;
uniform float u_vignette;
uniform float u_contrast;
uniform float u_grain;
uniform float u_seed;
uniform vec3 u_grade;
uniform vec3 u_halTint;

float luma(vec3 c) { return dot(c, vec3(0.2126, 0.7152, 0.0722)); }

float hash12(vec2 p) {
  vec3 p3 = fract(vec3(p.xyx) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}

vec3 brightSample(vec2 uv) {
  vec3 c = texture(u_tex, clamp(uv, 0.001, 0.999)).rgb;
  float l = luma(c);
  float w = smoothstep(u_threshold, u_threshold + 0.32, l);
  return c * w;
}

void main() {
  vec2 uv = vec2(v_uv.x, 1.0 - v_uv.y);
  vec2 dir = uv - vec2(u_focus.x, u_focus.y);
  float dist = length(dir);
  float radBlur = u_impact * 0.085 * dist;
  float ca = (u_aberration + u_impact * 0.012) * dist;

  // Radial zoom-blur + chromatic dispersion
  vec3 col = vec3(0.0);
  const int TAPS = 7;
  for (int i = 0; i < TAPS; i++) {
    float f = float(i) / float(TAPS - 1) - 0.5;
    vec2 stepUv = uv - dir * (radBlur * f);
    float r = texture(u_tex, clamp(stepUv + dir * ca, 0.001, 0.999)).r;
    float g = texture(u_tex, clamp(stepUv, 0.001, 0.999)).g;
    float b = texture(u_tex, clamp(stepUv - dir * ca, 0.001, 0.999)).b;
    col += vec3(r, g, b);
  }
  col /= float(TAPS);

  // Dual-ring optical bloom + warm film halation
  if (u_bloom > 0.001 || u_halation > 0.001) {
    vec2 px = 1.0 / max(u_res, vec2(1.0));
    vec3 glowNear = vec3(0.0);
    vec3 glowWide = vec3(0.0);
    for (int i = 0; i < 8; i++) {
      float a = float(i) * 0.78539816;
      vec2 o = vec2(cos(a), sin(a));
      glowNear += brightSample(uv + o * px * 4.5);
      glowWide += brightSample(uv + o * px * 13.5);
    }
    glowNear *= 0.125;
    glowWide *= 0.125;
    col += (glowNear * 0.65 + glowWide * 0.35) * u_bloom;
    float halAmt = luma(glowWide) * u_halation;
    col += u_halTint * halAmt;
  }

  // Sakuga high-contrast impact frame flash (ink-and-paper threshold burst)
  if (u_impact > 0.35) {
    float flashMix = smoothstep(0.35, 0.95, u_impact);
    float lum = luma(col);
    float angle = atan(dir.y, dir.x);
    float speedRay = fract(sin(floor(angle * 28.0 + u_seed * 7.0) * 91.7) * 43758.5);
    float streak = smoothstep(0.18, 0.65, dist) * step(0.62, speedRay) * 0.24;
    float ink = smoothstep(0.36 - streak, 0.56 - streak, lum);
    vec3 stark = u_impact > 0.72 ? vec3(1.0 - ink) : vec3(ink);
    col = mix(col, stark, flashMix * 0.78);
  }

  // Color grade + filmic S-curve contrast + lens vignette + deterministic grain
  col *= u_grade;
  col = clamp((col - 0.5) * u_contrast + 0.5, 0.0, 1.0);
  col = col * col * (3.0 - 2.0 * col) * 0.28 + col * 0.72;
  float vig = 1.0 - u_vignette * smoothstep(0.28, 0.92, length((uv - 0.5) * vec2(1.15, 1.0)));
  col *= vig;
  if (u_grain > 0.0005) {
    float n = hash12(uv * u_res + vec2(u_seed * 37.0, u_seed * 19.0)) - 0.5;
    col = clamp(col + n * u_grain, 0.0, 1.0);
  }
  fragColor = vec4(col, 1.0);
}`;

  function ensureGl(w, h) {
    if (typeof document === 'undefined') return null;
    if (glState && !glState.failed) {
      if (glState.canvas.width !== w || glState.canvas.height !== h) {
        glState.canvas.width = w;
        glState.canvas.height = h;
      }
      return glState;
    }
    if (glState?.failed) return null;
    try {
      const canvas = document.createElement('canvas');
      canvas.width = w;
      canvas.height = h;
      const gl = canvas.getContext('webgl2', { premultipliedAlpha: false, preserveDrawingBuffer: true });
      if (!gl) { glState = { failed: true }; return null; }
      const compile = (type, src) => {
        const s = gl.createShader(type);
        gl.shaderSource(s, src);
        gl.compileShader(s);
        if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s) || 'shader');
        return s;
      };
      const prog = gl.createProgram();
      gl.attachShader(prog, compile(gl.VERTEX_SHADER, VS_SRC));
      gl.attachShader(prog, compile(gl.FRAGMENT_SHADER, FS_SRC));
      gl.linkProgram(prog);
      if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) throw new Error('link');
      const buf = gl.createBuffer();
      gl.bindBuffer(gl.ARRAY_BUFFER, buf);
      gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
      const loc = gl.getAttribLocation(prog, 'a_pos');
      gl.enableVertexAttribArray(loc);
      gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
      const tex = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      const uniforms = {};
      for (const name of ['u_res', 'u_focus', 'u_bloom', 'u_halation', 'u_threshold', 'u_impact', 'u_aberration', 'u_vignette', 'u_contrast', 'u_grain', 'u_seed', 'u_grade', 'u_halTint']) {
        uniforms[name] = gl.getUniformLocation(prog, name);
      }
      glState = { canvas, gl, prog, tex, uniforms, failed: false };
      return glState;
    } catch {
      glState = { failed: true };
      return null;
    }
  }

  function stage3D(ctx, w, h, cam = {}, seedDefault = 1) {
    const {
      x = 0, y = 0, z = 0,
      yaw = 0, pitch = 0, roll = 0,
      fov = 58, dollyRefFov = 58, dollyZoom = 0,
      focusDistance = 520, aperture = 0,
      t = 0, handheld = 0, seed = seedDefault, impulses = [],
    } = cam;

    let shakeX = 0, shakeY = 0, shakeRoll = roll;
    for (let i = 0; i < 3; i++) {
      const hz = [0.41, 0.93, 1.57][i];
      const ph = TURN * hz * t + seed * (i + 1) * 2.17;
      shakeX += handheld * Math.sin(ph) / (2 ** i);
      shakeY += handheld * Math.cos(ph) / (2 ** i);
    }
    for (const { at = 0, amp = 16, freq = 18, decay = 9, angle = 0.6 } of impulses) {
      const dt = t - at;
      if (dt < 0) continue;
      const kick = amp * Math.exp(-decay * dt) * Math.cos(freq * dt);
      shakeX += kick * Math.cos(angle);
      shakeY += kick * Math.sin(angle);
      shakeRoll += kick * 0.0012;
    }

    const effFov = Math.max(14, Math.min(125, fov));
    const focal = (h * 0.5) / Math.tan((effFov * DEG) * 0.5);
    const refFocal = (h * 0.5) / Math.tan((Math.max(14, Math.min(125, dollyRefFov)) * DEG) * 0.5);
    // Vertigo dolly-zoom: counter-translate camera Z so subjects at anchor depth hold constant screen scale
    const anchorDepth = Math.max(40, focusDistance);
    const camZ = dollyZoom ? z + anchorDepth * (1 - focal / refFocal) * dollyZoom : z;
    const camX = x - shakeX;
    const camY = y - shakeY;

    const cy = Math.cos(yaw), sy = Math.sin(yaw);
    const cp = Math.cos(pitch), sp = Math.sin(pitch);
    const cr = Math.cos(shakeRoll), sr = Math.sin(shakeRoll);

    function toCamera(wx, wy, wz) {
      const dx = wx - camX, dy = wy - camY, dz = wz - camZ;
      const x1 = dx * cy - dz * sy;
      const z1 = dx * sy + dz * cy;
      const y2 = dy * cp - z1 * sp;
      const z2 = dy * sp + z1 * cp;
      return { cx: x1 * cr - y2 * sr, cy: x1 * sr + y2 * cr, cz: z2 };
    }

    function project(wx, wy, wz) {
      const { cx, cy: cyv, cz } = toCamera(wx, wy, wz);
      const safeZ = Math.max(6, cz);
      const scale = focal / safeZ;
      const coc = aperture > 0 ? Math.min(18, aperture * Math.abs(cz - focusDistance) / safeZ) : 0;
      return { x: w * 0.5 + cx * scale, y: h * 0.5 + cyv * scale, scale, depth: cz, behind: cz <= 6, coc };
    }

    function plane3D(wz, drawFn, opts = {}) {
      const { wx = 0, wy = 0, fadeNear = 90, maxBlur = 12 } = opts;
      const p = project(wx, wy, wz);
      if (p.behind || p.scale <= 0.002) return p;
      const nearAlpha = fadeNear > 0 ? Math.min(1, Math.max(0, (p.depth - 8) / fadeNear)) : 1;
      if (nearAlpha <= 0.005) return p;
      ctx.save();
      try {
        ctx.globalAlpha *= nearAlpha * (opts.alpha ?? 1);
        const blurPx = Math.min(maxBlur, (opts.blur ?? 0) + p.coc);
        if (blurPx >= 0.35) ctx.filter = `blur(${blurPx.toFixed(2)}px)`;
        ctx.translate(p.x, p.y);
        ctx.rotate(shakeRoll * Math.min(1, p.scale));
        ctx.scale(p.scale, p.scale);
        drawFn(ctx, p);
      } finally {
        ctx.restore();
      }
      return p;
    }

    function quad(pts3d, fillStyle, strokeStyle, lineWidth = 1.5) {
      const camPts = pts3d.map(([px, py, pz]) => toCamera(px, py, pz));
      if (camPts.every((p) => p.cz <= 8)) return false;
      const clipped = [];
      const near = 10;
      for (let i = 0; i < camPts.length; i++) {
        const a = camPts[i], b = camPts[(i + 1) % camPts.length];
        const aIn = a.cz >= near, bIn = b.cz >= near;
        if (aIn) clipped.push(a);
        if (aIn !== bIn) {
          const u = (near - a.cz) / (b.cz - a.cz);
          clipped.push({ cx: a.cx + (b.cx - a.cx) * u, cy: a.cy + (b.cy - a.cy) * u, cz: near });
        }
      }
      if (clipped.length < 3) return false;
      ctx.beginPath();
      for (let i = 0; i < clipped.length; i++) {
        const sc = focal / clipped[i].cz;
        const sx = w * 0.5 + clipped[i].cx * sc, sy = h * 0.5 + clipped[i].cy * sc;
        if (i === 0) ctx.moveTo(sx, sy); else ctx.lineTo(sx, sy);
      }
      ctx.closePath();
      if (fillStyle) { ctx.fillStyle = fillStyle; ctx.fill(); }
      if (strokeStyle) { ctx.strokeStyle = strokeStyle; ctx.lineWidth = lineWidth; ctx.stroke(); }
      return true;
    }

    function particles3D(count, spec = {}) {
      const {
        spanX = w * 1.6, spanY = h * 1.4, depthNear = 30, depthFar = 1400,
        vx = 0, vy = 40, vz = -120, size = 3.2, streak = 0, color = 'rgba(255,230,200,0.75)',
      } = spec;
      const depthSpan = Math.max(40, depthFar - depthNear);
      ctx.save();
      ctx.fillStyle = color;
      ctx.strokeStyle = color;
      for (let i = 0; i < count; i++) {
        const h1 = Math.sin(i * 127.1 + seed * 13.7) * 43758.5453;
        const h2 = Math.sin(i * 269.5 + seed * 29.3) * 43758.5453;
        const h3 = Math.sin(i * 419.2 + seed * 47.1) * 43758.5453;
        const rx = h1 - Math.floor(h1), ry = h2 - Math.floor(h2), rz = h3 - Math.floor(h3);
        const wx = camX + (((rx * spanX + vx * t) % spanX + spanX) % spanX) - spanX * 0.5;
        const wy = camY + (((ry * spanY + vy * t) % spanY + spanY) % spanY) - spanY * 0.5;
        const relZ = (((rz * depthSpan + vz * t - camZ) % depthSpan) + depthSpan) % depthSpan;
        const wz = camZ + depthNear + relZ;
        const p = project(wx, wy, wz);
        if (p.behind) continue;
        const r = Math.max(0.6, size * p.scale);
        const alpha = Math.min(1, relZ / 90) * (1 - relZ / depthSpan * 0.75);
        ctx.globalAlpha = alpha;
        if (streak > 0) {
          const p2 = project(wx - vx * streak, wy - vy * streak, wz - vz * streak);
          ctx.lineWidth = Math.max(0.8, r * 0.75);
          ctx.beginPath();
          ctx.moveTo(p.x, p.y);
          ctx.lineTo(p2.x, p2.y);
          ctx.stroke();
        } else {
          ctx.beginPath();
          ctx.arc(p.x, p.y, r, 0, TURN);
          ctx.fill();
        }
      }
      ctx.restore();
    }

    return { project, toCamera, plane3D, quad, particles3D, focal, camZ };
  }

  function compositor(targetCanvas, opts = {}, seedDefault = 1) {
    if (!targetCanvas || typeof targetCanvas.getContext !== 'function') return { backend: 'none' };
    const w = targetCanvas.width | 0, h = targetCanvas.height | 0;
    if (w <= 0 || h <= 0) return { backend: 'none' };
    const {
      t = 0,
      bloom = 0.36,
      halation = 0.24,
      threshold = 0.68,
      impact = 0,
      focus = [0.5, 0.5],
      aberration = 0.0022,
      vignette = 0.26,
      contrast = 1.07,
      grain = 0.03,
      grade = [1, 1, 1],
      halTint = [1.0, 0.34, 0.16],
    } = opts;

    const ctx2d = targetCanvas.getContext('2d');
    if (!ctx2d) return { backend: 'none' };

    const st = ensureGl(w, h);
    if (st) {
      const { gl, prog, tex, uniforms, canvas } = st;
      gl.viewport(0, 0, w, h);
      gl.useProgram(prog);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, targetCanvas);
      gl.uniform2f(uniforms.u_res, w, h);
      gl.uniform2f(uniforms.u_focus, focus[0] ?? 0.5, focus[1] ?? 0.5);
      gl.uniform1f(uniforms.u_bloom, Math.max(0, bloom));
      gl.uniform1f(uniforms.u_halation, Math.max(0, halation));
      gl.uniform1f(uniforms.u_threshold, Math.max(0.05, Math.min(0.98, threshold)));
      gl.uniform1f(uniforms.u_impact, Math.max(0, Math.min(1, impact)));
      gl.uniform1f(uniforms.u_aberration, Math.max(0, aberration));
      gl.uniform1f(uniforms.u_vignette, Math.max(0, Math.min(1, vignette)));
      gl.uniform1f(uniforms.u_contrast, Math.max(0.5, contrast));
      gl.uniform1f(uniforms.u_grain, Math.max(0, grain));
      gl.uniform1f(uniforms.u_seed, (Math.round(t * 60) % 4096) + seedDefault * 0.13);
      gl.uniform3f(uniforms.u_grade, grade[0] ?? 1, grade[1] ?? 1, grade[2] ?? 1);
      gl.uniform3f(uniforms.u_halTint, halTint[0] ?? 1, halTint[1] ?? 0.34, halTint[2] ?? 0.16);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
      ctx2d.save();
      ctx2d.setTransform(1, 0, 0, 1, 0, 0);
      ctx2d.globalAlpha = 1;
      ctx2d.globalCompositeOperation = ' copy' .trim();
      ctx2d.drawImage(canvas, 0, 0);
      ctx2d.restore();
      return { backend: 'webgl2' };
    }

    // Fallback Canvas2D photography pass when WebGL2 is unavailable
    ctx2d.save();
    ctx2d.setTransform(1, 0, 0, 1, 0, 0);
    if (bloom > 0.02 && typeof ctx2d.filter === 'string') {
      ctx2d.globalCompositeOperation = 'screen';
      ctx2d.globalAlpha = Math.min(0.55, (bloom + halation * 0.6) * 0.42);
      ctx2d.filter = `blur(${Math.max(4, Math.round(Math.min(w, h) * 0.014))}px)`;
      ctx2d.drawImage(targetCanvas, 0, 0);
      ctx2d.filter = 'none';
    }
    if (impact > 0.45) {
      ctx2d.globalCompositeOperation = 'difference';
      ctx2d.globalAlpha = Math.min(0.85, (impact - 0.45) * 1.4);
      ctx2d.fillStyle = '#ffffff';
      ctx2d.fillRect(0, 0, w, h);
    }
    if (vignette > 0.02) {
      ctx2d.globalCompositeOperation = 'multiply';
      ctx2d.globalAlpha = 1;
      const g = ctx2d.createRadialGradient(w * 0.5, h * 0.5, Math.min(w, h) * 0.25, w * 0.5, h * 0.5, Math.hypot(w, h) * 0.55);
      g.addColorStop(0, 'rgba(255,255,255,1)');
      g.addColorStop(1, `rgba(0,0,0,${Math.min(0.75, vignette).toFixed(3)})`);
      ctx2d.fillStyle = g;
      ctx2d.fillRect(0, 0, w, h);
    }
    ctx2d.restore();
    return { backend: 'canvas2d' };
  }

  function wrappedMotionKit(defaults = {}) {
    const kit = baseFactory(defaults);
    const seedDefault = defaults.seed ?? 1;
    kit.stage3D = (ctx, w, h, cam) => stage3D(ctx, w, h, cam, seedDefault);
    kit.compositor = (canvas, opts) => compositor(canvas, opts, seedDefault);
    return kit;
  }
  wrappedMotionKit.__cinemaWrapped = true;

  globalThis.MotionKit = wrappedMotionKit;
  if (typeof window !== 'undefined') window.MotionKit = wrappedMotionKit;
})();
