// Layer-independent projected skeleton. Only plain data crosses the bitmap cache boundary.
  function createRigs({ W, H, seed, heads, figs, rigStore, anatomyAlerts }) {
    const rad = a => a * Math.PI / 180;
    const add = (p, x, y) => [p[0] + x, p[1] + y];
    const delta = (p, q) => [q[0] - p[0], q[1] - p[1]];
    const mix = (p, q, t) => add(p, (q[0] - p[0]) * t, (q[1] - p[1]) * t);
    const dist = (p, q) => Math.hypot(...delta(p, q));
    const unit = (p, q) => { const d = dist(p, q); return d ? delta(p, q).map(v => v / d) : [0, 1]; };
    const normal = (p, q) => { const [x, y] = unit(p, q); return [y, -x]; };
    const off = (p, v, n) => add(p, v[0] * n, v[1] * n);
    const boxOf = (pts, pad = 0) => {
      const xs = pts.map(p => p[0]), ys = pts.map(p => p[1]);
      const x = Math.min(...xs) - pad, y = Math.min(...ys) - pad;
      return [x, y, Math.max(...xs) + pad - x, Math.max(...ys) + pad - y];
    };
    const cfg = v => typeof v === 'string' ? { color: v } : v && typeof v === 'object' ? v : {};
    const poly = (s, points, color, to, ink, inkW) => s.fill(Object.assign(points, { straight: true }), {
      color, to, crisp: true,
      ...(ink ? { outline: { color: ink, width: inkW ?? 1.2, colorTrace: 0.72 } } : {}),
    });
    const line = (s, pts, color, width, opacity = 1) => s.stroke(heads.smoothOpenPts(pts, 2), { color, width, opacity });
    const skinBase = '#f7dcca', clothBase = '#596783';

    // Joint angles measured from vertical in the sagittal plane. Two columns: near/far.
    // hip, shin, upper arm, forearm; negative shin angle folds the heel behind the knee.
    const gait = {
      stand: [[5,-7,-7,10], [4,-10,4,16]], walk: [[25,8,-18,7], [-9,-40,17,46]],
      run: [[53,0,-40,32], [-12,-88,46,105]], leap: [[72,14,-36,-78], [8,-78,56,96]],
      float: [[39,8,-74,-38], [-2,-42,59,88]], sit: [[82,6,16,74], [72,-6,20,68]],
      straddle: [[64,-18,18,68], [50,-10,28,72]], crouch: [[68,-52,34,79], [73,-54,31,80]],
      kneel: [[82,2,8,52], [12,-88,18,56]], lean: [[4,-11,-8,18], [9,-17,20,55]],
      recline: [[69,37,-33,-10], [77,12,4,55]],
    };
    function twoBone(id, name, root, target, hint, a, b, scale, bend, isLeg) {
      const raw = dist(root, target), max = a + b;
      if (raw > max * 1.28) anatomyAlerts.push(`rig "${id}" ${name} target exceeds anatomical reach (${Math.round(raw)}px vs max ${Math.round(max)}px); clamped to preserve limb proportions`);
      // A reachable pole can define both projected lengths. Otherwise use it only as a bend guide.
      const A = hint ? clamp(dist(root, hint), a * 0.64, a) : a * scale;
      const B = hint ? clamp(dist(hint, target), b * 0.64, b) : b * scale;
      const d = clamp(raw, Math.abs(A - B) + 0.0001, (A + B) * 0.99);
      const dir = unit(root, target), n = [dir[1], -dir[0]];
      const along = (A * A - B * B + d * d) / (2 * d), height = Math.sqrt(Math.max(0, A * A - along * along));
      const center = off(root, dir, along);
      let sign = bend;
      if (hint && !isLeg) sign = (hint[0] - center[0]) * n[0] + (hint[1] - center[1]) * n[1] < 0 ? -1 : 1;
      return [off(center, n, sign * height), off(root, dir, d)];
    }
    function solve(id, opts) {
      const o = { ...opts, ...(typeof opts.pose === 'object' ? opts.pose : {}) };
      const build = String(o.build ?? o.age ?? 'teen');
      const canon = clamp(Number(o.heads ?? (/^(child|kid)$/.test(build) ? 4.8 : /^(heroic|tall)$/.test(build) ? 6.8 : /^(adult)$/.test(build) ? 6.2 : 5.7)), 4.4, 8.2);
      const fullHeight = o.headHeight != null ? Number(o.headHeight) * canon : Number(o.fullHeight ?? o.height ?? 360);
      if (!(fullHeight > 0 && Number.isFinite(fullHeight))) throw new Error('rig height must be finite and positive');
      // Note: s.head already draws its own ~0.24*h neck rising above neckAt, so neckAt sits right at the collarbone notch!
      const h = fullHeight / canon, neckLen = h * 0.04, torsoLen = h * clamp(canon * 0.255, 1.32, 1.95);
      const legLen = Math.max(h * 1.65, fullHeight - h - neckLen - torsoLen);
      const thighLen = legLen * 0.505, shinLen = legLen * 0.495, upperArm = torsoLen * 0.60, foreArm = torsoLen * 0.54;
      const preset = String(o.preset ?? o.pose ?? (o.seat ? 'sit' : 'stand')).toLowerCase();
      const pose = ({ ride: 'straddle', jump: 'leap' })[preset] ?? preset;
      const yaw = clamp(Number(o.yaw ?? (o.facing < 0 ? -20 : 20)), -75, 75), facing = yaw >= 0 ? 1 : -1;
      // In 3D camera projection (|yaw| < 90°): anatomical right ('r') is on screen-left (-x), anatomical left ('l') is on screen-right (+x).
      // Turning right (yaw > 0) brings the right ('r') side closer to the viewer (near) and pushes the left ('l') side forward/away (far).
      const near = facing >= 0 ? 'r' : 'l', far = near === 'r' ? 'l' : 'r';
      const lean = rad(clamp(Number(o.lean ?? facing * ({ run: 16, leap: 14, crouch: 22, lean: 20, straddle: 12, recline: -47 }[pose] ?? 3)), -80, 80));
      const arch = Number(o.arch ?? -0.045) * h;
      const spine = t => [Math.sin(lean) * torsoLen * t + facing * arch * Math.sin(t * Math.PI), -Math.cos(lean) * torsoLen * t];
      const j = { pelvis: [0, 0], waist: spine(0.38), chest: spine(1) };
      j.neck = add(j.chest, Math.sin(lean * 0.5) * neckLen, -Math.cos(lean * 0.5) * neckLen);
      const headSpec = { _rigDegrees: true, age: build, pitch: o.pitch, tilt: o.tilt, ...o.head, neckAt: j.neck, height: h, yaw: o.head?.yaw ?? yaw };
      const frame = heads.headFrame(headSpec);
      j.head = [frame.cx, frame.cy];
      const hipTilt = rad(clamp(Number(o.hipTilt ?? facing * 3), -35, 35));
      const shoulderTilt = rad(clamp(Number(o.shoulderTilt ?? -hipTilt * 180 / Math.PI), -40, 40));
      const spread = Math.cos(rad(yaw)) * 0.64 + 0.36;
      const shHalf = /^(heroic|broad)$/.test(build) ? 0.54 : 0.43;
      const hipHalf = 0.27;
      const shoeDrop = h * 0.17;
      const steps = Object.hasOwn(gait, pose) ? gait[pose] : gait.stand;
      const bone = (root, angle, len, depth, direction) => add(root, Math.sin(rad(angle)) * len * depth * direction, Math.cos(rad(angle)) * len * depth);
      const legDirs = {};
      const projection = (side, limb) => {
        const key = side + (limb === 'leg' ? 'Leg' : 'Arm');
        const depth = o[key+'Depth'] ?? o[limb+'Depth'] ?? o.depth;
        const presetScale = limb === 'leg' && pose === 'straddle' ? (side === near ? 0.88 : 0.80) : 1;
        return clamp(Number(o[key+'Scale'] ?? o[limb+'Scale'] ?? o.foreshorten ?? (depth == null ? presetScale : Math.sqrt(Math.max(0,1-Number(depth)**2)))),0.64,1);
      };
      for (const side of ['l','r']) {
        const sg = side === 'l' ? 1 : -1, front = side === near;
        const [ha, ka, ua, fa] = steps[front ? 0 : 1];
        const legDir = (pose === 'straddle' && Math.abs(yaw) < 8) ? sg : facing;
        legDirs[side] = legDir;
        const depthShift = (pose === 'straddle' || pose === 'sit') ? (front ? -facing * h * 0.08 : facing * h * 0.14) : 0;
        const hip = j[side+'Hip'] = [sg * h * hipHalf * spread + depthShift, sg * h * hipHalf * Math.sin(hipTilt) + (front ? h * 0.03 : -h * 0.02)];
        const shoulder = j[side+'Shoulder'] = add(j.chest, sg * h * shHalf * spread, h * 0.10 + sg * h * shHalf * Math.sin(shoulderTilt));
        const legScale = projection(side, 'leg');
        const knee = bone(hip, ha, thighLen, legScale, legDir);
        j[side+'Ankle'] = bone(knee, ka, shinLen, legScale, legDir);
        // Resolve the planted preset before measuring its floor anchor (the IK straight-leg limit also applies here).
        const step = j[side+'Ankle'];
        j[side+'Ankle'] = off(hip, unit(hip,step), Math.min(dist(hip,step), legLen * legScale * 0.99));
        const armScale = projection(side, 'arm');
        const elbow = bone(shoulder, ua, upperArm, armScale, facing);
        // Widen resting arms slightly to clear the pelvis in frontal views.
        j[side+'Hand'] = add(bone(elbow, fa, foreArm, armScale, facing), sg * h * 0.05, 0);
        j[side+'Elbow'] = elbow;
      }
      const floor = [(j.lAnkle[0]+j.rAnkle[0])/2, Math.max(j.lAnkle[1],j.rAnkle[1])+shoeDrop];
      const moving = ['sit','straddle','leap','float','kneel','recline'].includes(pose);
      const anchors = [[o.pelvis ?? o.hips ?? o.seat,j.pelvis],[o.waist,j.waist],[o.chest,j.chest],[o.neckAt,j.neck],[o.headAt,j.head],[o.feet,floor],[o.at,moving ? j.pelvis : floor]];
      const [dest, src] = anchors.find(([p]) => Array.isArray(p)) ?? [[W * 0.5, H * 0.84],floor];
      const shift = delta(src,dest);
      for (const key of Object.keys(j)) j[key] = add(j[key], ...shift);
      for (const side of ['l','r']) {
        const knee = o[side+'Knee'], elbow = o[side+'Elbow'];
        const front = side === near, legDir = legDirs[side];
        const legScale = projection(side, 'leg');
        const ankle = o[side+'Ankle'] ?? (o[side+'Foot'] && add(o[side+'Foot'],0,-shoeDrop));
        const kneeBend = o[side+'KneeBend'];
        const presetShin = steps[front ? 0 : 1][1];
        const target = ankle ?? (knee ? bone(knee, presetShin, shinLen, legScale, legDir) : j[side+'Ankle']);
        const hint = knee ?? (Array.isArray(kneeBend) ? kneeBend : null);
        // Bend strength is a depth cue, not permission to reverse the hinge.
        const kScale = typeof kneeBend === 'number' ? clamp(legScale - 0.25 * Math.abs(kneeBend), 0.64, 1) : legScale;
        [j[side+'Knee'],j[side+'Ankle']] = twoBone(id,side+' leg',j[side+'Hip'],target,hint,thighLen,shinLen,kScale,legDir,true);
        j[side+'Foot'] = add(j[side+'Ankle'],0,shoeDrop);
        const armScale = projection(side, 'arm');
        const hand = o[side+'Hand'] ?? (elbow ? bone(elbow,steps[front ? 0 : 1][3],foreArm,armScale,facing) : j[side+'Hand']);
        const sh = j[side+'Shoulder'], up = o[side+'ElbowUp'] ?? o.elbowUp, sgSide = side === 'l' ? 1 : -1;
        const pole = elbow ?? (up ? add(sh,0,-upperArm*3) : o[side+'Hand'] ? add(sh,sgSide * h * 0.6,upperArm*2.2) : j[side+'Elbow']);
        const [mid,end] = twoBone(id,side+' arm',sh,hand,elbow,upperArm,foreArm,armScale,
          delta(sh,pole).reduce((v,n,i) => v+n*normal(sh,hand)[i],0) >= 0 ? 1 : -1,false);
        j[side+'Elbow'] = mid; j[side+'Hand'] = end;
      }
      const box = boxOf([...Object.values(j),add(j.head,0,-h * 0.51)], h * 0.24);
      return { id, opts, pose, yaw, facing, near, far, heads: canon, height: fullHeight, fullHeight, headHeight: h, headH: h,
        neckLen, torsoLen, legLen, thighLen, shinLen, upperArm, foreArm, handSize: h * 0.28, joints: j, box };
    }

    // Cross sections are measured perpendicular to the current bone, not the page.
    function limb(s, from, to, spec = {}) {
      const h = Number(spec.headHeight ?? dist(from,to)), n = normal(from,to);
      const profile = spec.profile ?? [[0,0.14],[0.28,0.18],[0.65,0.13],[1,0.08]];
      const side = k => profile.map(([t,r,offset=0]) => off(mix(from,to,t),n,h*(k*r+offset)));
      const a = side(-1), b = side(1), pts = heads.smoothClosedPts([...a,...b.reverse()],1);
      const color = spec.color ?? spec.skin ?? skinBase, shadow = spec.shadow ?? s.mix(color,'#735769',0.36);
      poly(s,pts,color,shadow);
      return { from, to, box: boxOf(pts) };
    }
    function shoe(s, ankle, spec = {}) {
      const h = Number(spec.headHeight ?? spec.size ?? 48), f = spec.facing < 0 ? -1 : 1;
      const ang = rad(clamp(Number(spec.angle ?? 0), -35, 45)), ca = Math.cos(ang), sa = Math.sin(ang);
      const kind = spec.kind ?? 'loafer', bare = kind === 'barefoot', boot = kind === 'boot', flat = kind === 'flat' || kind === 'maryjane';
      const Q = (x,y) => { const lx = x * h * f, ly = y * h; return add(ankle, lx * ca - ly * sa, lx * sa + ly * ca); };
      const upper = cfg(spec).color ?? (bare ? skinBase : '#57484c');
      const shadow = spec.shadow ?? s.mix(upper,'#202337',0.48), sole = spec.sole ?? (kind === 'sneaker' ? '#d5cfbf' : shadow);
      const ink = s.mix(shadow, '#1c1826', 0.52), inkW = Math.max(0.7, h * 0.014);
      const toe = Q(0.44,0.14), top = boot ? -0.44 : flat ? 0.025 : -0.07;
      if (spec.contact !== false) s.fill({ ellipse: [...Q(0.12,0.20),h*0.32,h*0.042,ang*180/Math.PI] }, { color: '#38323d', opacity: 0.22, softEdge: h*0.025 });
      if (!bare) poly(s,[Q(-0.15,0.10),Q(-0.015,0.13),Q(-0.035,0.20),Q(-0.15,0.19)],sole,shadow,ink,inkW*0.85);
      const body = heads.smoothClosedPts([Q(-0.15,top),Q(0.09,top),Q(0.12,0.013),Q(0.21,0.069),Q(0.36,0.069),Q(0.44,0.104),toe,Q(0.30,0.165),Q(0.02,0.14),Q(-0.14,0.14)],1);
      poly(s,body,upper,shadow,ink,inkW);
      if (!bare) {
        poly(s,[Q(-0.15,0.12),Q(0.09,0.135),Q(0.31,0.15),toe,Q(0.42,0.18),Q(0.27,0.20),Q(0.06,0.165),Q(-0.15,0.153)],sole);
        // Back rim and front lip leave the ankle visible, rather than capping it with a black disc.
        line(s,[Q(-0.14,top),Q(-0.07,top+0.04),Q(0.045,top+0.032),Q(0.09,top)],shadow,h*0.031);
        line(s,[Q(0.09,0.073),Q(0.21,0.043),Q(0.33,0.085)],s.mix(upper,'#e6c8b3',0.36),h*0.017);
        if (kind === 'sneaker') {
          poly(s,[Q(0.015,-0.076),Q(0.106,-0.082),Q(0.23,0.064),Q(0.12,0.072)],shadow);
          for (let i=0;i<3;i++) line(s,[Q(0.043+i*0.031,-0.044+i*0.039),Q(0.12+i*0.032,-0.05+i*0.037)],sole,h*0.018);
        } else if (kind === 'loafer' || kind === 'maryjane') {
          const x = flat ? -0.025 : 0.095;
          poly(s,[Q(x,-0.014),Q(x+0.064,-0.028),Q(x+0.112,0.060),Q(x+0.054,0.08)],shadow);
          line(s,[Q(x+0.061,0.037),Q(x+0.086,0.031)],'#cba47c',h*0.021);
        }
      } else line(s,[Q(0.26,0.079),Q(0.33,0.11)],shadow,h*0.011);
      return { ankle, toe, box: boxOf(body,h*0.07) };
    }
    function skirt(s, spec = {}) {
      const h = Number(spec.headHeight ?? spec.size ?? 48), center = spec.pelvis ?? spec.at ?? [W/2,H/2];
      const left = spec.lHip ?? add(center,-h*0.28,0), right = spec.rHip ?? add(center,h*0.28,0);
      const loHip = left[0] <= right[0] ? left : right, hiHip = left[0] <= right[0] ? right : left;
      const kind = spec.kind ?? 'pleated', c = spec.color ?? '#56627d', sh = spec.shadow ?? s.mix(c,'#29283e',0.46), deep = s.mix(sh,'#141529',0.54);
      const waist = spec.waist ?? add(center,0,-0.34*h), wind = clamp(Number(spec.wind ?? 0),-2,2)*h*0.32;
      const thigh = side => mix(side === 'l' ? left : right, spec[side+'Knee'] ?? add(center,(side === 'l' ? 0.45 : -0.45)*h,h*1.5), 0.52);
      const tL = thigh('l'), tR = thigh('r');
      const minThighX = Math.min(tL[0], tR[0]), maxThighX = Math.max(tL[0], tR[0]);
      if (kind === 'shorts') {
        const lt = thigh('l'), rt = thigh('r');
        const lOuter=add(lt,-h*0.18,0), lInner=add(lt,h*0.16,h*0.05);
        const rOuter=add(rt,h*0.18,0), rInner=add(rt,-h*0.16,h*0.05);
        const crotch=add(center,0,h*0.24), wl=add(waist,-h*0.32,0), wr=add(waist,h*0.32,0);
        const mask=[wl,wr,rOuter,rInner,crotch,lInner,lOuter];
        poly(s,mask.map((p,i)=>i>1 ? add(p,0,h*0.046) : p),deep);
        poly(s,mask,c,sh);
        poly(s,[wl,wr,add(wr,0,h*0.09),add(wl,0,h*0.09)],sh);
        return {mask,waist,pelvis:center,box:boxOf(mask)};
      }
      const length = Number(spec.length ?? (kind === 'long' ? 1.72 : 0.78))*h;
      const hemLeftX = Math.min(loHip[0] - h*0.24, minThighX - h*0.18) + wind;
      const hemRightX = Math.max(hiHip[0] + h*0.24, maxThighX + h*0.18) + wind;
      const thighAvgY = (tL[1] + tR[1]) * 0.5;
      const baseHemY = Math.max(center[1] + length * 0.76, Math.min(center[1] + length * 1.12, thighAvgY + h * 0.28));
      const waistLeftX = Math.min(waist[0] - h * 0.32, loHip[0] - h * 0.19);
      const waistRightX = Math.max(waist[0] + h * 0.32, hiHip[0] + h * 0.19);
      const edge = (u,t) => {
        const top = mix(loHip, hiHip, u), tilt = (top[1] - center[1]) * 0.65;
        const x0 = waistLeftX + (waistRightX - waistLeftX) * u;
        const x1 = hemLeftX + (hemRightX - hemLeftX) * u;
        const y1 = baseHemY + tilt + h * 0.08 * Math.sin(u * Math.PI);
        return [x0 + (x1 - x0) * t, (waist[1] + tilt) * (1 - t) + y1 * t];
      };
      const n = kind === 'flared' ? 6 : 9;
      const hem = [], panels = [];
      for (let i=0;i<n;i++) {
        const a=i/n, b=(i+1)/n, notch=0.97;
        const p=[edge(a,0.12),edge(b,0.12),edge(b,notch),edge(b-0.032,1.01),edge(a,1)];
        panels.push(p); hem.push(p[4],p[3],p[2]);
      }
      const mask = [edge(0,0),edge(1,0),...hem.slice().reverse()];
      const ink = s.mix(deep, '#141526', 0.5), inkW = Math.max(0.75, h * 0.014);
      const liningPts = [edge(0,0.08),edge(1,0.08),edge(1,1.02),edge(0.72,1.07),edge(0.28,1.07),edge(0,1.02)];
      if (spec.part !== 'front') poly(s, liningPts, deep, deep, ink, inkW * 0.8);
      if (spec.part === 'lining') return { mask, waist, pelvis: center, box: boxOf(liningPts) };
      for (let i=0;i<n;i++) {
        const a=i/n,b=(i+1)/n,p=panels[i];
        poly(s,p,i%2 ? s.mix(c,sh,0.13) : c,sh,ink,inkW*0.9);
        poly(s,[edge(b,0.16),p[2],p[3],edge(b-0.048,0.82)],sh);
        poly(s,[edge(b,0.56),p[2],edge(b-0.019,0.997)],deep);
        if (spec.trim) line(s,[edge(a,0.94),edge(b-0.028,0.95),edge(b,0.93)],spec.trim,h*0.022);
      }
      poly(s,[edge(0,0),edge(1,0),edge(1,0.15),edge(0.5,0.17),edge(0,0.15)],s.mix(c,sh,0.20),sh,ink,inkW);
      return { mask, waist, pelvis:center, box: boxOf(mask) };
    }

    function controller(s,state) {
      const { opts, joints:j, headHeight:h, facing:f, far, near } = state;
      const r = { ...state,...j, headCenter:j.head, head:{center:j.head,height:h}, hip:j.pelvis, hands:{ l:j.lHand,r:j.rHand } };
      r.feet = Object.assign([(j.lFoot[0]+j.rFoot[0])/2,Math.max(j.lFoot[1],j.rFoot[1])],{l:j.lFoot,r:j.rFoot});
      const whichSide = w => w === 'far' ? far : w === 'near' ? near : /^l/i.test(w) ? 'l' : 'r';
      const skin = opts.skin ?? opts.head?.skin ?? skinBase;
      const solid = (nodes,color,shadow,light) => s.sculpt({ parts:[{tube:nodes}],color, shadow, light: light ?? opts.light ?? -55,
        ink:{color:s.mix(shadow,'#37303a',0.43),width:Math.max(0.65,h*0.014),colorTrace:0.75} });
      r.drawShoe = (w,spec={}) => shoe(s,j[whichSide(w)+'Ankle'],{headHeight:h,facing:f,...cfg(spec)});
      r.drawLeg = (w,spec={}) => {
        const side=whichSide(w), hip=j[side+'Hip'], kn=j[side+'Knee'], ank=j[side+'Ankle'];
        const pants=spec.pants ?? spec.tights, darken=c => side===far ? s.mix(c,'#545c73',0.15) : c;
        const c=darken(pants ? cfg(pants).color ?? clothBase : spec.skin ?? skin), sh=spec.shadow ?? s.mix(c,pants ? '#252c48' : '#de9888', pants ? 0.44 : 0.28);
        const calf=add(mix(kn,ank,0.34),-f*h*0.036,0), n=normal(kn,ank);
        const node=(p,k)=>[...p,k*h];
        const hipStart = spec._underSkirt ? mix(hip, kn, 0.12) : hip;
        const hipR = spec._underSkirt ? 0.168 : 0.195;
        solid([node(hipStart,hipR),node(mix(hip,kn,0.34),0.186),node(mix(hip,kn,0.76),0.138),node(kn,0.120),node(calf,0.140),node(mix(kn,ank,0.80),0.086),node(ank,pants && !spec.tights ? 0.104 : 0.074)],c,sh);
        const ridge=off(kn,n,0.075*h*f);
        poly(s,heads.smoothClosedPts([off(ridge,n,-0.08*h*f),add(ridge,0,-h*0.08),off(ridge,n,0.03*h*f),add(ridge,0,h*0.06)],1),pants ? sh : s.mix(c,'#e89c8e',0.38),c);
        if (spec.socks) {
          const sc=cfg(spec.socks), base=darken(sc.color ?? '#e7e1db'), shade=s.mix(base,'#657286',0.32), sInk=s.mix(shade,'#232436',0.48);
          const ht=sc.height==='knee' ? 0.90 : Number(sc.height ?? 0.75), top=1-clamp(Number.isFinite(ht) ? ht : 0.75,0.12,0.96);
          const cuffAt=t=>t<0.34 ? mix(kn,calf,t/0.34) : mix(calf,ank,(t-0.34)/0.66);
          const width=t=>h*(t<0.34 ? 0.126+0.020*t/0.34 : 0.146-0.068*Math.min(1,(t-0.34)/0.66));
          const cuff=(t,k=1)=>{ const p=cuffAt(t),d=width(t)*k;return [off(p,n,-d),off(p,unit(kn,ank),d*0.32),off(p,n,d)]; };
          const ts=[top,...[0.34,0.64,0.86].filter(v=>v>top),1.05];
          poly(s,[...ts.map(t=>cuff(t)[0]),...ts.slice().reverse().map(t=>cuff(t)[2]),cuff(top)[1]],base,shade,sInk,Math.max(0.65,h*0.012));
          line(s,cuff(top),sc.trim ?? shade,h*0.032);
          const stripes=Array.isArray(sc.stripes) ? sc.stripes : Array.from({length:clamp(Math.floor(Number(sc.stripes===true ? 2 : sc.stripes)||0),0,8)},()=>sc.trim ?? shade);
          stripes.slice(0,8).forEach((stripe,i)=>line(s,cuff(top+(1-top)*(i+1)*0.065),cfg(stripe).color ?? shade,h*0.024));
        }
        if (spec.shoe!==false) {
          const shSpec = cfg(spec.shoe);
          const air = ['straddle','leap','float','sit','recline'].includes(state.pose);
          const dx = (ank[0]-kn[0])*f, dy = ank[1]-kn[1];
          const shinDeg = Math.atan2(dx, Math.max(1, dy)) * 180 / Math.PI;
          const horizShin = !air && dx < -h * 0.45 && Math.abs(dy) < h * 0.45;
          const autoAng = horizShin ? 42 * f : air ? clamp(shinDeg * -0.22 + (['straddle','leap','float'].includes(state.pose) ? 16 : 6), -16, 30) * f : 0;
          r.drawShoe(side, { contact: !air, angle: shSpec.angle ?? autoAng, ...shSpec });
        }
        return ank;
      };
      r.drawSkirt = (spec={}) => skirt(s,{...j,headHeight:h,wind:opts.wind,...cfg(spec)});
      r.drawTorso = (spec={}) => {
        const kind=spec.kind ?? 'cardigan', c=spec.color ?? clothBase, sh=spec.shadow ?? s.mix(c,'#343047',0.48);
        const ink=s.mix(sh,'#231f33',0.52), inkW=Math.max(0.75,h*0.015);
        const chest=j.chest, waist=j.waist, hip=j.pelvis;
        const axis=unit(chest,hip), n=normal(chest,hip), Q=(p,x,y)=>off(off(p,n,h*x),axis,h*y);
        const lSh = j.lShoulder[0] <= j.rShoulder[0] ? j.lShoulder : j.rShoulder;
        const rSh = j.lShoulder[0] <= j.rShoulder[0] ? j.rShoulder : j.lShoulder;
        const sw=Math.max(0.28, dist(lSh,rSh)/h/2), ww=sw*(kind==='bodice'?0.64:0.78), len=({coat:0.58,tunic:0.34,bodice:-0.08}[kind] ?? 0.08);
        const hem=Q(hip,0,len), pl=Q(chest,f*0.06,0.44), bot=Q(hem,f*0.045,-0.015);
        // Smooth sloping shoulders without upward Catmull-Rom puff overshoot!
        const silhouette=[
          Q(chest,-0.16,-0.02), mix(Q(chest,-0.16,-0.01), lSh, 0.62), lSh, Q(lSh, 0.01, 0.22),
          Q(waist,-ww,0), Q(hem,-sw*0.92,0), Q(hem,0,0.05), Q(hem,sw*0.92,0), Q(waist,ww,0),
          Q(rSh, -0.01, 0.22), rSh, mix(Q(chest,0.16,-0.01), rSh, 0.62), Q(chest,0.16,-0.02)
        ];
        poly(s,heads.smoothClosedPts(silhouette,1),c,sh,ink,inkW);
        poly(s,[lSh,Q(lSh,0.04,0.28),Q(waist,-ww*0.42,-0.04),Q(hem,-sw*0.52,0),Q(hem,-sw*0.86,-0.01),Q(waist,-ww,0)],s.mix(c,sh,0.58));
        const flesh=spec.skin ?? skin;
        poly(s,[Q(chest,-0.15,-0.16),Q(chest,0.15,-0.16),Q(chest,0.23,0.04),Q(chest,0,0.22),Q(chest,-0.23,0.04)],flesh,s.mix(flesh,'#cf9084',0.32));
        for (const k of [-1,1]) line(s,[Q(chest,k*0.20,0.045),Q(chest,k*0.10,0.072),Q(chest,k*0.04,0.11)],s.mix(flesh,'#b87c74',0.42),h*0.013);
        const inner=cfg(spec.inner).color ?? '#ede9dc';
        if (spec.inner || spec.open || kind==='cardigan' || kind==='blazer') poly(s,[Q(chest,-0.22,0.04),Q(chest,0,0.15),Q(chest,0.22,0.04),pl],inner,s.mix(inner,'#b1a6b0',0.28));
        if (!['tshirt','bodice','sweater'].includes(kind)) {
          const mid=Q(waist,f*0.07,0);
          line(s,[pl,mid,bot],sh,h*0.024);
          for (const t of [0.16,0.48,0.80]) s.fill({circle:[...Q(mix(pl,bot,t),0.036,0),h*0.020]}, {color:spec.buttons ?? '#c8b99c'});
        }
        if (spec.collar===false) return;
        const co=typeof spec.collar==='string' ? {kind:spec.collar} : spec.collar ?? {};
        const collar=co.kind ?? ({sailor:'sailor',blazer:'lapel',coat:'standing',blouse:'peterpan'}[kind]);
        if (!collar) return;
        const cc=co.color ?? (collar==='sailor' ? '#3c4c69' : collar==='peterpan' ? inner : c), cs=s.mix(cc,'#454254',0.35), cInk=s.mix(cs,'#18182b',0.55);
        for (const k of [-1,1]) {
          const a=Q(chest,k*0.16,-0.02), shoulder=k<0 ? lSh : rSh;
          if (collar==='sailor') {
            const b=mix(a,shoulder,0.88), e=Q(chest,k*0.36,0.24);
            poly(s,[a,b,e,pl],cc,cs,cInk,inkW*0.85);
            for (const t of [0.17,0.32]) line(s,[mix(b,a,t),mix(e,a,t),mix(pl,a,t)],co.trim ?? '#e6e2d5',h*0.016);
          } else if (collar==='standing' || collar==='scarf') poly(s,[Q(chest,k*0.16,-0.05),a,Q(chest,k*0.26,0.07),Q(chest,0,0.18),Q(chest,0,0.03)],cc,cs,cInk,inkW*0.85);
          else {
            const contour=[a,Q(chest,k*0.38,0.04),Q(chest,k*0.28,0.13),Q(chest,k*0.33,0.19),collar==='peterpan'?Q(chest,k*0.09,0.26):pl];
            poly(s,collar==='peterpan' ? heads.smoothClosedPts(contour,2) : contour,cc,cs,cInk,inkW*0.85);
          }
        }
        if (collar==='sailor' || collar==='scarf') {
          const knot=collar==='scarf' ? Q(chest,-0.06,0.11):pl;
          const tieC=co.tie ?? '#ab5560', tieS=s.mix(tieC,'#33101a',0.48);
          for (const k of [-1,1]) poly(s,[knot,Q(knot,k*0.08,0.04),Q(knot,k*0.13,0.29),Q(knot,k*0.04,0.23)],tieC,tieS,s.mix(tieS,'#1c080e',0.5),inkW*0.75);
        }
      };
      r.drawArm = (w,spec={}) => {
        const side=whichSide(w), shoulder=add(j[side+'Shoulder'],0,h*0.048),el=j[side+'Elbow'],wr=j[side+'Hand'];
        const sleeve=spec.sleeve && cfg(spec.sleeve), c=sleeve ? sleeve.color ?? clothBase : spec.skin ?? skin;
        const shadow=sleeve?.shadow ?? s.mix(c,sleeve ? '#3b3548' : '#de9888', sleeve ? 0.43 : 0.28);
        const k=sleeve ? clamp(Number(sleeve.loose ?? 1),0.85,1.6):1, node=(p,width)=>[...p,width*h*k];
        const wrist=sleeve ? mix(el,wr,0.89):wr;
        solid([node(shoulder,0.106),node(mix(shoulder,el,0.34),sleeve ? 0.132:0.114),node(el,sleeve ? 0.120:0.082),node(add(mix(el,wrist,0.34),0,sleeve ? h*0.038*k:0),sleeve ? 0.132:0.094),node(wrist,sleeve ? 0.115:0.060)],c,shadow);
        const d=unit(el,wr),n=normal(el,wr),angle=Math.atan2(d[1],d[0]);
        if (sleeve) {
          for (const t of [0.06,0.18]) line(s,[off(mix(el,wr,t),n,h*0.10),off(mix(el,wr,t+0.09),n,h*0.02),off(mix(el,wr,t+0.10),n,-h*0.03)],shadow,h*0.020);
          const cuff=cfg(sleeve.cuff).color ?? shadow;
          s.fill({ellipse:[...wrist,h*0.055,h*0.125*k,angle*180/Math.PI]},{color:cuff});
          s.fill({ellipse:[...off(wrist,d,h*0.014),h*0.030,h*0.094*k,angle*180/Math.PI]},{color:s.mix(cuff,'#202233',0.62)});
          limb(s,wrist,wr,{headHeight:h,skin:spec.skin ?? skin,profile:[[0,0.058],[0.5,0.062],[1,0.058]]});
        }
        if (spec.hand!==false) return s.hand({skin:spec.skin ?? skin,...cfg(spec.hand),at:wr,angle:angle*180/Math.PI,size:h*0.28,side:side==='l'?'left':'right',pose:spec.handPose ?? spec.hand?.pose ?? 'grip'});
      };
      r.drawHead = (spec={}) => (r.head=s.head({_rigDegrees:true,id:state.id,age:opts.build ?? opts.age,skin,hair:opts.hair,eyes:opts.eyes,pitch:opts.pitch,tilt:opts.tilt,neckAt:j.neck,height:h,yaw:r.yaw,...opts.head,...spec}));
      const clothes = spec => {
        const o={...opts,...spec}, outfit=o.outfit ?? {};
        const kind=['cardigan','blazer','sailor','blouse','sweater','coat','bodice','tshirt','tunic'].find(k=>outfit[k]);
        const torso={kind:kind ?? outfit.kind,color:o.color,collar:outfit.collar,...cfg(outfit[kind]),...cfg(outfit.top),...cfg(o.torso)};
        const sk=o.skirt ?? outfit.skirt ?? (outfit.shorts && {kind:'shorts',...cfg(outfit.shorts)});
        const leg={pants:outfit.pants ?? o.pants,tights:outfit.tights ?? o.tights,socks:outfit.socks ?? o.socks,shoe:o.shoe ?? outfit.shoes ?? (outfit.boots ? {kind:'boot',...cfg(outfit.boots)} : outfit.sneakers ? {kind:'sneaker',...cfg(outfit.sneakers)} : undefined),...cfg(o.leg)};
        const arm={sleeve:o.sleeve ?? outfit.sleeve ?? (torso.kind==='bodice' || torso.kind==='tshirt' ? false : {color:torso.color}),...cfg(o.arm)};
        return {o,sk,torso,leg,arm};
      };
      const armSpec=(o,arm,side,w)=>({...arm,handPose:o[side+'HandPose'] ?? arm.handPose,...cfg(o[w+'Arm']),...cfg(o[side+'Arm'])});
      r.drawFar = (spec={}) => {
        const {o,sk,leg,arm}=clothes(spec);
        const hasSkirt = Boolean(sk && cfg(sk).kind !== 'shorts');
        if (o.head && (o.splitHair || o.head.splitHair)) r.drawHead({...o.head,part:'back'});
        if (hasSkirt) r.drawSkirt({...cfg(sk), part: 'lining'});
        r.drawLeg(far,{...leg,_underSkirt:hasSkirt,...cfg(o.farLeg),...cfg(o[far+'Leg'])});
        r.drawArm(far,armSpec(o,arm,far,'far'));
        return r;
      };
      r.drawNear = (spec={}) => {
        const {o,sk,torso,leg,arm}=clothes(spec);
        const hasSkirt = Boolean(sk && cfg(sk).kind !== 'shorts');
        if (hasSkirt) r.drawSkirt({...cfg(sk), part: 'lining'});
        const nearLeg={...leg,_underSkirt:hasSkirt,...cfg(o.nearLeg),...cfg(o[near+'Leg'])};
        r.drawLeg(near,nearLeg);
        if (sk) r.drawSkirt({...cfg(sk), part: 'front'});
        r.drawTorso(torso);
        if (o.head!==false) r.drawHead({...o.head,part:o.splitHair || o.head?.splitHair ? 'front':'all'});
        r.drawArm(near,armSpec(o,arm,near,'near'));
        return r;
      };
      r.drawAll = (spec={}) => {r.drawFar(spec); return r.drawNear(spec);};
      return r;
    }
    function rig(s,idOrOpts={},maybeOpts) {
      const patch = typeof idOrOpts==='string' ? maybeOpts : idOrOpts;
      const id = String(typeof idOrOpts==='string' ? idOrOpts : idOrOpts.id ?? 'rig');
      let state=rigStore.get(id);
      if (!state || patch && Object.keys(patch).some(k=>k!=='id')) {
        // Snapshot data before exposing the result: scripts cannot mutate earlier layers through a controller.
        const opts=JSON.parse(JSON.stringify({...state?.opts,...patch}));
        state=solve(id,opts); rigStore.set(id,state);
      }
      return controller(s,structuredClone(state));
    }
    return {rig,limb,shoe,skirt};
  }
