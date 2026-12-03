import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { WebSocket } from 'undici';
import { which } from '../util/proc';
import { isWindows } from '../util/paths';
import { debug } from '../util/log';

let found: string | null | undefined;

/** A Chromium browser that can render headless: Chrome first, then Chromium, then Edge. */
export function findBrowser(override?: string): string | null {
  if (override) return fs.existsSync(override) ? override : null;
  if (found !== undefined) return found;
  const env = process.env;
  const candidates = isWindows
    ? [
        env.PROGRAMFILES && path.join(env.PROGRAMFILES, 'Google', 'Chrome', 'Application', 'chrome.exe'),
        env['PROGRAMFILES(X86)'] && path.join(env['PROGRAMFILES(X86)'], 'Google', 'Chrome', 'Application', 'chrome.exe'),
        env.LOCALAPPDATA && path.join(env.LOCALAPPDATA, 'Google', 'Chrome', 'Application', 'chrome.exe'),
        env.LOCALAPPDATA && path.join(env.LOCALAPPDATA, 'Chromium', 'Application', 'chrome.exe'),
        env['PROGRAMFILES(X86)'] && path.join(env['PROGRAMFILES(X86)'], 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
        env.PROGRAMFILES && path.join(env.PROGRAMFILES, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      ]
    : process.platform === 'darwin'
      ? ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/Applications/Chromium.app/Contents/MacOS/Chromium', '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge']
      : [which('google-chrome'), which('google-chrome-stable'), which('chromium'), which('chromium-browser'), which('microsoft-edge')];
  found = candidates.find((c): c is string => !!c && fs.existsSync(c)) ?? null;
  return found;
}

/** The user data folders of the browsers people use every day, for attaching to them. */
export function userBrowserDir(kind: 'edge' | 'chrome'): string {
  const local = process.env.LOCALAPPDATA ?? path.join(os.homedir(), 'AppData', 'Local');
  if (process.platform === 'win32') return kind === 'edge' ? path.join(local, 'Microsoft', 'Edge', 'User Data') : path.join(local, 'Google', 'Chrome', 'User Data');
  if (process.platform === 'darwin') return path.join(os.homedir(), 'Library', 'Application Support', kind === 'edge' ? 'Microsoft Edge' : 'Google/Chrome');
  return path.join(os.homedir(), '.config', kind === 'edge' ? 'microsoft-edge' : 'google-chrome');
}

/**
 * What every browser Favilla starts is started with. A debugging port alone makes Chrome tell each page it is under
 * automation (navigator.webdriver), and Google's sign-in then refuses the browser as "not secure", though Favilla's
 * browser is where the user signs in for the agent. The switch that keeps it quiet makes Chrome show a bar warning
 * about an unsupported flag; --test-type is Chrome's own way to leave that bar out.
 */
export const BASE_FLAGS = ['--no-first-run', '--no-default-browser-check', '--remote-debugging-port=0', '--disable-blink-features=AutomationControlled', '--test-type'];

/** What the user does once so the agent can attach to their own browser. */
export function attachHint(kind: 'edge' | 'chrome'): string {
  const page = kind === 'edge' ? 'edge://inspect/#remote-debugging' : 'chrome://inspect/#remote-debugging';
  return `Favilla could not reach your ${kind === 'edge' ? 'Edge' : 'Chrome'}. With it open, go to ${page} and tick "Allow remote debugging for this browser instance", then try again (the browser may ask to allow the connection).`;
}

/**
 * The browser already running on a profile (Chrome writes DevToolsActivePort there when started with a debugging
 * port), and whether it runs headless; null when none answers.
 */
export async function running(profileDir: string): Promise<{ endpoint: string; headless: boolean } | null> {
  let port: string | undefined;
  let wsPath: string | undefined;
  try {
    [port, wsPath] = fs.readFileSync(path.join(profileDir, 'DevToolsActivePort'), 'utf8').split(/\r?\n/);
  } catch {
    return null;
  }
  if (!port || !wsPath) return null;
  try {
    const r = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(1200) });
    if (!r.ok) return null;
    // New headless names itself plain Chrome in Browser; only its user agent still says HeadlessChrome.
    const version = (await r.json().catch(() => ({}))) as { Browser?: string; 'User-Agent'?: string };
    return { endpoint: `ws://127.0.0.1:${port}${wsPath}`, headless: /headless/i.test(`${version.Browser} ${version['User-Agent']}`) };
  } catch {
    return null;
  }
}

