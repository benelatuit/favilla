import { createElement as h, useState } from 'react';
import { createRoot } from 'react-dom/client';
import '@fontsource/ibm-plex-sans/400.css';
import '@fontsource/ibm-plex-mono/400.css';
import '../src/themes/lampblack.css';
import '../src/styles/base.css';
import '../src/styles/controls.css';
import '../src/styles/shell.css';
import '../src/styles/changes.css';
import { b64 } from '@favilla/core/remote/e2e';
import { MediaView } from '../src/components/MediaView';
import { remote, remoteMode } from '../src/lib/remote';

// The media view as a phone has it (the page carries the remote meta), over a channel answered here: a short sound, a
// video of a few bytes, and a video too large to send. ?path= names the file shown.
document.documentElement.dataset.theme = 'lampblack';

/** A quarter second of silence as a WAV, so the player has a real sound to read. */
function wav(): Uint8Array {
  const rate = 8000;
  const frames = rate / 4;
  const out = new DataView(new ArrayBuffer(44 + frames * 2));
  const text = (at: number, s: string) => [...s].forEach((c, i) => out.setUint8(at + i, c.charCodeAt(0)));
  text(0, 'RIFF');
  out.setUint32(4, 36 + frames * 2, true);
  text(8, 'WAVE');
  text(12, 'fmt ');
  out.setUint32(16, 16, true);
  out.setUint16(20, 1, true);
  out.setUint16(22, 1, true);
  out.setUint32(24, rate, true);
  out.setUint32(28, rate * 2, true);
  out.setUint16(32, 2, true);
  out.setUint16(34, 16, true);
  text(36, 'data');
  out.setUint32(40, frames * 2, true);
  return new Uint8Array(out.buffer);
}

const files: Record<string, { kind: string; type: string; size: number; bytes?: Uint8Array }> = {
  'out/cue.wav': { kind: 'audio', type: 'audio/wav', size: 0, bytes: wav() },
  'out/clip.mp4': { kind: 'video', type: 'video/mp4', size: 0, bytes: new Uint8Array(64).fill(7) },
  'out/huge.mp4': { kind: 'video', type: 'video/mp4', size: 40 * 1024 * 1024 },
};
for (const f of Object.values(files)) if (f.bytes) f.size = f.bytes.length;

/** Every request the channel carried, and every object URL made and let go. */
const asked: string[] = [];
const made: { url: string; type: string }[] = [];
const revoked: string[] = [];

const make = URL.createObjectURL.bind(URL);
const revoke = URL.revokeObjectURL.bind(URL);
URL.createObjectURL = (o: Blob | MediaSource) => {
  const url = make(o);
  made.push({ url, type: o instanceof Blob ? o.type : '' });
  return url;
};
URL.revokeObjectURL = (url: string) => {
  revoked.push(url);
  revoke(url);
};

Object.assign(remote, {
  request: async (_method: string, path: string) => {
    asked.push(path);
    const q = new URL(path, location.origin).searchParams;
    const file = files[(q.get('path') ?? '').replace(/^\/project\//, '')];
    if (!file) return { s: 404, b: { error: 'not found' } };
    if (q.has('stat')) {
      const p = q.get('path')!.replace(/^\/project\//, '');
      return { s: 200, b: { path: `/project/${p}`, relative: p, kind: file.kind, type: file.type, size: file.size, modified: 1, opens: true, others: 0 } };
    }
    if (!file.bytes) return { s: 413, b: { error: 'too large' } };
    return { s: 200, b64: b64(file.bytes), ct: file.type };
  },
});

/** Every video element the view made, as it was put in the page: a few bytes that are no real video fail at once. */
const videos: { src: string; inline: boolean }[] = [];
new MutationObserver((changes) => {
  for (const c of changes) for (const n of c.addedNodes) {
    const all = n instanceof Element ? [...(n.matches('video') ? [n] : []), ...n.querySelectorAll('video')] : [];
    for (const v of all as HTMLVideoElement[]) videos.push({ src: v.getAttribute('src') ?? '', inline: v.playsInline });
  }
}).observe(document, { childList: true, subtree: true });

const first = new URLSearchParams(location.search).get('path') ?? 'out/cue.wav';
let hide = () => {};

function Page() {
  const [shown, setShown] = useState(true);
  hide = () => setShown(false);
  return h('div', { className: 'app', style: { height: '100vh', display: 'flex', flexDirection: 'column' } }, shown && h(MediaView, { doc: { id: 'm1', kind: 'media', path: first, session: 's1', owner: null, at: 1, back: '' } as never, inline: true }));
}

Object.assign(window, { fixture: { remoteMode, asked, made, revoked, videos, hide: () => hide() } });

createRoot(document.getElementById('root')!).render(h(Page));
