import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { BrowserSession, findBrowser } from '../src/tools/browser';
import { loadPaintEngine } from '../src/tools/paint-engine';

const exe = findBrowser();
describe.runIf(!!exe)('v34 public PaintStudio', () => {
  let session: BrowserSession;
  beforeAll(async () => {
    session = new BrowserSession(exe!, false);
    await session.start();
  }, 60_000);
  afterAll(() => session?.close());

  async function probe<T>(body: string): Promise<T> {
    const result = await session.paint(`<script>${loadPaintEngine()}</script>`, {
      width: 96, height: 80, skipShot: true,
      probe: `(() => {
        function surface(width = 96, height = 80) {
          const c = document.createElement('canvas'); c.width = width; c.height = height;
          const s = window.PaintStudio(c, {seed: 23});
          const pixels = () => { s.flush(); return c.getContext('2d').getImageData(0,0,width,height).data; };
          return {s, pixels};
        }
        const box = (x,y,w,h) => [[x,y],[x+w,y],[x+w,y+h],[x,y+h]];
        const lamp = {azimuth:'left', altitude:38, key:{color:'#ffffff',intensity:1},
          bounce:0, rim:{color:'#ffffff',intensity:0,power:2}, ao:0, aoRadius:10, shadow:0, sss:0, specular:0};
        try { return {value:(() => { ${body} })()}; }
        catch (error) { return {failure:String(error.stack ?? error)}; }
      })()`,
    });
    const data = result.probe as { value: T; failure?: string };
    if (data.failure) throw new Error(data.failure);
    return data.value;
  }

  it('exposes all six relief fields at independently rounded dimensions', async () => {
    expect(await probe<boolean>(`
      const {s}=surface(97,83); const r=s.relief; r.init({scale:.6});
      return ['nx','ny','nz','depth','roughness','coverage'].every(k=>
        r[k] instanceof Float32Array && r[k].length===Math.round(97*.6)*Math.round(83*.6));
    `)).toBe(true);
  });

  it('registers depth, roughness and opposing normals for domes and tapered tubes; bump changes a local normal', async () => {
    const r = await probe<number[]>(`
      const {s}=surface(); const f=s.relief; f.init({scale:1});
      f.dome(24,21,14,12,{roughness:.3});
      f.tube([{p:[12,57],n:[0,1],r:4,z:0},{p:[84,57],n:[0,1],r:12,z:.4}]);
      const at=(k,x,y)=>f[k][y*96+x]; const i=21*96+24, nx=f.nx[i];
      f.bump(24,21,.6,-.3,1);
      return [at('nx',14,21),at('nx',34,21),at('depth',23,20)-at('depth',36,20),at('roughness',23,20),
        at('ny',75,51),at('ny',75,63),at('depth',75,57)-at('depth',16,57),f.nx[i]-nx,
        Math.hypot(f.nx[i],f.ny[i],f.nz[i]),at('coverage',3,3)];
    `);
    expect(r[0]).toBeLessThan(-.2); expect(r[1]).toBeGreaterThan(.2);
    expect(r[2]).toBeGreaterThan(0); expect(r[3]).toBeCloseTo(.3);
    expect(r[4]).toBeLessThan(-.2); expect(r[5]).toBeGreaterThan(.2);
    expect(r[6]).toBeGreaterThan(0); expect(r[7]).toBeGreaterThan(.1);
    expect(r[8]).toBeCloseTo(1, 2); expect(r[9]).toBe(0);
  });

  it('allocates lazily, depth-tests overlaps and restores the channel defaults on clear', async () => {
    const r = await probe<boolean[]>(`
      const {s}=surface(95,79), f=s.relief, lazy=!f.coverage;
      f.dome(48,38,22,21,{z:.5,roughness:.1}); const i=19*f.rw+24, old=f.depth[i];
      f.poly(box(1,1,92,76),{z:-.5,inflate:0,roughness:.9});
      const kept=f.depth[i]===old && f.roughness[i]<.11;
      f.clear();
      const empty=f.coverage.every((c,i)=>c===0 && f.depth[i]===-Infinity && f.nx[i]===0 &&
        f.ny[i]===0 && f.nz[i]===1 && Math.abs(f.roughness[i]-.65)<1e-6);
      return [lazy,f.rw===48 && f.rh===40,kept,empty];
    `);
    expect(r).toEqual([true,true,true,true]);
  });

  it('marches shadows toward the emitter and gives a smooth surface a brighter specular highlight', async () => {
    const r = await probe<number[]>(`
      const {s,pixels}=surface(), f=s.relief, g=s.ctx; f.init({scale:1});
      f.poly(box(2,2,92,76),{z:0,inflate:0}); f.poly(box(41,10,9,60),{z:.9,inflate:0});
      function shade(opts){g.fillStyle='#666';g.fillRect(0,0,96,80);s.light3d({...lamp,key:0,...opts});return pixels()}
      const west=shade({azimuth:'left',shadow:.8}),east=shade({azimuth:'right',shadow:.8}),i=(40*96+54)*4;
      function highlight(roughness){f.clear();f.dome(48.5,40.5,30,26,{roughness});return shade({azimuth:0,altitude:88,specular:.9})[(40*96+48)*4]}
      return [west[i],east[i],highlight(0),highlight(1)];
    `);
    expect(r[0]).toBeLessThan(r[1]-20); expect(r[2]).toBeGreaterThan(r[3]+30);
  });

  it.each(['volumes','sweep','drape'])('%s automatically populates its own relief on a fresh surface', async primitive => {
    const count = await probe<number>(`
      const {s}=surface();
      switch(${JSON.stringify(primitive)}) {
        case 'volumes': s.mannequin({feet:[48,75],height:64}).volumes();break;
        case 'sweep': s.sweep([[15,40],[80,40]],[9,5],{limb:'forearm'});break;
        case 'drape': s.drape({top:[[14,12],[80,12]],length:50});break;
      }
      const f=s.relief;return f.coverage.reduce((n,v,i)=>n+(v>0 && Number.isFinite(f.depth[i])),0);
    `);
    expect(count).toBeGreaterThan(8);
  });

  it('passes positional fill inflate and z to the relief without filling a concave notch', async () => {
    const r = await probe<number[][]>(`
      function draw(z,inflate) {
        const {s,pixels}=surface(); const f=s.relief; f.init({scale:1});
        s.fill([[8,8],[80,8],[80,36],[45,36],[45,69],[8,69]],'#904020',{inflate,z});
        const d=pixels(), i=35*96+24;
        return [f.depth[i],f.coverage[i],f.coverage[53*96+65],d[i*4]-d[i*4+2],d[(53*96+65)*4+3]];
      } return [draw(0,.3),draw(.6,.3),draw(.6,.6)];
    `);
    for (const a of r) {
      expect(a[1]).toBeGreaterThan(0); expect(a[2]).toBe(0);
      expect(a[3]).toBeGreaterThan(40); expect(a[4]).toBe(0);
    }
    expect(r[1][0]).toBeGreaterThan(r[0][0]+.3);
    expect(r[2][0]).toBeGreaterThan(r[1][0]);
  });

  it('lights the left bank using the populated field even with a different lighting scale; preserves alpha and dark ink', async () => {
    const r = await probe<{ same:boolean; left:number; right:number; ink:number; alpha:boolean }>(`
      const {s,pixels}=surface(); const g=s.ctx, f=s.relief; f.init({scale:1}); f.dome(48,40,30,28);
      g.fillStyle='rgba(105,105,105,.8)'; g.fillRect(3,3,90,74);
      g.fillStyle='#080808'; g.fillRect(23,36,4,8);
      const fields=['nx','ny','nz','depth','roughness','coverage'], before=fields.map(k=>f[k]), a=pixels();
      s.light3d({...lamp,scale:.35,bounce:.12,rim:{color:'#ffffdd',intensity:.2,power:2},
        ao:.2,shadow:.2,sss:.12,specular:.16}); const b=pixels();
      const sample=x=>b[(40*96+x)*4];
      return {same:fields.every((k,i)=>before[i]===f[k]),left:sample(30),right:sample(66),ink:sample(25),
        alpha:a.every((v,i)=>i%4!==3 || b[i]===v)};
    `);
    expect(r.same && r.alpha).toBe(true); expect(r.left).toBeGreaterThan(r.right+12);
    expect(r.ink).toBeLessThan(35);
  });

  it('ambient occlusion darkens the lower poly near a z=.7 step, not its remote flat interior', async () => {
    const [off,on] = await probe<number[][]>(`
      function draw(ao) {
        const {s,pixels}=surface(); s.ctx.fillStyle='#888'; s.ctx.fillRect(0,0,96,80);
        s.relief.init({scale:1}); s.relief.poly(box(4,8,42,64),{z:.7,inflate:0});
        s.relief.poly(box(46,8,46,64),{z:0,inflate:0});
        s.light3d({...lamp,ao,aoRadius:12}); const d=pixels(); return [47,78].map(x=>d[(40*96+x)*4]);
      } return [draw(0),draw(1)];
    `);
    expect(off[0]-on[0]).toBeGreaterThan(5); expect(on[1]-on[0]).toBeGreaterThan(5);
    expect(Math.abs(off[1]-on[1])).toBeLessThan(3);
  });

  it('rim light boosts the dome silhouette more than its center', async () => {
    const [off,on] = await probe<number[][]>(`
      function draw(intensity) {
        const {s,pixels}=surface(); s.ctx.fillStyle='#545454'; s.ctx.fillRect(0,0,96,80);
        s.relief.init({scale:1}); s.relief.dome(48.5,40.5,29,27);
        s.light3d({...lamp,rim:{color:'#ffffff',intensity,power:2}}); const d=pixels();
        return [20,48,76].map(x=>d[(40*96+x)*4]);
      } return [draw(0),draw(1)];
    `);
    expect(Math.max(on[0]-off[0],on[2]-off[2])).toBeGreaterThan(8+on[1]-off[1]);
  });

  it.each(['shin','forearm'])('%s: [r0,r1] tapers and chirality mirrors the asymmetric banks', async limb => {
    const [a,b] = await probe<number[][][]>(`
      function draw(chirality) {
        const {s,pixels}=surface(180,100); s.relief.init({scale:1});
        s.sweep([[20,50],[160,50]],[21,7],{limb:${JSON.stringify(limb)},chirality,medium:'flat'});
        if(!s.relief.coverage[50*180+90]) throw new Error('sweep did not register relief');
        const d=pixels(); return [40,57,76,97,127,149].map(x=>{
          let hi=0,lo=0; for(let y=0;y<100;y++) if(d[(y*180+x)*4+3]>127) y<50?hi++:lo++;
          return [hi,lo];
        });
      } return [draw(1),draw(-1)];
    `);
    const asym = a.map(([hi,lo])=>hi-lo);
    expect(Math.max(...asym.map(Math.abs))).toBeGreaterThanOrEqual(2);
    expect(a[0][0]+a[0][1]).toBeGreaterThan(1.4*(a.at(-1)![0]+a.at(-1)![1]));
    a.forEach(([hi,lo],i) => {
      expect(Math.abs(hi-b[i][1])).toBeLessThanOrEqual(1);
      expect(Math.abs(lo-b[i][0])).toBeLessThanOrEqual(1);
    });
  });

  it('carries normalized joint depth down a sweep with independently specified bank radii', async () => {
    const r = await probe<number[]>(`
      const {s}=surface(100,80); s.relief.init({scale:1});
      const g=s.sweep([[10,40,-.4],[90,40,.8]],8,{cap:'flat',profile:[[0,10,4],[1,10,4]]});
      const f=s.relief, row=43*100, expected=(x)=>-.4+1.2*(x+.5-10)/80;
      const d0=f.depth[row+20]-expected(20),d1=f.depth[row+79]-expected(79);
      return [Math.min(...g.outline.map(p=>p[1])),Math.max(...g.outline.map(p=>p[1])),d0,d1];
    `);
    expect(r[0]).toBeCloseTo(36); expect(r[1]).toBeCloseTo(50);
    expect(r[2]).toBeGreaterThan(.2); expect(r[2]).toBeCloseTo(r[3],3);
  });

  it('default mannequin volumes change the silhouette versus anatomical:false without moving joints', async () => {
    const r = await probe<{ changed:number; registered:number; stable:boolean }>(`
      function draw(opts) {
        const {s,pixels}=surface(210,260); const m=s.mannequin({feet:[105,248],height:228,heads:5.5,yaw:18});
        const before=JSON.stringify(m.joints); s.relief.init({scale:1}); m.volumes({medium:'flat',...opts});
        const d=pixels(); return {d,stable:before===JSON.stringify(m.joints),
          registered:s.relief.coverage.reduce((n,v,i)=>n+(v>0 && d[4*i+3]>128),0)};
      } const a=draw({}), b=draw({anatomical:false});
      return {registered:a.registered,stable:a.stable && b.stable,changed:a.d.reduce((n,v,i)=>n+(i%4===3 && Math.abs(v-b.d[i])>64),0)};
    `);
    expect(r.stable).toBe(true); expect(r.registered).toBeGreaterThan(100); expect(r.changed).toBeGreaterThan(12);
  });

  it.each(['mannequin','joints'])('drape adds local creases for bent knees and elbows, not straight joints (%s)', async form => {
    const r = await probe<{straight:number; elbow:number; knee:number; leak:number; cloth:number}>(`
      const {s:builder}=surface(220,220);
      const rig=pose=>builder.mannequin({pose,yaw:80,pelvis:[105,112],height:158});
      function draw(m) {
        const {s,pixels}=surface(220,220); s.relief.init({scale:1});
        s.drape({top:[[20,12],[198,12]],length:190,seed:17,
          joints:m && (${JSON.stringify(form)}==='joints'?m.joints:m)});
        return {d:pixels(),f:s.relief};
      }
      const plain=draw(), straight=draw(rig('stand')), m=rig('crouch'), bent=draw(m);
      let quiet=0,elbow=0,knee=0,leak=0,cloth=0;
      for(let i=0;i<220*220;i++) {
        const x=i%220,y=Math.floor(i/220), j=i*4;
        const near=p=>Math.hypot(x-p[0],y-p[1])<16;
        if(plain.f.coverage[i] && plain.d[j+3]>128) cloth++;
        if(Math.abs(plain.d[j]-straight.d[j])>3) quiet++;
        if(Math.abs(plain.d[j]-bent.d[j])>3) {
          if(near(m.joints.lElbow)) elbow++;
          if(near(m.joints.lKnee)) knee++;
        }
        if(!plain.d[j+3] && (bent.d[j+3] || bent.f.coverage[i])) leak++;
      } return {straight:quiet,elbow,knee,leak,cloth};
    `);
    expect(r.straight).toBe(0); expect(r.elbow).toBeGreaterThan(2); expect(r.knee).toBeGreaterThan(2);
    expect(r.cloth).toBeGreaterThan(200); expect(r.leak).toBe(0);
  });

  it('uses the 25-degree bend threshold for both knees and elbows', async () => {
    const [below,above] = await probe<number[][]>(`
      function draw(deg) {
        const {s,pixels}=surface(180,140), m=s.mannequin({feet:[90,130],height:100});
        const angle=deg*Math.PI/180, j={...m.joints};
        for(const [side,x] of [['l',50],['r',130]]) for(const [base,mid,end,y] of
          [['Hip','Knee','Foot',88],['Shoulder','Elbow','Hand',42]]) {
          j[side+base]=[x,y-22,0]; j[side+mid]=[x,y,0]; j[side+end]=[x+22*Math.sin(angle),y+22*Math.cos(angle),0];
        }
        s.drape({top:[[12,5],[168,5]],length:119,joints:j}); return pixels();
      }
      const plain=draw(0); return [24,26].map(deg=>{
        const d=draw(deg);return [42,88].map(y=>{let n=0;
          for(let dy=-9;dy<=9;dy++)for(let dx=-9;dx<=9;dx++) {
            const j=((y+dy)*180+50+dx)*4; if(Math.abs(plain[j]-d[j])>3)n++;
          }return n;
        });
      });
    `);
    expect(below).toEqual([0,0]); above.forEach(n=>expect(n).toBeGreaterThan(2));
  });

  it('drape accepts both pinch forms in one list and clips their marks at the cloth edge', async () => {
    const r = await probe<number[]>(`
      function draw(pinch) {
        const {s,pixels}=surface(160,110); s.relief.init({scale:1});
        s.drape({top:[[25,8],[138,8]],length:85,flare:0,seed:14,pinch}); return {d:pixels(),f:s.relief};
      }
      const a=draw([]), b=draw([[55,34],{at:[134,68],count:5,radius:23,dir:[1,0]}]);
      let first=0,second=0,out=0;
      for(let i=0;i<160*110;i++) {
        const x=i%160,y=Math.floor(i/160), j=4*i;
        if(Math.abs(a.d[j]-b.d[j])>2) {
          if(Math.hypot(x-55,y-34)<20) first++;
          if(Math.hypot(x-134,y-68)<20) second++;
        }
        if(!a.d[j+3] && (b.d[j+3] || b.f.coverage[i])) out++;
      } return [first,second,out];
    `);
    expect(r[0]).toBeGreaterThan(1); expect(r[1]).toBeGreaterThan(1); expect(r[2]).toBe(0);
  });

  it('draws one continuous variable-width ink ribbon with a thinner lit bank', async () => {
    const r = await probe<{ widths:number[]; top:number; bottom:number; continuous:boolean }>(`
      const {s,pixels}=surface(220,120);
      s.ink([[8,20,.3],[55,20,.3],[155,20,1],[210,20,1]],{width:16});
      s.ink(box(15,55,190,44),{closed:true,straight:true,width:12,light:[0,-1],color:'#111'});
      const d=pixels(),alpha=(x,y)=>d[(y*220+x)*4+3];
      function width(x,y){let n=0;for(let dy=-16;dy<=16;dy++)n+=alpha(x,y+dy)>64;return n}
      return {widths:[width(48,20),width(166,20)],continuous:Array.from({length:161},(_,i)=>alpha(33+i,20)>50).every(Boolean),
        top:width(110,55),bottom:width(110,99)};
    `);
    expect(r.continuous).toBe(true); expect(r.widths[1]).toBeGreaterThan(r.widths[0]*1.5);
    expect(r.top).toBeGreaterThan(0); expect(r.bottom).toBeGreaterThan(r.top+1);
  });

  it.each(['ink','stroke','sweep','drape'])('%s broken ink changes the deposited contour without setLineDash', async api => {
    const r = await probe<number[]>(`
      const proto=CanvasRenderingContext2D.prototype, original=proto.setLineDash; let calls=0;
      proto.setLineDash=function(...args){calls++; return original.apply(this,args)};
      function draw(broken) {
        const {s,pixels}=surface(220,110), pts=box(16,28,184,52);
        const ink={color:'#110808',width:7,broken,light:[0,-1]}, opts={ink,medium:'flat',color:'#ffffff',light:[0,-1]};
        switch(${JSON.stringify(api)}) {
          case 'ink': s.ink(pts,{...ink,closed:true,straight:true}); break;
          case 'stroke': s.stroke([[16,44],[202,44]],{...ink,brush:'ink',size:7,light:[0,1]}); break;
          case 'sweep': s.sweep([[18,52],[201,52]],[18,18],opts); break;
          case 'drape': s.drape({...opts,top:[[22,18],[195,18]],length:64}); break;
        } return pixels();
      }
      try {
        const a=draw(0),b=draw(.85); let solid=0,broken=0,eroded=0;
        for(let j=0;j<a.length;j+=4){const isInk=d=>d[j]<96 && d[j+3]>80;
          solid+=isInk(a); broken+=isInk(b); eroded+=isInk(a) && !isInk(b);}
        return [calls,solid,broken,eroded];
      } finally {proto.setLineDash=original}
    `);
    expect(r[0]).toBe(0); expect(r[1]).toBeGreaterThan(50); expect(r[2]).toBeGreaterThan(10);
    expect(r[3]).toBeGreaterThan(10);
  });

  it('dry ink deposits separated longitudinal filaments, not just gaps across the entire width', async () => {
    const r = await probe<number[]>(`
      function draw(dry) {
        const {s,pixels}=surface(240,80); s.ink([[12,40,.7],[227,40,.7]],{width:26,dry,seed:14});
        const d=pixels(); let split=0;
        for(let x=50;x<190;x++) {
          let min=255, peak=0, notch=false;
          for(let y=15;y<66;y++){const a=d[(y*240+x)*4+3];
            if(peak>80 && min<peak-35 && a>min+35){notch=true;break}
            if(a>=peak){peak=a;min=a}else min=Math.min(min,a);
          } if(notch)split++;
        } return split;
      } return [draw(0),draw(1)];
    `);
    expect(r[1]).toBeGreaterThan(r[0]+4);
  });

  it('uses an upper-left grazing light when broken ink has no explicit direction', async () => {
    expect(await probe<boolean>(`
      const draw=opts=>{const {s,pixels}=surface();s.ink(box(12,12,70,52),{closed:true,straight:true,width:6,broken:.9,...opts});return pixels()};
      const a=draw({}),b=draw({light:'upper-left'}),c=draw({light:'right'});
      return a.every((v,i)=>Math.abs(v-b[i])<=1) && a.some((v,i)=>Math.abs(v-c[i])>40);
    `)).toBe(true);
  });

  it.each(['foliage','bark','masonry','shingle','woven','waterRipple'])('%s makes repeatable visible texture and clips its relief to a concave polygon', async kind => {
    const r = await probe<{repeat:boolean;texture:number;relief:number;shape:boolean;leak:number}>(`
      function draw() {
        const {s,pixels}=surface(); s.relief.init({scale:1});
        s.material([[6,6],[89,6],[89,38],[54,38],[54,74],[6,74]],${JSON.stringify(kind)},{seed:19});
        return {d:pixels(),f:s.relief};
      } const {d,f}=draw(), b=draw(); let texture=0,relief=0,leak=0,low=Infinity,high=-Infinity,tilt=0;
      for(let i=0;i<96*80;i++) {
        const x=i%96,y=Math.floor(i/96),j=4*i;
        if((x<6 || x>=89 || y<6 || y>=74 || x>=54 && y>=38) && (d[j+3] || f.coverage[i])) leak++;
        if(x>8 && x<51 && y>9 && y<70 && d[j+3]) {
          if(f.coverage[i]){relief++;low=Math.min(low,f.depth[i]);high=Math.max(high,f.depth[i]);tilt=Math.max(tilt,Math.hypot(f.nx[i],f.ny[i]));}
          if(Math.abs(d[j]-d[j-4])+Math.abs(d[j]-d[j-96*4])>6)texture++;
        }
      } return {repeat:d.every((v,i)=>v===b.d[i]),texture,relief,shape:high>low || tilt>.01,leak};
    `);
    expect(r.repeat).toBe(true); expect(r.texture).toBeGreaterThan(20);
    expect(r.relief).toBeGreaterThan(20); expect(r.shape).toBe(true); expect(r.leak).toBe(0);
  });

  it('woven shorthand preserves fractional alpha and transparent holes while texturing the layer', async () => {
    const r = await probe<number[]>(`
      const {s,pixels}=surface(); s.relief.init({scale:1});
      s.ctx.fillStyle='rgba(90,90,90,.42)';s.ctx.fillRect(8,8,76,64);s.ctx.clearRect(30,25,30,20);
      const a=pixels(); s.material('woven',{seed:23}); const b=pixels(); let alpha=0,leak=0,marked=0;
      for(let i=0;i<96*80;i++) {const j=i*4; alpha+=a[j+3]!==b[j+3];
        leak+=!a[j+3] && s.relief.coverage[i]>0; marked+=a[j+3]>0 && Math.abs(a[j]-b[j])>4 && s.relief.coverage[i]>0;}
      return [alpha,leak,marked];
    `);
    expect(r[0]).toBe(0); expect(r[1]).toBe(0); expect(r[2]).toBeGreaterThan(30);
  });

  it.each(['masonry','shingle'])('%s places both course edges and cross-joints at their four-corner projections', async kind => {
    const result = await probe<{samples:number;hit:number;control:number}[]>(`
      // A known projectivity with both denominator coefficients nonzero: neither affine nor bilinear.
      const project=(u,v)=>[(52+268*u-40*v)/(1+.45*u-.28*v),(16+70*u+181*v)/(1+.45*u-.28*v)];
      const quad=[[0,0],[1,0],[1,1],[0,1]].map(([u,v])=>project(u,v));
      const X=quad.map(p=>p[0]),Y=quad.map(p=>p[1]),l=Math.min(...X),t=Math.min(...Y),w=Math.max(...X)-l,h=Math.max(...Y)-t;
      function draw(target) {const {s,pixels}=surface(260,290); s.material(target,${JSON.stringify(kind)},{seed:53});return pixels()}
      const flat=draw([l,t,w,h]), warped=draw(quad);
      const tone=(d,x,y)=>{const j=4*(Math.floor(y)*260+Math.floor(x));return (d[j]+d[j+1]+d[j+2])/3*d[j+3]/255};
      const bilinear=(u,v)=>[0,1].map(i=>(1-v)*((1-u)*quad[0][i]+u*quad[1][i])+v*((1-u)*quad[3][i]+u*quad[2][i]));
      // Detect actual high-contrast rect seams rather than assuming a brick pitch or a shingle shape.
      // For each axis, transport the two sides of that edge independently and check its signed contrast.
      return [[2,0],[0,2]].map(([dx,dy])=>{
        let samples=0,hit=0,control=0;
        for(let y=Math.ceil(t)+8;y<t+h-8;y+=2) for(let x=Math.ceil(l)+8;x<l+w-8;x+=2) {
          const delta=tone(flat,x+dx,y+dy)-tone(flat,x-dx,y-dy);
          if(Math.abs(delta)<26 || Math.abs(tone(flat,x+dy,y+dx)-tone(flat,x-dy,y-dx))>Math.abs(delta)*.45)continue;
          function matches(map) {
            const a=map((x+.5-dx-l)/w,(y+.5-dy-t)/h), b=map((x+.5+dx-l)/w,(y+.5+dy-t)/h);
            return (tone(warped,...b)-tone(warped,...a))*Math.sign(delta)>Math.abs(delta)*.32;
          }
          samples++; hit+=matches(project); control+=matches(bilinear);
        } return {samples,hit:hit/Math.max(samples,1),control:control/Math.max(samples,1)};
      });
    `);
    for (const axis of result) {
      expect(axis.samples).toBeGreaterThan(35); expect(axis.hit).toBeGreaterThan(.55);
      expect(axis.hit).toBeGreaterThan(axis.control+.22);
    }
  });

  it('scatter is repeatable, avoids both exclusion shapes, respects Poisson distance and sorts by y', async () => {
    const r = await probe<{n:number;valid:boolean;replay:boolean;changed:boolean;distance:number;sorted:boolean}>(`
      const {s}=surface(), region=[[5,5],[91,5],[91,32],[51,32],[51,74],[5,74]];
      const opts={count:45,seed:14,minDist:5,farScale:1,nearScale:1,avoid:[[22,20,8],[10,40,24,16]]};
      const a=s.scatter(region,opts),b=s.scatter(region,opts),c=s.scatter(region,{...opts,seed:15}); let distance=Infinity;
      const valid=a.every(({x,y})=>x>=5 && x<=91 && y>=5 && y<=74 && (x<=51 || y<=32) &&
        Math.hypot(x-22,y-20)>=8 && !(x>=10 && x<=34 && y>=40 && y<=56));
      a.forEach((p,i)=>{for(let j=0;j<i;j++)distance=Math.min(distance,Math.hypot(p.x-a[j].x,p.y-a[j].y))});
      return {n:a.length,valid,replay:JSON.stringify(a)===JSON.stringify(b),changed:JSON.stringify(a)!==JSON.stringify(c),
        sorted:a.every((p,i)=>!i || p.y>=a[i-1].y),distance};
    `);
    expect(r.n).toBe(45); expect(r.valid && r.replay && r.changed && r.sorted).toBe(true);
    expect(r.distance).toBeGreaterThanOrEqual(5-1e-6);
  });

  it('scatter depth scales increase towards the foreground and callback overloads isolate canvas state', async () => {
    const r = await probe<{valid:boolean;scale:boolean;short:number;full:number}>(`
      const {s}=surface(), region=[3,4,90,70], g=s.ctx; g.fillStyle='#345678'; const initial=g.fillStyle;
      let valid=true; const seen=[];
      const cb=(p,i)=>{valid &&= g.fillStyle===initial && g.globalAlpha===1 && g.getTransform().e===0;
        seen.push([p.x,p.y]); g.translate(11,6);g.globalAlpha=.2;g.fillStyle='red';};
      const verify=items=>{valid &&= items.length===seen.length && items.every((p,i)=>p.x===seen[i][0] && p.y===seen[i][1]) &&
        g.fillStyle===initial && g.globalAlpha===1 && g.getTransform().e===0;seen.length=0;};
      const a=s.scatter(region,cb);verify(a);
      const b=s.scatter(region,{count:64,seed:4,horizonY:4,farScale:.2,nearScale:1},cb);verify(b);
      const scale=b.every((p,i)=>Number.isFinite(p.scale) && (!i || p.scale>=b[i-1].scale)) && b.at(-1).scale>b[0].scale+.25;
      return {valid,scale,short:a.length,full:b.length};
    `);
    expect(r.valid && r.scale).toBe(true); expect(r.short).toBeGreaterThan(0); expect(r.full).toBe(64);
  });

  it('preserves the single-object scatter overload for painting marks', async () => {
    const painted = await probe<number>(`
      const {s,pixels}=surface(); s.scatter({scatter:'dot',region:box(12,12,70,50),count:30,size:[4,6],colors:['#208030']});
      const d=pixels();return d.reduce((n,v,i)=>n+(i%4===3 && v>100 && d[i-2]>d[i-3]+25),0);
    `);
    expect(painted).toBeGreaterThan(20);
  });

  it('scatter bounds oversized requests and returns no instances for empty or fully avoided regions', async () => {
    const r = await probe<number[]>(`
      const {s}=surface(); const rect=[3,3,89,70];
      return [s.scatter(rect,{count:0}).length,s.scatter([],{count:20}).length,s.scatter(rect,{avoid:[rect]}).length,
        s.scatter(rect,{count:10000,minDist:0}).length,s.scatter(rect,{count:2000,minDist:0}).length];
    `);
    expect(r.slice(0,3)).toEqual([0,0,0]); expect(r[3]).toBe(2000); expect(r[4]).toBe(2000);
  });

  it('supports circle/rect shorthand regions and single-color palettes in s.dabs inside s.scatter', async () => {
    const painted = await probe<number>(`
      const {s,pixels}=surface(120,90);
      s.scatter([8,8,104,74], {count:12, seed:9}, ({x,y,scale}) => {
        s.dabs({circle:[x,y,6*scale]}, {count:4, size:[2,5], colors:['#e87a5d']});
      });
      const d=pixels(); let n=0;
      for (let i=3;i<d.length;i+=4) if (d[i]>0) n++;
      return n;
    `);
    expect(painted).toBeGreaterThan(40);
  });

  it('clips woven material to s.drape garment outline without leaking onto surrounding skin', async () => {
    const [onSkin, onCloth] = await probe<number[]>(`
      const {s,pixels}=surface(140,120);
      s.fill({circle:[70,22,12]}, {color:'#dfb496'});
      const before=pixels().slice();
      const robe=s.drape({top:[[48,40],[92,40]], length:64, flare:0.4, folds:3, color:'#b84a39'});
      const afterDrape=pixels().slice();
      s.material(robe, 'woven', {pitch:5});
      const afterWeave=pixels();
      let skinDiff=0, clothDiff=0;
      for (let y=10;y<=32;y++) for (let x=58;x<=82;x++) {
        const j=(y*140+x)*4;
        if (before[j+3]>0 && afterWeave[j]!==afterDrape[j]) skinDiff++;
      }
      for (let y=48;y<=95;y++) for (let x=52;x<=88;x++) {
        const j=(y*140+x)*4;
        if (afterDrape[j+3]>0 && Math.abs(afterWeave[j]-afterDrape[j])>1) clothDiff++;
      }
      return [skinDiff, clothDiff];
    `);
    expect(onSkin).toBe(0);
    expect(onCloth).toBeGreaterThan(25);
  });
});
