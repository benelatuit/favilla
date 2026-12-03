import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BrowserSession, stripTsForEval } from '../src/tools/browser';
import { detectChecks } from '../src/tools/check';
import { applyReplace, closestHint } from '../src/tools/replace';

const temps: string[] = [];
function tmp(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'favilla-v10-friction-'));
  temps.push(dir);
  return dir;
}

afterEach(() => {
  while (temps.length) fs.rmSync(temps.pop()!, { recursive: true, force: true });
});

describe('v10 harness friction fixes', () => {
  describe('browser wait lifecycle keywords & TS js auto-rescue', () => {
    it('strips TypeScript-only syntax cleanly from browser js snippets', async () => {
      const iife = `(() => { const el = document.querySelector('.row') as HTMLElement; return el!.innerText; })()`;
      const stripped = await stripTsForEval(iife);
      expect(stripped).toBeTruthy();
      expect(stripped).not.toContain('as HTMLElement');
      expect(stripped).not.toContain('el!.');
      expect(stripped).toContain('el.innerText');

      // Plain JS returns null so evaluate does not waste a second CDP round-trip.
      expect(await stripTsForEval('document.title')).toBeNull();
      // Truly malformed JS returns null so the original SyntaxError surfaces.
      expect(await stripTsForEval('(((')).toBeNull();
    });

    it('retries a browser js action once after stripping TS syntax on SyntaxError', async () => {
      const session = new BrowserSession('mock-chrome', false);
      const calls: string[] = [];
      vi.spyOn(session as unknown as { send: (...args: unknown[]) => Promise<unknown> }, 'send').mockImplementation(
        async (_method: unknown, params: unknown) => {
          const expr = (params as { expression?: string })?.expression ?? '';
          calls.push(expr);
          if (expr.includes('as HTMLElement')) {
            return { exceptionDetails: { text: 'Uncaught', exception: { description: "SyntaxError: Unexpected identifier 'as'" } } };
          }
          return { result: { value: 'hello-world' } };
        },
      );
      const val = await session.evaluate<string>(`(() => (document.body as HTMLElement).innerText)()`, true);
      expect(val).toBe('hello-world');
      expect(calls).toHaveLength(2);
      expect(calls[1]).not.toContain('as HTMLElement');
    });

    it('does not strip non-SyntaxError runtime errors', async () => {
      const session = new BrowserSession('mock-chrome', false);
      const send = vi.spyOn(session as unknown as { send: (...args: unknown[]) => Promise<unknown> }, 'send').mockResolvedValue({
        exceptionDetails: { text: 'Uncaught', exception: { description: 'TypeError: Cannot read properties of null' } },
      });
      await expect(session.evaluate('document.querySelector(".missing").click()', true)).rejects.toThrow(/TypeError/);
      expect(send).toHaveBeenCalledTimes(1);
    });

    it('handles wait networkidle and domcontentloaded natively instead of polling as CSS selectors', async () => {
      const session = new BrowserSession('mock-chrome', false);
      const exprs: string[] = [];
      vi.spyOn(session, 'evaluate').mockImplementation(async (expr: string) => {
        exprs.push(expr);
        if (expr === 'document.readyState') return 'complete';
        return undefined;
      });
      expect(await session.act({ wait: 'domcontentloaded' })).toBe('the DOM loaded');
      expect(await session.act({ wait: 'networkidle' })).toBe('the page settled');
      expect(await session.act({ wait: 'NETWORKIDLE2' })).toBe('the page settled');
      expect(exprs.some((e) => e.includes('"networkidle"'))).toBe(false);
    });
  });

  describe('replace closestHint shift-avalanche resilience', () => {
    it('surfaces the exact block when an inserted line shifts every subsequent line', () => {
      const file = [
        '.other { color: red; }',
        '',
        '.simple-row {',
        '  display: flex;',
        '  align-items: center;',
        '  justify-content: space-between;',
        '  width: 100%;',
        '  gap: 8px;',
        '  padding: 10px 12px;',
        '  border: 0;',
        '  border-radius: 10px;',
        '  background: transparent;',
        '  text-align: left;',
        '}',
      ].join('\n');

      // Model guesses an extra `position: relative;` line at line 2 and stops before `}` with wrong `border: none;` ->
      // anchorMatch does not fire (last line differs), and positional closestHint shifts every line by 1.
      const wrongOld = [
        '.simple-row {',
        '  position: relative;',
        '  display: flex;',
        '  align-items: center;',
        '  justify-content: space-between;',
        '  width: 100%;',
        '  gap: 8px;',
        '  padding: 10px 12px;',
        '  border: none;',
        '  border-radius: 10px;',
        '  background: transparent;',
        '  color: inherit;',
      ].join('\n');

      const res = applyReplace(file, wrongOld, '.simple-row { color: blue; }');
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.error).toContain('The closest text is at lines 3-14');
        expect(res.error).toContain('border: 0;');
      }
    });

    it('surfaces the closest lines when old_string omits a middle line', () => {
      const file = [
        'body {',
        '  margin: 0;',
        '  padding: 0;',
        '  color: var(--ink);',
        '  background: var(--bg);',
        '  -webkit-font-smoothing: antialiased;',
        '  text-rendering: optimizeLegibility;',
        '}',
      ].join('\n');

      const wrongOld = [
        'body {',
        '  color: var(--ink);',
        '  -webkit-font-smoothing: antialiased;',
        '  text-rendering: auto;',
        '}',
      ].join('\n');

      const hint = closestHint(file, wrongOld);
      expect(hint).toContain('The closest text is at lines 1-8');
      expect(hint).toContain('text-rendering: optimizeLegibility;');
    });

    it('still refuses totally unrelated text without inventing a snippet', () => {
      const file = 'export function alpha() {\n  return 1;\n}\n';
      const hint = closestHint(file, 'completely unrelated\nblock of prose\nwith zero overlap');
      expect(hint).not.toContain('The closest text is at lines');
    });
  });

  describe('check monorepo hoisted tsc & workspace package manager', () => {
    it('detects hoisted workspace tsc and pnpm lockfile for a monorepo sub-package', () => {
      const repo = tmp();
      fs.writeFileSync(path.join(repo, 'pnpm-lock.yaml'), 'lockfileVersion: 9.0\n');
      fs.writeFileSync(path.join(repo, 'pnpm-workspace.yaml'), 'packages:\n  - packages/*\n');
      fs.mkdirSync(path.join(repo, 'node_modules/typescript/bin'), { recursive: true });
      fs.writeFileSync(path.join(repo, 'node_modules/typescript/bin/tsc'), '#!/usr/bin/env node\n');

      const pkgDir = path.join(repo, 'packages/core');
      fs.mkdirSync(pkgDir, { recursive: true });
      fs.writeFileSync(path.join(pkgDir, 'tsconfig.json'), '{"compilerOptions":{"noEmit":true}}\n');
      fs.writeFileSync(path.join(pkgDir, 'package.json'), JSON.stringify({ name: '@demo/core', scripts: { test: 'vitest run' } }));

      const checks = detectChecks(pkgDir);
      expect(checks.map((c) => c.name)).toEqual(['types', 'test']);
      expect(checks.find((c) => c.name === 'types')?.command).toBe('node ../../node_modules/typescript/bin/tsc --noEmit');
      expect(checks.find((c) => c.name === 'test')?.command).toBe('pnpm run test');
    });

    it('detects hoisted vitest when a monorepo sub-package declares vitest.config.ts without a test script', () => {
      const repo = tmp();
      fs.writeFileSync(path.join(repo, 'pnpm-workspace.yaml'), 'packages:\n  - packages/*\n');
      fs.mkdirSync(path.join(repo, 'node_modules/typescript/bin'), { recursive: true });
      fs.writeFileSync(path.join(repo, 'node_modules/typescript/bin/tsc'), '#!/usr/bin/env node\n');
      fs.mkdirSync(path.join(repo, 'node_modules/vitest'), { recursive: true });
      fs.writeFileSync(path.join(repo, 'node_modules/vitest/vitest.mjs'), '#!/usr/bin/env node\n');

      const pkgDir = path.join(repo, 'packages/web');
      fs.mkdirSync(pkgDir, { recursive: true });
      fs.writeFileSync(path.join(pkgDir, 'tsconfig.json'), '{"compilerOptions":{"noEmit":true}}\n');
      fs.writeFileSync(path.join(pkgDir, 'vitest.config.ts'), 'export default {};\n');
      fs.writeFileSync(path.join(pkgDir, 'package.json'), JSON.stringify({ name: '@demo/web', scripts: { build: 'vite build' } }));

      const checks = detectChecks(pkgDir);
      expect(checks.map((c) => c.name)).toEqual(['types', 'test', 'build']);
      expect(checks.find((c) => c.name === 'test')?.command).toBe('node ../../node_modules/vitest/vitest.mjs run');
      expect(checks.find((c) => c.name === 'test')?.runner).toBe('vitest');
    });
  });
});
