import * as THREE from 'three';
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/addons/postprocessing/RenderPass.js';
import { ShaderPass } from 'three/addons/postprocessing/ShaderPass.js';
import { UnrealBloomPass } from 'three/addons/postprocessing/UnrealBloomPass.js';
import { OutputPass } from 'three/addons/postprocessing/OutputPass.js';

export const stepTime = (t, fps = 12) => Math.max(0, Math.floor(t * fps + 1e-6) / fps);
const uniform = value => ({ value });
const color = value => new THREE.Color(value);

export function createSkyEnv(renderer, opts = {}) {
  const sky = new THREE.Scene();
  const geometry = new THREE.SphereGeometry(5, 24, 12);
  const skyHz = color(opts.horizon ?? '#6c8ab5'), sunCol = color(opts.sunColor ?? '#ffd9a6');
  const sunVec = new THREE.Vector3(...(opts.sunDir ?? [.4, .55, -.6])).normalize();
  const material = new THREE.ShaderMaterial({
    side: THREE.BackSide, depthWrite: false, toneMapped: false,
    uniforms: {
      zenith: uniform(color(opts.zenith ?? '#1b2b4b')), horizon: uniform(skyHz),
      ground: uniform(color(opts.ground ?? '#231f28')), sunColor: uniform(sunCol),
      sunDir: uniform(sunVec),
      sunSize: uniform(Math.max(.001, opts.sunSize ?? .08)),
    },
    vertexShader: `varying vec3 direction;
      void main(){direction=position; gl_Position=projectionMatrix*modelViewMatrix*vec4(position,1.);}`,
    fragmentShader: `varying vec3 direction; uniform vec3 zenith,horizon,ground,sunDir,sunColor; uniform float sunSize;
      void main(){vec3 d=normalize(direction);
        vec3 sky=mix(horizon,d.y>0.?zenith:ground,smoothstep(0.,.88,abs(d.y)));
        float angle=distance(d,sunDir)/sunSize;
        gl_FragColor=vec4(sky+sunColor*(3.*exp(-angle*angle)+.14*exp(-angle*.6)),1.);}`,
  });
  sky.add(new THREE.Mesh(geometry, material));
  const generator = new THREE.PMREMGenerator(renderer);
  let target;
  try { target = generator.fromScene(sky, 0, .1, 10, { size: 64 }); }
  finally { generator.dispose(); material.dispose(); geometry.dispose(); }
  const apply = scene => {
    scene.environment = target.texture;
    scene.userData.favillaHorizon = skyHz.clone();
    scene.userData.favillaSunColor = sunCol.clone();
    if ('environmentIntensity' in scene) scene.environmentIntensity = opts.intensity ?? 1;
  };
  if (opts.scene) apply(opts.scene);
  return { texture: target.texture, apply, dispose: () => target.dispose() };
}

export function toonMaterial(opts = {}) {
  const base = color(opts.color ?? '#d8c8b4');
  const mat = new THREE.MeshStandardMaterial({
    color: base, map: opts.map ?? null, roughness: opts.roughness ?? .88, metalness: opts.metalness ?? 0,
    emissive: opts.emissive ?? '#000000', emissiveIntensity: opts.emissiveIntensity ?? 0,
    side: opts.side ?? THREE.FrontSide, transparent: opts.transparent ?? false, opacity: opts.opacity ?? 1,
  });
  mat.onBeforeCompile = shader => {
    Object.assign(shader.uniforms, {
      celShadow: uniform(opts.shadowColor != null ? color(opts.shadowColor) : base.clone().lerp(color('#4e6498'), .46).multiplyScalar(.66)),
      celHighlight: uniform(opts.highlightColor != null ? color(opts.highlightColor) : base.clone().lerp(color('#fff6de'), .22)),
      celRim: uniform(color(opts.rimColor ?? '#fff5e2')), celPower: uniform(opts.rimPower ?? 3.4),
      celStrength: uniform(opts.rimStrength ?? .26), celLevels: uniform(THREE.MathUtils.clamp(Math.round(opts.steps ?? 3), 2, 4)),
      celSoft: uniform(THREE.MathUtils.clamp(opts.softness ?? .045, .0001, .49)),
    });
    shader.fragmentShader = `uniform vec3 celShadow, celHighlight, celRim;
      uniform float celPower, celStrength, celLevels, celSoft;\n` + shader.fragmentShader
      .replace('#include <lights_fragment_begin>', 'material.diffuseColor=vec3(1.);\n#include <lights_fragment_begin>')
      .replace('#include <opaque_fragment>', `
        float dirLum=dot(reflectedLight.directDiffuse,vec3(.2126,.7152,.0722));
        float indLum=dot(reflectedLight.indirectDiffuse,vec3(.2126,.7152,.0722));
        float up=.5+.5*inverseTransformDirection(normal,viewMatrix).y;
        float hasDir=step(.0005,dirLum+indLum*.02);
        float key=dirLum>.0005 || indLum<.35 ? dirLum*2.15+indLum*.18+.06*up : indLum*.32+.06*up;
        float shade=smoothstep(.24-celSoft,.24+celSoft*1.5,key);
        float deep=smoothstep(.04,.18,key*.65+.35*up);
        float hi=celLevels>2.5 ? smoothstep(.78-celSoft,.78+celSoft*1.4,key) : 0.;
        vec3 shadowTone=mix(celShadow*.84,celShadow,deep)*(1.+min(indLum,.7)*.18);
        vec3 paint=mix(shadowTone,mix(diffuse,celHighlight,hi),shade);
        #ifdef USE_MAP
          paint*=sampledDiffuseColor.rgb;
        #endif
        #if defined(USE_COLOR_ALPHA) || defined(USE_COLOR)
          paint*=vColor.rgb;
        #endif
        float fresnel=pow(1.-clamp(dot(normal,geometryViewDir),0.,1.),celPower)* mix(.35,1.,shade);
        outgoingLight=paint+celStrength*fresnel*celRim+reflectedLight.directSpecular*.35+totalEmissiveRadiance;
        #include <opaque_fragment>`);
  };
  mat.userData.favillaToon = true;
  return mat;
}

