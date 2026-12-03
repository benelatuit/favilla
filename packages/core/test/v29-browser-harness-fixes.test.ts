import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { BrowserSession, browserTool, findBrowser } from '../src/tools/browser';
import { buildTools, normalizeBrowserAction, type ProfileContext } from '../src/tools/profiles';
import { ToolInputError, type ToolContext } from '../src/tools/types';

describe('browser action normalization', () => {
  it.each<[unknown, unknown]>([
    [{ type: 'wait', ms: 250 }, { wait: 250 }],
    [{ type: 'wait' }, { type: 'wait' }],
    [{ type: 'wait', into: '#q', ms: 250 }, { type: 'wait', into: '#q', ms: 250 }],
    [{ type: 'click', ref: 'e3' }, { click: 'e3' }],
    [{ type: 'click', x: 0, y: 12, double: true }, { click: [0, 12], double: true }],
    [{ action: 'press', key: 'Enter' }, { press: 'Enter' }],
    [{ kind: ' WAIT ', duration: 0, observe: false }, { wait: 0 }],
    [{ type: 'type', text: 'click', selector: '#q' }, { type: 'click', into: '#q' }],
    [{ action: 'type', value: 'wait', target: 'e3' }, { type: 'wait', into: 'e3' }],
    [{ fill: 'e5', text: '6.2' }, { fill: 'e5', value: '6.2' }],
    [{ type: 'fill', selector: '#q', text: 'ignored', value: '' }, { fill: '#q', value: '' }],
    [{ wait: { ms: 50 } }, { wait: 50 }],
    [{ ms: 0 }, { wait: 0 }],
    [{ type: 'scroll', delta: 0 }, { scroll: 0 }],
    [{ type: 'js', script: '2+2' }, { js: '2+2' }],
    [{ type: 'read', observe: false }, { read: true }],
    [{ type: 'read', into: '#q' }, { type: 'read', into: '#q' }],
  ])('normalizes %j', (raw, expected) => {
    expect(normalizeBrowserAction(Object.freeze(raw), 0)).toStrictEqual(expected);
  });

  it('rejects missing fill text before execution, with the action index', () => {
    const binding = buildTools('favilla', { role: 'main', screenshot: true, shell: { kind: 'bash' } } as ProfileContext)
      .find(b => b.spec.name === 'browser')!;
    expect(binding.normalize({ actions: [{ type: 'wait', ms: 250 }] })).toMatchObject({ actions: [{ wait: 250 }] });
    const normalize = () => binding.normalize({ actions: [{ click: '#q' }, { fill: 'e5' }] });
    expect(normalize).toThrow(ToolInputError);
    expect(normalize).toThrow('Action 2 (fill)');
  });

  it.each([null, false, 'wait', []])('rejects non-action input %j', raw => {
    expect(() => normalizeBrowserAction(raw, 1)).toThrow('Parameter "Action 2"');
  });
});

const exe = findBrowser(process.env.TEST_CHROMIUM);
describe.runIf(!!exe)('live browser refs', () => {
  let cwd: string;
  let session: BrowserSession;
  let ctx: ToolContext;
  beforeAll(() => {
    cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'favilla-ref-test-'));
    session = new BrowserSession(exe!, false);
    ctx = { cwd, config: { confine: true }, signal: new AbortController().signal, model: { vision: false }, browser: () => session } as unknown as ToolContext;
  });
  afterAll(() => {
    session.close();
    fs.rmSync(cwd, { recursive: true, force: true });
  });

  it('returns the button mounted after the mobile check, ready for the next click', async () => {
    fs.writeFileSync(path.join(cwd, 'resize.html'), `<!doctype html>
      <meta name="viewport" content="width=device-width, initial-scale=1"><button>Initial</button>
      <script>
        let sawPhone = false;
        window.addEventListener('resize', () => {
          if (innerWidth === 390) sawPhone = true;
          else if (!sawPhone || innerWidth !== 1280) return;
          const button = document.createElement('button');
          button.textContent = innerWidth === 390 ? 'Mobile' : 'Restored';
          button.onclick = () => { document.title = button.textContent + ' clicked'; };
          document.querySelector('button').replaceWith(button);
        });
      </script>`);
    const checked = await browserTool.execute({ url: 'resize.html', checkWidths: true }, ctx);
    expect(checked.isError).toBeFalsy();
    expect(checked.content).toContain('[e1] button "Restored"');
    const clicked = await browserTool.execute({ actions: [{ click: 'e1' }] }, ctx);
    expect(clicked.isError).toBeFalsy();
    expect(clicked.content).toContain('"Restored clicked"');
  }, 30_000);

  it('adds the navigation hint only when url was passed', async () => {
    const fresh = await browserTool.execute({ url: 'about:blank', actions: [{ click: 'e99' }] }, ctx);
    expect(fresh.isError).toBe(true);
    expect(fresh.content).toMatch(/Stopped: nothing matches e99 .*url.*reset prior eN refs.*Omit url.*text=.*CSS selector/);
    const same = await browserTool.execute({ actions: [{ click: 'e999' }] }, ctx);
    expect(same.isError).toBe(true);
    expect(same.content.split('\n')).toContain('Stopped: nothing matches e999 (refs come from the latest element list; the page may have changed since)');
  }, 30_000);
});