export async function removeProfile(dir: string): Promise<void> {
  try { await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 75 }); }
  catch (e) { debug('browser', `temporary profile not removed: ${dir}`, String(e)); }
}

// Ownership is present from mkdtemp itself, even if the process dies before spawning Chrome.
export function sweepStaleProfiles(): void {
  const tmp = os.tmpdir();
  fs.readdir(tmp, { withFileTypes: true }, (err, entries) => {
    if (err) return;
    for (const e of entries) {
      if (!e.isDirectory()) continue;
      const owner = /^favilla-browser-(\d+)-(\d+)-[a-zA-Z0-9]{6}$/.exec(e.name);
      if (!owner) continue; // A legacy profile has no reliable owner. Its age cannot prove it is unused.
      const dir = path.join(tmp, e.name);
      if (+owner[1] === process.pid && +owner[2] !== Math.floor(performance.timeOrigin)) void removeProfile(dir);
      else try { process.kill(+owner[1], 0); }
      catch (e) { if ((e as NodeJS.ErrnoException).code === 'ESRCH') void removeProfile(dir); }
    }
  });
}

/** The DevTools address the port file of a browser's user data folder names, without asking the browser. */
export function portFileEndpoint(dir: string): string | null {
  try {
    const [port, wsPath] = fs.readFileSync(path.join(dir, 'DevToolsActivePort'), 'utf8').split(/\r?\n/);
    return port && wsPath ? `ws://127.0.0.1:${port}${wsPath}` : null;
  } catch {
    return null;
  }
}

/** The DevTools address of a browser already running on a profile, or null when none answers. */
export async function runningEndpoint(profileDir: string): Promise<string | null> {
  return (await running(profileDir))?.endpoint ?? null;
}

/**
 * Favilla's browser for the user: a Chrome window on Favilla's kept profile, where signing in to a site once lets the
 * agent work there too. A window opens in the running one if it is up; otherwise it starts on its own, outliving
 * the session and Favilla, with a debugging port on localhost that the agent's sessions attach to.
 */
export async function openFavillaBrowser(executable: string, profileDir: string, url = 'about:blank'): Promise<'opened' | 'started' | 'busy' | 'stale'> {
  const up = await running(profileDir);
  // An agent's headless browser holds the profile: a window opened in it would never show, and a new Chrome on
  // the same profile hands its start over to that one.
  if (up?.headless) return 'busy';
  if (up) {
    const ws = new WebSocket(up.endpoint);
    await new Promise<void>((resolve, reject) => {
      ws.addEventListener('open', () => resolve());
      ws.addEventListener('error', () => reject(new Error('could not reach Favilla\'s browser')));
    });
    let next = 0;
    const answers = new Map<number, (v: any) => void>();
    ws.addEventListener('message', (m) => {
      const d = JSON.parse(String(m.data));
      answers.get(d.id)?.(d.result ?? {});
      answers.delete(d.id);
    });
    const call = (method: string, params: Record<string, unknown>, sessionId?: string) =>
      new Promise<any>((resolve) => {
        const id = ++next;
        answers.set(id, resolve);
        ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
        setTimeout(() => resolve({}), 3000);
      });
    try {
      const { targetId } = await call('Target.createTarget', { url, newWindow: true });
      // One an earlier Favilla started without the switch still tells sites it is automated (BASE_FLAGS), and
      // sign-in fails there until it starts again.
      const { sessionId } = targetId ? await call('Target.attachToTarget', { targetId, flatten: true }) : {};
      const r = sessionId ? await call('Runtime.evaluate', { expression: 'navigator.webdriver', returnByValue: true }, sessionId) : {};
      if (sessionId) await call('Target.detachFromTarget', { sessionId });
      return r.result?.value === true ? 'stale' : 'opened';
    } finally {
      ws.close();
    }
  }
  fs.mkdirSync(profileDir, { recursive: true });
  const child = spawn(executable, [`--user-data-dir=${profileDir}`, ...BASE_FLAGS, '--new-window', url], { detached: true, stdio: 'ignore' });
  child.unref();
  return 'started';
}
