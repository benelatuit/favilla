/**
 * Canvas2D transitions: pass (destinationContext, outgoingImage, incomingImage, progress).
 * All coordinates use the destination's backing pixels. Nothing depends on the previous frame.
 */
const clamp = p => Math.max(0, Math.min(1, p));
const blend = p => p * p * (3 - 2 * p);
const work = new WeakMap();
function buffer(ctx, w, h) {
  let layer = work.get(ctx);
  if (!layer) {
    layer = document.createElement('canvas');
    work.set(ctx, layer);
  }
  if (layer.width !== w) layer.width = w;
  if (layer.height !== h) layer.height = h;
  return layer.getContext('2d', {willReadFrequently: true});
}
function transition(draw) {
  return (ctx, a, b, progress) => {
    const p = clamp(progress), w = ctx.canvas.width, h = ctx.canvas.height;
    ctx.save();
    try {
      ctx.resetTransform();
      ctx.globalAlpha = 1;
      ctx.globalCompositeOperation = 'source-over';
      ctx.filter = 'none';
      ctx.clearRect(0, 0, w, h);
      if (p === 0 || p === 1)
        ctx.drawImage(p ? b : a, 0, 0, w, h);
      else
        draw(ctx, a, b, p, w, h);
    } finally {
      ctx.restore();
    }
  };
}
function zoom(g, image, w, h, z) {
  g.drawImage(image, w * (1 - z) / 2, h * (1 - z) / 2, w * z, h * z);
}
export const crossWarp = transition((g, a, b, p, w, h) => {
  const q = blend(p);
  zoom(g, a, w, h, 1 + .34 * q);
  g.globalAlpha = q;
  zoom(g, b, w, h, 1 + .34 * (1 - q));
});
export const lumaWipe = transition((g, a, b, p, w, h) => {
  g.drawImage(a, 0, 0, w, h);
  const mask = buffer(g, w, h);
  mask.clearRect(0, 0, w, h);
  mask.drawImage(b, 0, 0, w, h);
  const pixels = mask.getImageData(0, 0, w, h), d = pixels.data;
  for (let i = 0; i < d.length; i += 4) {
    const light = (.2126 * d[i] + .7152 * d[i + 1] + .0722 * d[i + 2]) / 255;
    d[i + 3] *= blend(clamp((1.12 * p + light - 1) / .12));
  }
  mask.putImageData(pixels, 0, 0);
  g.drawImage(mask.canvas, 0, 0);
});
export const zoomBlur = transition((g, a, b, p, w, h) => {
  const strength = Math.sin(Math.PI * p), q = blend(p);
  for (let i = 0; i < 8; i++) {
    g.globalAlpha = 1 / (i + 1);
    zoom(g, a, w, h, 1 + .26 * strength * i / 7);
    g.globalAlpha = q / (i + 1);
    zoom(g, b, w, h, 1 + .26 * strength * (7 - i) / 7);
  }
});
export const lightLeak = transition((g, a, b, p, w, h) => {
  g.drawImage(a, 0, 0, w, h);
  g.globalAlpha = blend(p);
  g.drawImage(b, 0, 0, w, h);
  g.globalCompositeOperation = 'screen';
  g.globalAlpha = Math.sin(Math.PI * p);
  const x = (1.6 * p - .3) * w;
  const light = g.createRadialGradient(x, h * .44, 0, x, h * .44, Math.max(w, h) * .9);
  light.addColorStop(0, '#fff6d2');
  light.addColorStop(.38, '#ff903c');
  light.addColorStop(1, 'rgba(255,54,13,0)');
  g.fillStyle = light;
  g.fillRect(0, 0, w, h);
});
export const flashCut = transition((g, a, b, p, w, h) => {
  g.drawImage(p < .5 ? a : b, 0, 0, w, h);
  g.globalAlpha = (1 - Math.abs(2 * p - 1)) ** 3;
  g.fillStyle = 'white';
  g.fillRect(0, 0, w, h);
});
export const FilmTransitions = Object.freeze({crossWarp, lumaWipe, zoomBlur, lightLeak, flashCut});
if (typeof window !== 'undefined') window.FilmTransitions = FilmTransitions;
export default FilmTransitions;