export function stylizeScene(root, opts = {}) {
  const converted = new Map();
  function convert(m) {
    if (!m || m.userData.favillaToon || !(m.isMeshStandardMaterial || m.isMeshLambertMaterial || m.isMeshPhongMaterial)) return m;
    if (!converted.has(m)) {
      const toon = toonMaterial({ ...opts, color: m.color, map: m.map, side: m.side, emissive: m.emissive,
        emissiveIntensity: m.emissiveIntensity, transparent: m.transparent, opacity: m.opacity });
      toon.vertexColors = m.vertexColors;
      toon.alphaTest = m.alphaTest;
      toon.alphaMap = m.alphaMap;
      converted.set(m, toon);
    }
    return converted.get(m);
  }
  root.traverse(mesh => {
    if (mesh.isMesh && !mesh.userData.keepMaterial)
      mesh.material = Array.isArray(mesh.material) ? mesh.material.map(convert) : convert(mesh.material);
  });
  return root;
}

const vertexShader = `varying vec2 vUv;
void main(){vUv=uv;gl_Position=projectionMatrix*modelViewMatrix*vec4(position,1.);}`;
const paper = `float tooth(vec2 p){vec3 h=fract(vec3(p.xyx)*.1031);h+=dot(h,h.yzx+33.33);return fract((h.x+h.y)*h.z);}`;

export class InkOutlinePass extends ShaderPass {
  constructor(scene, camera, opts = {}) {
    super({ name: 'InkOutline', vertexShader, uniforms: {
      tDiffuse: uniform(null), normals: uniform(null), depth: uniform(null), texel: uniform(new THREE.Vector2()),
      planes: uniform(new THREE.Vector2()), ortho: uniform(!!camera.isOrthographicCamera),
      ink: uniform(color(opts.inkColor ?? '#2e2940')), opacity: uniform(opts.inkOpacity ?? .56),
      widthPx: uniform(opts.width ?? 1), boil: uniform(opts.boil ?? 0), phase: uniform(0),
      ao: uniform(opts.ao ?? .22), mist: uniform(opts.mist ?? .22),
      mistColor: uniform(color(opts.mistColor ?? scene.userData.favillaHorizon ?? '#9dc4e2')),
    }, fragmentShader: `varying vec2 vUv; uniform sampler2D tDiffuse,normals,depth;
      uniform vec2 texel,planes; uniform vec3 ink,mistColor; uniform bool ortho;
      uniform float opacity,widthPx,boil,phase,ao,mist;
      ${paper}
      vec4 surface(vec2 uv){
        vec4 n=texture2D(normals,uv);
        if(n.a<.5) return vec4(0.,0.,0.,16.);
        float d=texture2D(depth,uv).x;
        float z=ortho?mix(planes.x,planes.y,d):planes.x*planes.y/mix(planes.y,planes.x,d);
        return vec4(n.xyz*2.-1.,log2(max(z,.0001)));
      }
      void main(){
        vec4 local=texture2D(tDiffuse,vUv),center=surface(vUv),gx=vec4(0.),gy=vec4(0.);
        float extra=boil>0. && tooth(floor(gl_FragCoord.xy)+phase)<min(boil*.5,1.) ? 1. : 0.;
        vec2 stride=texel*(widthPx+extra);
        float skyTouch=0.,zDiffSum=0.,validN=0.,colJump=0.;
        float z0=exp2(min(center.w,14.));
        for(int y=-1;y<=1;y++) for(int x=-1;x<=1;x++){
          if(x==0 && y==0) continue;
          vec2 uvN=vUv+vec2(float(x),float(y))*stride;
          vec4 v=surface(uvN);
          if(v.w>15.) skyTouch=1.;
          else { zDiffSum+=z0-exp2(v.w); validN+=1.; }
          colJump=max(colJump,length(texture2D(tDiffuse,uvN).rgb-local.rgb));
          gx+=v*float(x)*(y==0?2.:1.); gy+=v*float(y)*(x==0?2.:1.);
        }
        if(center.w>15.){ gl_FragColor=local; return; }
        float zFrac=z0/max(planes.y,1.);
        float graze=clamp(abs(center.z),.15,1.);
        float horizonMask=skyTouch>.5 ? smoothstep(.04,.18,abs(center.z)+max(0.,.25-zFrac)*2.) : 1.;
        float creaseGate=mix(.34,.82,smoothstep(.04,.22,colJump));
        float nEdge=(length(gx.xyz)+length(gy.xyz))*.36*creaseGate;
        float zEdge=skyTouch>.5 ? 1.2*horizonMask : (abs(gx.w)+abs(gy.w))*graze*graze*.58;
        float distFade=1.-.46*smoothstep(.08,.45,zFrac);
        float edge=smoothstep(.26,.9,max(nEdge,zEdge))*distFade;
        vec3 base=local.rgb;
        if(validN>3.){
          float cavity=clamp((zDiffSum/validN)/max(.035*z0,.05),0.,1.)*ao*(1.-skyTouch);
          base=mix(base,base*vec3(.68,.73,.88),cavity);
        }
        float haze=mist*smoothstep(.24,.88,zFrac);
        base=mix(base,mix(base,mistColor,.72)+mistColor*.28,haze);
        vec3 traceCol=mix(base*vec3(.34,.37,.49),ink,.38);
        gl_FragColor=vec4(mix(base,traceCol,edge*opacity),local.a);
      }` });
    this.scene = scene;
    this.camera = camera;
    this.boilFps = opts.boilFps ?? 12;
    this.target = new THREE.WebGLRenderTarget(1, 1, { minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter });
    this.target.depthTexture = new THREE.DepthTexture(1, 1);
    this.normalMaterial = new THREE.MeshNormalMaterial();
    this.uniforms.normals.value = this.target.texture;
    this.uniforms.depth.value = this.target.depthTexture;
  }
  setSize(w, h) { this.target.setSize(w, h); this.uniforms.texel.value.set(1/w, 1/h); }
  setTime(t) { this.uniforms.phase.value = stepTime(t, this.boilFps) * this.boilFps; }
  render(renderer, ...buffers) {
    const { scene, camera } = this, override = scene.overrideMaterial, bg = scene.background;
    const previous = renderer.getRenderTarget(), prevClearAlpha = renderer.getClearAlpha();
    const prevClearColor = renderer.getClearColor(new THREE.Color());
    const hidden = [];
    const skipMat = (m, instanced) => !m || !m.depthWrite || m.transparent || m.alphaTest > 0 || m.side === THREE.BackSide ||
      ((m.isShaderMaterial || m.isRawShaderMaterial) && (instanced || /\bdiscard\b/.test(m.fragmentShader || '')));
    scene.traverse(obj => {
      if (!obj.visible || !(obj.isMesh || obj.isLine || obj.isPoints)) return;
      const skip = obj.isLine || obj.isPoints || obj.userData.noInk ||
        (!obj.userData.ink && (Array.isArray(obj.material) ? obj.material.some(m => skipMat(m, obj.isInstancedMesh)) : skipMat(obj.material, obj.isInstancedMesh)));
      if (skip) { obj.visible = false; hidden.push(obj); }
    });
    this.uniforms.planes.value.set(camera.near, camera.far);
    try {
      scene.overrideMaterial = this.normalMaterial;
      scene.background = null;
      renderer.setRenderTarget(this.target);
      renderer.setClearColor(0x000000, 0);
      renderer.clear();
      renderer.render(scene, camera);
    } finally {
      for (const obj of hidden) obj.visible = true;
      scene.overrideMaterial = override;
      scene.background = bg;
      renderer.setClearColor(prevClearColor, prevClearAlpha);
      renderer.setRenderTarget(previous);
    }
    super.render(renderer, ...buffers);
  }
  dispose() { this.normalMaterial.dispose(); this.target.dispose(); super.dispose(); }
}

