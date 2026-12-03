export type FilmCrop = [number, number, number, number];
export interface FilmPage {
  evaluate(expression: string, limitMs?: number): Promise<unknown>;
  capture(format: 'jpeg'|'png', quality?: number, crop?: FilmCrop): Promise<Buffer>;
}

// Installed before page scripts so a reference saved by an imported module is also observed.
// A page can still replace Math.random with its own seeded implementation.
export const probeInit = `(() => {
  let probing = false;
  const used = new Set();
  for (const [obj, key, name] of [[Math,'random','Math.random'],[Date,'now','Date.now'],[performance,'now','performance.now']]) {
    const native = obj[key];
    obj[key] = function(...args) { if (probing) used.add(name); return native.apply(this,args); };
  }
  window.__filmProbe = async t => { probing = true; try { await window.seek(t); } finally { probing = false; } return Array.from(used); };
})()`;

export function frameCapture(page: FilmPage, warn: (msg: string) => void, crop?: FilmCrop) {
  let probes = 2;
  return async (time: number, format: 'jpeg'|'png' = 'jpeg') => {
    const t = JSON.stringify(time);
    try {
      const probe = probes-- > 0;
      const used = await page.evaluate(
          probe ? `window.__filmProbe ? window.__filmProbe(${t}) : Promise.resolve(window.seek(${t})).then(() => null)` :
                  `Promise.resolve(window.seek(${t})).then(() => null)`);
      if (probe && Array.isArray(used) && used.length) warn(`Non-deterministic seek(t): ${used.join(', ')}`);
    } catch (error) {
      throw new Error(`seek(${t}) failed: ${(error as Error).message}`);
    }
    return page.capture(format, 92, crop);
  };
}

export function pageDiagnostics(warn: (msg: string) => void) {
  const urls = new Map<string, string>();
  return (method: string, p: any) => {
    if (method === 'Runtime.consoleAPICalled' && p.type === 'error')
      warn(`console.error: ${p.args.map((a: any) => a.value ?? a.description).join(' ')}`);
    if (method === 'Runtime.exceptionThrown')
      warn(`uncaught: ${p.exceptionDetails.exception?.description ?? p.exceptionDetails.text}`);
    if (method === 'Network.requestWillBeSent') urls.set(p.requestId, p.request.url);
    if (method === 'Network.responseReceived' && p.response.status >= 400)
      warn(`HTTP ${p.response.status}: ${p.response.url}`);
    if (method === 'Network.loadingFailed' && !p.canceled) warn(`${p.errorText}: ${urls.get(p.requestId) ?? p.type}`);
    if (method === 'Network.loadingFinished' || method === 'Network.loadingFailed') urls.delete(p.requestId);
  };
}