export class PainterlyPass extends ShaderPass {
  constructor(opts = {}) {
    super({ name: 'Painterly', vertexShader, uniforms: {
      tDiffuse: uniform(null), texel: uniform(new THREE.Vector2()), radius: uniform(THREE.MathUtils.clamp(opts.radius ?? 1, 0, 3)),
      grain: uniform(opts.grain ?? .012), halation: uniform(opts.halation ?? .05),
      warmth: uniform(opts.warmth ?? .14), vignette: uniform(opts.vignette ?? 0), uTime: uniform(0),
    }, fragmentShader: `varying vec2 vUv; uniform sampler2D tDiffuse; uniform vec2 texel;
      uniform float radius,grain,halation,warmth,vignette,uTime;
      ${paper}
      void main(){
        vec4 local=texture2D(tDiffuse,vUv); vec3 sum=local.rgb,glow=vec3(0.);float weight=1.;
        for(int y=-1;y<=1;y++) for(int x=-1;x<=1;x++){
          if(x==0 && y==0) continue;
          vec2 dir=vec2(float(x),float(y));
          vec3 c=texture2D(tDiffuse,vUv+texel*max(radius,1.)*dir).rgb;
          vec3 diff=c-local.rgb; float w=exp(-24.*dot(diff,diff))/(1.+dot(dir,dir));
          sum+=c*w;weight+=w;glow+=max(vec3(0.),c-.78);
        }
        vec3 paint=mix(local.rgb,sum/weight,min(radius,1.))+glow*vec3(1.,.74,.5)*(halation/8.);
        float lum=dot(paint,vec3(.2126,.7152,.0722));
        vec3 split=mix(paint*vec3(.93,.97,1.06),paint*vec3(1.04,1.01,.94),smoothstep(.16,.72,lum));
        paint=mix(paint,split,warmth);
        paint=paint/(1.+max(vec3(0.),paint-.85)*.22);
        vec2 p=2.*vUv-1.;paint*=1.-vignette*dot(p,p)*.5;
        paint*=1.+grain*(tooth(gl_FragCoord.xy+floor(uTime*24.))-.5);
        gl_FragColor=vec4(paint,local.a);
      }` });
  }
  setSize(w, h) { this.uniforms.texel.value.set(1/w, 1/h); }
  setTime(t) { this.uniforms.uTime.value = t; }
}

function syncSunShadows(renderer, scene, camera, opts, state) {
  if (opts.shadows === false) return;
  let sun = null;
  scene.traverse(o => { if (!sun && o.isDirectionalLight && o.visible) sun = o; });
  if (!sun || (!camera.isPerspectiveCamera && opts.shadows !== true)) return;
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFSoftShadowMap;
  const radius = opts.shadowRadius ?? THREE.MathUtils.clamp((camera.far || 200) * .1, 18, 68);
  if (!state.ready) {
    state.ready = true;
    if (!sun.castShadow) {
      sun.castShadow = true;
      sun.shadow.mapSize.set(2048, 2048);
      sun.shadow.bias = -.00035;
      sun.shadow.normalBias = .045;
      sun.shadow.radius = 2.2;
      state.managedLight = sun;
      if (!sun.target.parent) scene.add(sun.target);
    }
  }
  scene.traverse(m => {
    if (!m.isMesh || m.userData.noShadow || m.userData.favillaShadowTagged) return;
    m.userData.favillaShadowTagged = true;
    const mat = Array.isArray(m.material) ? m.material[0] : m.material;
    if (!mat || mat.transparent || !mat.depthWrite || mat.side === THREE.BackSide) return;
    if (!mat.isShaderMaterial && !mat.isRawShaderMaterial) m.castShadow = true;
    m.receiveShadow = true;
  });
  if (state.managedLight === sun) {
    const dir = camera.getWorldDirection(state.fwd);
    const focus = state.focus.copy(camera.position).addScaledVector(dir, radius * .62);
    const step = (radius * 2) / 2048;
    focus.set(Math.round(focus.x / step) * step, Math.round(focus.y / step) * step, Math.round(focus.z / step) * step);
    const lightDir = state.lightDir.copy(sun.position).sub(sun.target.position);
    if (lightDir.lengthSq() < 1e-4) lightDir.set(.4, .7, -.5);
    lightDir.normalize().multiplyScalar(radius * 2.2);
    sun.target.position.copy(focus);
    sun.position.copy(focus).add(lightDir);
    const sc = sun.shadow.camera;
    sc.left = -radius; sc.right = radius; sc.top = radius; sc.bottom = -radius;
    sc.near = .5; sc.far = radius * 5;
    sc.updateProjectionMatrix();
  }
}

const cardVertexShader = `varying vec2 vUv; varying float vViewLightX; varying float vBacklit;
uniform float uTime, uSway, uWindSpeed, uGustAmp, uGustAt, uGustSpeed;
uniform vec3 uSunDir;
void main(){
  vUv = uv;
  vec4 wp = modelMatrix * vec4(position, 1.0);
  #ifdef USE_INSTANCING
    wp = modelMatrix * instanceMatrix * vec4(position, 1.0);
  #endif
  float bend = uv.y * uv.y;
  float phase = wp.x * 0.37 + wp.z * 0.23;
  float breeze = (sin(uTime * uWindSpeed + phase) * 0.65 + sin(uTime * uWindSpeed * 2.17 + phase * 1.7) * 0.35) * uSway;
  float gustDt = uTime - uGustAt - wp.x * 0.035;
  float gust = gustDt > 0.0 ? uGustAmp * exp(-2.2 * gustDt) * sin(gustDt * uGustSpeed) : 0.0;
  wp.x += (breeze + gust) * bend;
  wp.y -= abs(breeze + gust) * 0.16 * bend;
  vec3 sunV = normalize((viewMatrix * vec4(normalize(uSunDir), 0.0)).xyz);
  vec3 toCam = normalize(cameraPosition - wp.xyz);
  vViewLightX = clamp(sunV.x, -1.0, 1.0);
  vBacklit = clamp(0.45 + 0.55 * dot(-toCam, normalize(uSunDir)), 0.15, 1.0);
  gl_Position = projectionMatrix * viewMatrix * wp;
}`;

const cardFragmentShader = `varying vec2 vUv; varying float vViewLightX; varying float vBacklit;
uniform sampler2D map, litMap;
uniform bool hasLitMap;
uniform vec2 uTexel;
uniform vec3 uTint, uRimColor, uFogColor;
uniform float uOpacity, uAlphaTest, uRimStrength, uLitIntensity, uFogMix;
void main(){
  vec4 t = texture2D(map, vUv);
  if (t.a < uAlphaTest) discard;
  vec2 rimOff = vec2(-vViewLightX * uTexel.x * 2.4, -uTexel.y * 1.6);
  float innerA = texture2D(map, clamp(vUv + rimOff, vec2(0.001), vec2(0.999))).a;
  float edgeRim = clamp(t.a - innerA, 0.0, 1.0) * uRimStrength * vBacklit;
  vec3 col = t.rgb * uTint + uRimColor * edgeRim;
  if (hasLitMap && uLitIntensity > 0.001) {
    vec4 lm = texture2D(litMap, vUv);
    col += lm.rgb * lm.a * uLitIntensity;
  }
  col = mix(col, uFogColor, clamp(uFogMix, 0.0, 0.92));
  gl_FragColor = vec4(col, t.a * uOpacity);
  #include <colorspace_fragment>
}`;

function toTexture(texOrCanvas) {
  if (!texOrCanvas) return null;
  if (texOrCanvas.isTexture) return texOrCanvas;
  const el = texOrCanvas.canvas ?? texOrCanvas;
  const tex = new THREE.CanvasTexture(el);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

export function paintedCardMaterial(texOrCanvas, opts = {}) {
  const tex = toTexture(texOrCanvas);
  const litTex = toTexture(opts.litMap);
  const img = tex?.image;
  const tw = Math.max(1, img?.width ?? 512), th = Math.max(1, img?.height ?? 512);
  const mat = new THREE.ShaderMaterial({
    transparent: opts.transparent ?? true,
    depthWrite: opts.depthWrite ?? true,
    side: opts.side ?? THREE.DoubleSide,
    uniforms: {
      map: uniform(tex), litMap: uniform(litTex), hasLitMap: uniform(Boolean(litTex)),
      uTexel: uniform(new THREE.Vector2(1 / tw, 1 / th)),
      uTint: uniform(color(opts.tint ?? '#ffffff')),
      uRimColor: uniform(color(opts.rimColor ?? '#ffdca4')),
      uFogColor: uniform(color(opts.fogColor ?? '#8b9ec2')),
      uSunDir: uniform(new THREE.Vector3(...(opts.sunDir ?? [0.6, 0.25, -0.7])).normalize()),
      uOpacity: uniform(opts.opacity ?? 1), uAlphaTest: uniform(opts.alphaTest ?? 0.08),
      uRimStrength: uniform(opts.rimStrength ?? 0.45), uLitIntensity: uniform(opts.litIntensity ?? 1),
      uFogMix: uniform(opts.fogMix ?? 0), uTime: uniform(0),
      uSway: uniform(opts.sway ?? 0.06), uWindSpeed: uniform(opts.windSpeed ?? 1.35),
      uGustAmp: uniform(opts.gust?.amp ?? 0), uGustAt: uniform(opts.gust?.at ?? -99),
      uGustSpeed: uniform(opts.gust?.speed ?? 9),
    },
    vertexShader: cardVertexShader,
    fragmentShader: cardFragmentShader,
  });
  mat.userData.favillaCard = true;
  return mat;
}

export function createPaintedCard(texOrCanvas, opts = {}) {
  const mat = paintedCardMaterial(texOrCanvas, opts);
  const img = mat.uniforms.map.value?.image;
  const aspect = img?.width && img?.height ? img.width / img.height : 1;
  const h = opts.size ? opts.size[1] : (opts.height ?? 2);
  const w = opts.size ? opts.size[0] : (opts.width ?? h * aspect);
  const anchorY = opts.anchorY ?? 0;
  const geo = new THREE.PlaneGeometry(w, h, opts.segX ?? 1, opts.segY ?? 6);
  geo.translate(0, h * (0.5 - anchorY), 0);
  const mesh = new THREE.Mesh(geo, mat);
  mesh.userData.noInk = true;
  mesh.userData.noShadow = opts.castShadow !== true;
  mesh.userData.favillaUpdate = (t) => { mat.uniforms.uTime.value = t; };
  if (opts.position) mesh.position.set(...opts.position);
  return Object.assign(mesh, {
    setLit: (v) => { mat.uniforms.uLitIntensity.value = v; },
    setGust: (at, amp = 0.22) => { mat.uniforms.uGustAt.value = at; mat.uniforms.uGustAmp.value = amp; },
  });
}

export function createPlanarMirror(renderer, scene, camera, opts = {}) {
  const planeY = opts.y ?? 0, scale = THREE.MathUtils.clamp(opts.resolutionScale ?? 0.5, 0.2, 1);
  const sz = renderer.getSize(new THREE.Vector2());
  const target = new THREE.WebGLRenderTarget(Math.max(16, Math.round(sz.x * scale)), Math.max(16, Math.round(sz.y * scale)), {
    minFilter: THREE.LinearFilter, magFilter: THREE.LinearFilter, type: THREE.HalfFloatType,
  });
  const mirCam = new THREE.PerspectiveCamera();
  const clipPlane = new THREE.Plane(new THREE.Vector3(0, 1, 0), -planeY + (opts.clipBias ?? -0.02));
  const projMatrix = new THREE.Matrix4();
  const baseCol = color(opts.baseColor ?? '#1c1f2b'), tintCol = color(opts.tintColor ?? '#c8d6ee');
  const material = new THREE.ShaderMaterial({
    uniforms: {
      uMirror: uniform(target.texture), uMirrorMatrix: uniform(projMatrix),
      uTexel: uniform(new THREE.Vector2(1 / target.width, 1 / target.height)),
      uBaseColor: uniform(baseCol), uTintColor: uniform(tintCol),
      uWetness: uniform(opts.wetness ?? 0.78), uPuddleCoverage: uniform(opts.puddleCoverage ?? 0.48),
      uPuddleScale: uniform(opts.puddleScale ?? 0.16), uRoughSmear: uniform(opts.roughSmear ?? 0.55),
      uRipples: uniform(opts.ripples ?? 0.3), uReflectivity: uniform(opts.reflectivity ?? 0.88),
      uWaterMode: uniform(opts.mode === 'water' ? 1 : 0), uTime: uniform(0),
    },
    vertexShader: `varying vec4 vMirrorClip; varying vec3 vWorldPos;
      uniform mat4 uMirrorMatrix;
      void main(){
        vec4 wp = modelMatrix * vec4(position, 1.0);
        vWorldPos = wp.xyz;
        vMirrorClip = uMirrorMatrix * wp;
        gl_Position = projectionMatrix * viewMatrix * wp;
      }`,
    fragmentShader: `varying vec4 vMirrorClip; varying vec3 vWorldPos;
      uniform sampler2D uMirror; uniform vec2 uTexel;
      uniform vec3 uBaseColor, uTintColor;
      uniform float uWetness, uPuddleCoverage, uPuddleScale, uRoughSmear, uRipples, uReflectivity, uWaterMode, uTime;
      float h21(vec2 p){ p=fract(p*vec2(123.34,456.21)); p+=dot(p,p+45.32); return fract(p.x*p.y); }
      float vnoise(vec2 p){
        vec2 i=floor(p), f=fract(p); f=f*f*(3.-2.*f);
        return mix(mix(h21(i),h21(i+vec2(1.,0.)),f.x),mix(h21(i+vec2(0.,1.)),h21(i+vec2(1.,1.)),f.x),f.y);
      }
      void main(){
        vec2 uv = vMirrorClip.xy / max(0.0001, vMirrorClip.w) * 0.5 + 0.5;
        vec2 wp = vWorldPos.xz;
        float puddleN = vnoise(wp * uPuddleScale) * 0.65 + vnoise(wp * uPuddleScale * 2.3 + 7.1) * 0.35;
        float puddle = uWaterMode > 0.5 ? 1.0 : smoothstep(1.0 - uPuddleCoverage - 0.12, 1.0 - uPuddleCoverage + 0.08, puddleN);
        float wet = clamp(max(uWetness * 0.55, puddle), 0.0, 1.0);
        float rip1 = sin(wp.x * 4.2 + wp.y * 2.7 - uTime * 2.6) * cos(wp.y * 5.1 - uTime * 1.9);
        float ring = sin(length(fract(wp * 0.45) - 0.5) * 28.0 - uTime * 7.5) * exp(-length(fract(wp * 0.45) - 0.5) * 6.0);
        vec2 waveOff = vec2(rip1 * 0.004 + ring * 0.003, rip1 * 0.003) * uRipples * (0.35 + 0.65 * puddle);
        vec2 ruv = clamp(uv + waveOff, vec2(0.002), vec2(0.998));
        float smear = (1.0 - puddle) * uRoughSmear * 7.5 * uTexel.y;
        vec3 refl = texture2D(uMirror, ruv).rgb * 0.36;
        refl += (texture2D(uMirror, clamp(ruv + vec2(0.0, smear), 0.002, 0.998)).rgb +
                 texture2D(uMirror, clamp(ruv - vec2(0.0, smear), 0.002, 0.998)).rgb) * 0.22;
        refl += (texture2D(uMirror, clamp(ruv + vec2(0.0, smear * 2.1), 0.002, 0.998)).rgb +
                 texture2D(uMirror, clamp(ruv - vec2(0.0, smear * 2.1), 0.002, 0.998)).rgb) * 0.10;
        vec3 viewDir = normalize(cameraPosition - vWorldPos);
        float fresnel = 0.14 + 0.86 * pow(1.0 - clamp(viewDir.y, 0.0, 1.0), 3.6);
        vec3 dampBase = uBaseColor * mix(1.0, 0.56, wet);
        float reflMix = clamp(wet * fresnel * uReflectivity * mix(0.45, 0.96, puddle), 0.0, 0.96);
        gl_FragColor = vec4(mix(dampBase, refl * uTintColor, reflMix), 1.0);
      }`,
  });
  const mesh = new THREE.Mesh(new THREE.PlaneGeometry(opts.width ?? 120, opts.depth ?? 120), material);
  mesh.rotation.x = -Math.PI * 0.5;
  mesh.position.set(opts.x ?? 0, planeY, opts.z ?? 0);
  mesh.userData.noInk = true;
  mesh.userData.keepMaterial = true;
  const camPos = new THREE.Vector3(), camDir = new THREE.Vector3(), camTarget = new THREE.Vector3();
  const update = (t = 0) => {
    material.uniforms.uTime.value = t;
    if (!mesh.visible) return;
    camera.updateMatrixWorld();
    camPos.setFromMatrixPosition(camera.matrixWorld);
    camera.getWorldDirection(camDir);
    mirCam.fov = camera.fov ?? 45;
    mirCam.aspect = camera.aspect ?? (target.width / Math.max(1, target.height));
    mirCam.near = camera.near;
    mirCam.far = camera.far;
    mirCam.updateProjectionMatrix();
    mirCam.position.set(camPos.x, 2 * planeY - camPos.y, camPos.z);
    camTarget.set(camPos.x + camDir.x, 2 * planeY - (camPos.y + camDir.y), camPos.z + camDir.z);
    mirCam.up.set(0, 1, 0);
    mirCam.lookAt(camTarget);
    mirCam.updateMatrixWorld();
    projMatrix.multiplyMatrices(mirCam.projectionMatrix, mirCam.matrixWorldInverse);
    const prevTarget = renderer.getRenderTarget(), prevClip = renderer.clippingPlanes, prevLocal = renderer.localClippingEnabled;
    mesh.visible = false;
    try {
      renderer.localClippingEnabled = true;
      renderer.clippingPlanes = [clipPlane];
      renderer.setRenderTarget(target);
      renderer.clear();
      renderer.render(scene, mirCam);
    } finally {
      mesh.visible = true;
      renderer.clippingPlanes = prevClip;
      renderer.localClippingEnabled = prevLocal;
      renderer.setRenderTarget(prevTarget);
    }
  };
  const setSize = (w, h) => {
    target.setSize(Math.max(16, Math.round(w * scale)), Math.max(16, Math.round(h * scale)));
    material.uniforms.uTexel.value.set(1 / target.width, 1 / target.height);
  };
  const dispose = () => {
    const list = scene.userData.favillaMirrors;
    if (Array.isArray(list)) { const i = list.indexOf(api); if (i >= 0) list.splice(i, 1); }
    target.dispose(); material.dispose(); mesh.geometry.dispose();
  };
  const api = { mesh, material, target, update, setSize, dispose };
  if (opts.add !== false) scene.add(mesh);
  (scene.userData.favillaMirrors ??= []).push(api);
  return api;
}

export function createComposer(renderer, scene, camera, opts = {}) {
  const preset = opts.preset ?? 'cinematic', size = renderer.getSize(new THREE.Vector2());
  renderer.toneMapping = THREE.NoToneMapping;
  const shadowState = { ready: false, managedLight: null, fwd: new THREE.Vector3(), focus: new THREE.Vector3(), lightDir: new THREE.Vector3() };
  const target = new THREE.WebGLRenderTarget(size.x, size.y, { type: THREE.HalfFloatType, samples: opts.samples ?? 4 });
  const composer = new EffectComposer(renderer, target);
  const passes = { render: new RenderPass(scene, camera), output: new OutputPass() };
  composer.addPass(passes.render);
  if (preset !== 'clean') {
    const wash = preset === 'watercolor';
    const bloomStrength = typeof opts.bloom === 'number' ? opts.bloom : (wash ? .15 : preset === 'anime' ? .22 : .3);
    passes.bloom = new UnrealBloomPass(size, bloomStrength, opts.bloomRadius ?? .45, opts.bloomThreshold ?? .9);
    passes.painterly = new PainterlyPass({
      radius: opts.brush ?? (wash ? 2.6 : preset === 'anime' ? .28 : 0),
      halation: opts.halation ?? (preset === 'anime' || wash ? .08 : .05),
      warmth: opts.warmth ?? (preset === 'anime' || wash ? .18 : .1),
      grain: opts.grain ?? (wash ? .032 : .012),
      vignette: opts.vignette ?? (preset === 'cinematic' ? .14 : .05),
      ...opts.painterly,
    });
    const wantInk = opts.ink === false ? false : (wash || preset === 'anime' || opts.ink === true || (typeof opts.ink === 'number' && opts.ink > 0));
    if (wantInk) {
      const inkObj = opts.ink && typeof opts.ink === 'object' ? opts.ink : {};
      passes.ink = new InkOutlinePass(scene, camera, {
        inkColor: opts.inkColor ?? (wash ? '#5e4638' : '#2c263e'),
        inkOpacity: typeof opts.ink === 'number' ? opts.ink : .56,
        width: opts.inkWidth ?? 1.05,
        boil: opts.boil ?? 0,
        ao: opts.ao ?? .22,
        mist: opts.mist ?? .22,
        mistColor: opts.mistColor,
        ...inkObj,
      });
    }
    const order = wash ? ['painterly', 'ink', 'bloom'] : wantInk ? ['ink', 'bloom', 'painterly'] : ['bloom', 'painterly'];
    for (const key of order) if (passes[key]) composer.addPass(passes[key]);
  }
  composer.addPass(passes.output);
  composer.setSize(size.x, size.y);
  const draw = composer.render.bind(composer);
  let time = 0;
  const tick = composer.timer.update.bind(composer.timer);
  composer.timer.update = () => tick(time * 1000);
  const render = (t = 0) => {
    time = t;
    scene.traverse(o => { if (o.visible && typeof o.userData.favillaUpdate === 'function') o.userData.favillaUpdate(t, camera); });
    if (Array.isArray(scene.userData.favillaMirrors)) for (const m of scene.userData.favillaMirrors) m.update(t);
    syncSunShadows(renderer, scene, camera, opts, shadowState);
    passes.ink?.setTime(t);
    passes.painterly?.setTime(t);
    draw(0);
  };
  composer.renderAt = composer.render = render;
  const setSize = (w, h) => {
    renderer.setSize(w, h);
    composer.setSize(w, h);
    if (Array.isArray(scene.userData.favillaMirrors)) for (const m of scene.userData.favillaMirrors) m.setSize(w, h);
  };
  const dispose = () => { for (const pass of composer.passes) pass.dispose(); composer.dispose(); };
  return { composer, passes, render, renderAt: render, setSize, dispose };
}

const surfaceCache = new Map();
export function surfaceMaterial(fieldFn, opts = {}) {
  const S = opts.size ?? 256, cacheKey = opts.cacheKey || null;
  let maps = cacheKey ? surfaceCache.get(cacheKey) : null;
  if (!maps) {
    const H = new Float32Array(S * S), R = new Float32Array(S * S), AX = new Float32Array(S * S), AY = new Float32Array(S * S);
    for (let y = 0; y < S; y++) for (let x = 0; x < S; x++) {
      const i = y * S + x, s = fieldFn((x + 0.5) / S, (y + 0.5) / S, x, y, S) || {};
      H[i] = typeof s === 'number' ? s : (s.h ?? 0);
      R[i] = typeof s === 'number' ? 1 : (s.rough ?? 1);
      AX[i] = s.ax ?? 1; AY[i] = s.ay ?? 0;
    }
    const nData = new Uint8Array(S * S * 4), rData = new Uint8Array(S * S * 4), aData = new Uint8Array(S * S * 4);
    const bump = opts.bump ?? 1;
    for (let y = 0; y < S; y++) for (let x = 0; x < S; x++) {
      const i = y * S + x;
      const hx = H[y * S + ((x + 1) % S)] - H[y * S + ((x - 1 + S) % S)];
      const hy = H[((y + 1) % S) * S + x] - H[((y - 1 + S) % S) * S + x];
      const nx = -hx * bump, ny = -hy * bump, inv = 1 / Math.hypot(nx, ny, 1), j = i * 4;
      nData[j] = (nx * inv * 0.5 + 0.5) * 255; nData[j + 1] = (ny * inv * 0.5 + 0.5) * 255; nData[j + 2] = (inv * 0.5 + 0.5) * 255; nData[j + 3] = 255;
      rData[j] = rData[j + 1] = rData[j + 2] = Math.max(0, Math.min(255, R[i] * 196)); rData[j + 3] = 255;
      const al = Math.hypot(AX[i], AY[i]) || 1;
      aData[j] = ((AX[i] / al) * 0.5 + 0.5) * 255; aData[j + 1] = ((AY[i] / al) * 0.5 + 0.5) * 255; aData[j + 2] = 255; aData[j + 3] = 255;
    }
    const mk = (arr) => {
      const t = new THREE.DataTexture(arr, S, S, THREE.RGBAFormat);
      t.wrapS = t.wrapT = THREE.RepeatWrapping; t.generateMipmaps = true;
      t.minFilter = THREE.LinearMipmapLinearFilter; t.magFilter = THREE.LinearFilter; t.needsUpdate = true;
      return t;
    };
    maps = { normal: mk(nData), rough: mk(rData), aniso: mk(aData) };
    if (cacheKey) surfaceCache.set(cacheKey, maps);
  }
  const mat = new THREE.MeshPhysicalMaterial({
    color: opts.color ?? '#d8d5ce',
    metalness: opts.metalness ?? 0.0,
    roughness: opts.roughness ?? 0.45,
    normalMap: maps.normal,
    normalScale: new THREE.Vector2(opts.normalScale ?? 0.5, opts.normalScale ?? 0.5),
    roughnessMap: maps.rough,
    anisotropy: opts.anisotropy ?? 0,
    anisotropyMap: opts.anisotropy ? maps.aniso : null,
    clearcoat: opts.clearcoat ?? 0,
  });
  mat.userData.keepMaterial = true;
  return mat;
}

const machinedCache = new Map();
export function machinedMaterial(kind = 'sunray', opts = {}) {
  const S = opts.size ?? 256, seed0 = (opts.seed ?? 7) | 0, key = `${kind}:${S}:${seed0}`;
  let maps = machinedCache.get(key);
  if (!maps) {
    let s = seed0 || 7;
    const rnd = () => ((s = (s * 16807) % 2147483647) - 1) / 2147483646;
    const ring = Float32Array.from({ length: S }, () => rnd() * 2 - 1);
    const nData = new Uint8Array(S * S * 4), rData = new Uint8Array(S * S * 4), aData = new Uint8Array(S * S * 4);
    for (let y = 0; y < S; y++) for (let x = 0; x < S; x++) {
      const dx = x + 0.5 - S / 2, dy = y + 0.5 - S / 2, d = Math.hypot(dx, dy) || 1;
      let nx = 0, ny = 0, rr = 1, ax = 1, ay = 0;
      if (kind === 'geneva') {
        const w = S >> 2, u = (x % w) / w, c = u - 0.5, g = ring[(Math.round(y + c * c * w * 1.15) % S + S) % S];
        nx = c * 0.28 + (u < 0.03 ? -0.2 : 0); ny = g * 0.05; rr = 1 + g * 0.14 + (u < 0.03 ? 0.35 : 0);
      } else if (kind === 'perlage') {
        const st = S >> 3, row = Math.round(y / st), col = Math.round((x - (row & 1) * st * 0.5) / st);
        const px = x - (col * st + (row & 1) * st * 0.5), py = y - row * st, pd = Math.hypot(px, py) || 1;
        const g = Math.sin(pd * 0.85 + Math.atan2(py, px) * 2) * 0.06;
        nx = (px / pd) * g; ny = (py / pd) * g; rr = 0.96 + g * 1.4; ax = -py / pd; ay = px / pd;
      } else if (kind === 'circular') {
        const g = ring[Math.min(S - 1, d | 0)];
        nx = (dx / d) * g * 0.065; ny = (dy / d) * g * 0.065; rr = 1 + g * 0.18; ax = -dy / d; ay = dx / d;
      } else if (kind === 'brushed') {
        const g = ring[y]; ny = g * 0.07; rr = 1 + g * 0.18; ax = 1; ay = 0;
      } else {
        const ang = (((Math.atan2(dy, dx) / (Math.PI * 2)) + 1) * S | 0) % S, g = ring[ang], f = Math.min(1, d / (S * 0.08));
        nx = (-dy / d) * g * 0.055 * f; ny = (dx / d) * g * 0.055 * f; rr = 1 + g * 0.14 * f; ax = dx / d; ay = dy / d;
      }
      const i = (y * S + x) * 4, inv = 1 / Math.hypot(nx, ny, 1);
      nData[i] = (nx * inv * 0.5 + 0.5) * 255; nData[i + 1] = (ny * inv * 0.5 + 0.5) * 255; nData[i + 2] = (inv * 0.5 + 0.5) * 255; nData[i + 3] = 255;
      rData[i] = rData[i + 1] = rData[i + 2] = Math.max(0, Math.min(255, rr * 196)); rData[i + 3] = 255;
      aData[i] = (ax * 0.5 + 0.5) * 255; aData[i + 1] = (ay * 0.5 + 0.5) * 255; aData[i + 2] = 255; aData[i + 3] = 255;
    }
    const mk = (arr) => {
      const t = new THREE.DataTexture(arr, S, S, THREE.RGBAFormat);
      t.wrapS = t.wrapT = THREE.RepeatWrapping; t.generateMipmaps = true;
      t.minFilter = THREE.LinearMipmapLinearFilter; t.magFilter = THREE.LinearFilter; t.needsUpdate = true;
      return t;
    };
    maps = { normal: mk(nData), rough: mk(rData), aniso: mk(aData) };
    machinedCache.set(key, maps);
  }
  const mat = new THREE.MeshPhysicalMaterial({
    color: opts.color ?? '#d8d5ce',
    metalness: opts.metalness ?? 0.96,
    roughness: opts.roughness ?? 0.28,
    normalMap: maps.normal,
    normalScale: new THREE.Vector2(opts.normalScale ?? 0.45, opts.normalScale ?? 0.45),
    roughnessMap: maps.rough,
    anisotropy: opts.anisotropy ?? (kind === 'geneva' ? 0.35 : 0.72),
    anisotropyMap: maps.aniso,
    clearcoat: opts.clearcoat ?? 0,
  });
  mat.userData.keepMaterial = true;
  return mat;
}

