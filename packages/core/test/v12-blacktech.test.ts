import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { familyDefaults, fitEffort } from '../src/catalog/catalog';
import { CodeStateCycleDetector } from '../src/agent/code-cycle';
import { mergeFactAnchors, formatCompactionFactLedger } from '../src/agent/sidecar-facts';
import { runAdversarialExportProbe } from '../src/tools/export-probe';
import { readManyTool } from '../src/tools/favilla-tools';
import { editTool, writeTool } from '../src/tools/fs-tools';
import { FileTracker } from '../src/tools/filestate';
import { detectShell } from '../src/tools/shell';
import { abortSpeculativeCheck, takeSpeculativeCheck, warmSpeculativeCheck } from '../src/tools/speculative-check';
import type { ToolContext } from '../src/tools/types';

describe('v12 black-tech upgrades & Inkling family support', () => {
  it('registers official Thinking Machines Inkling family metadata with full reasoning effort levels & 1M window', () => {
    const info = familyDefaults('inkling-2-mini');
    expect(info.family).toBe('inkling');
    expect(info.vision).toBe(true);
    expect(info.contextWindow).toBe(1_048_576);
    expect(info.maxOutput).toBe(32_768);
    expect(info.efforts).toEqual(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);
    expect(info.defaultEffort).toBe('high');
    expect(info.quirks?.thinkingParam).toBe('openai');
    expect(info.quirks?.reasoningField).toBe('reasoning_content');
    expect(fitEffort({ efforts: info.efforts!, defaultEffort: info.defaultEffort! }, 'low')).toBe('low');
    expect(fitEffort({ efforts: info.efforts!, defaultEffort: info.defaultEffort! }, undefined)).toBe('high');
  });

  it('catches Object.prototype leakage and nested-empty round-trip mismatches in JS/TS & Python exports, and stays silent when clean', async () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'v12-probe-'));
    try {
      const buggyTs = path.join(cwd, 'src', 'template-and-flat.ts');
      fs.mkdirSync(path.dirname(buggyTs), { recursive: true });
      fs.writeFileSync(
        buggyTs,
        [
          'export function fill(tpl: string, values: Record<string, unknown>): string {',
          '  return tpl.replace(/\\{(\\w+)\\}/g, (_m, k) => values[k] !== undefined ? String(values[k]) : "");',
          '}',
          'export function flatten(obj: Record<string, any>, prefix = ""): Record<string, any> {',
          '  const out: Record<string, any> = {};',
          '  for (const [k, v] of Object.entries(obj)) {',
          '    const next = prefix ? `${prefix}.${k}` : k;',
          '    if (v && typeof v === "object" && !Array.isArray(v)) Object.assign(out, flatten(v, next));',
          '    else out[next] = v;',
          '  }',
          '  return out;',
          '}',
          'export function unflatten(flat: Record<string, any>): Record<string, any> {',
          '  const out: Record<string, any> = {};',
          '  for (const [k, v] of Object.entries(flat)) {',
          '    const parts = k.split(".");',
          '    let cur = out;',
          '    for (let i = 0; i < parts.length - 1; i++) cur = (cur[parts[i]] ??= {});',
          '    cur[parts[parts.length - 1]] = v;',
          '  }',
          '  return out;',
          '}',
        ].join('\n'),
      );

      const buggyPy = path.join(cwd, 'src', 'codec.py');
      fs.writeFileSync(
        buggyPy,
        [
          'def flatten(d, prefix=""):',
          '    out = {}',
          '    for k, v in d.items():',
          '        nk = f"{prefix}.{k}" if prefix else k',
          '        if isinstance(v, dict):',
          '            out.update(flatten(v, nk))',
          '        else:',
          '            out[nk] = v',
          '    return out',
          '',
          'def unflatten(flat):',
          '    out = {}',
          '    for k, v in flat.items():',
          '        parts = k.split(".")',
          '        cur = out',
          '        for p in parts[:-1]:',
          '            cur = cur.setdefault(p, {})',
          '        cur[parts[-1]] = v',
          '    return out',
        ].join('\n'),
      );

      const report = await runAdversarialExportProbe({
        cwd,
        changedFiles: [buggyTs, buggyPy],
        signal: new AbortController().signal,
      });
      expect(report).toContain('[adversarial-probe]');
      expect(report).toContain('leaked Object.prototype');
      expect(report).toContain('round-trip mismatch unflatten(flatten({ a: {} }))');
      expect(report).toContain('codec.py: round-trip mismatch unflatten(flatten({"a": {}}))');

      // Fix both modules cleanly -> probe must return empty string (0 LLM tokens).
      fs.writeFileSync(
        buggyTs,
        [
          'export function fill(tpl: string, values: Record<string, unknown>): string {',
          '  return tpl.replace(/\\{(\\w+)\\}/g, (_m, k) => Object.hasOwn(values, k) && values[k] !== undefined ? String(values[k]) : "");',
          '}',
          'const EMPTY_OBJ = "__EMPTY_OBJ__";',
          'const esc = (s: string) => s.replace(/\\\\/g, "\\\\\\\\").replace(/\\./g, "\\\\.");',
          'const splitEsc = (k: string) => k.match(/(?:\\\\.|[^.\\\\])+/g)?.map((p) => p.replace(/\\\\(.)/g, "$1")) ?? [k];',
          'export function flatten(obj: Record<string, any>, prefix = ""): Record<string, any> {',
          '  const out: Record<string, any> = {};',
          '  for (const [k, v] of Object.entries(obj)) {',
          '    const next = prefix ? `${prefix}.${esc(k)}` : esc(k);',
          '    if (v && typeof v === "object" && !Array.isArray(v)) {',
          '      if (Object.keys(v).length === 0) out[next] = EMPTY_OBJ;',
          '      else Object.assign(out, flatten(v, next));',
          '    } else out[next] = v;',
          '  }',
          '  return out;',
          '}',
          'export function unflatten(flat: Record<string, any>): Record<string, any> {',
          '  const out: Record<string, any> = {};',
          '  for (const [k, v] of Object.entries(flat)) {',
          '    const parts = splitEsc(k);',
          '    let cur = out;',
          '    for (let i = 0; i < parts.length - 1; i++) cur = (cur[parts[i]] ??= {});',
          '    cur[parts[parts.length - 1]] = v === EMPTY_OBJ ? {} : v;',
          '  }',
          '  return out;',
          '}',
        ].join('\n'),
      );

      const cleanReport = await runAdversarialExportProbe({
        cwd,
        changedFiles: [buggyTs],
        signal: new AbortController().signal,
      });
      expect(cleanReport).toBe('');
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });

  it('folds medium-sized whole-file re-reads against live read/write snapshots while keeping literal hunks editable', async () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'v12-inc-read-'));
    const file = path.join(cwd, 'service.ts');
    const files = new FileTracker();
    const ctx = {
      cwd,
      callId: 'call_write_1',
      turn: 1,
      files,
      inContext: () => true,
      outputChars: 32_000,
      checkpoints: { capture() {}, written() {} },
    } as unknown as ToolContext;

    try {
      const initialLines = Array.from({ length: 48 }, (_, i) => `export const line_${i + 1} = ${i + 1};`);
      const wRes = await writeTool.execute({ path: file, content: `${initialLines.join('\n')}\n` }, ctx);
      expect(wRes.isError).not.toBe(true);

      ctx.callId = 'call_edit_2';
      const eRes = await editTool.execute(
        { path: file, old: 'export const line_24 = 24;', new: 'export const line_24 = 2400;' },
        ctx,
      );
      expect(eRes.isError).not.toBe(true);

      ctx.callId = 'call_read_3';
      const rRes = await readManyTool.execute({ paths: ['service.ts'], full: false }, ctx);
      expect(rRes.content).toContain('unchanged since read call_write_1');
      expect(rRes.content).toContain('export const line_24 = 2400;');
      expect(rRes.content.split('\n').length).toBeLessThan(26);
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });

  it('pre-runs fast affected package tests in background and hits in ~0ms only when workspace digests match', async () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'v12-spec-check-'));
    const files = new FileTracker();
    const shell = detectShell();
    try {
      fs.writeFileSync(
        path.join(cwd, 'package.json'),
        JSON.stringify({ name: 'mini-pkg', type: 'module', scripts: { test: 'node --test' } }),
      );
      const srcFile = path.join(cwd, 'math.mjs');
      const testFile = path.join(cwd, 'math.test.mjs');
      fs.writeFileSync(srcFile, 'export const add = (a, b) => a + b;\n');
      fs.writeFileSync(
        testFile,
        'import test from "node:test";\nimport assert from "node:assert/strict";\nimport { add } from "./math.mjs";\ntest("adds", () => assert.equal(add(2, 3), 5));\n',
      );
      files.recordWrite(srcFile);

      warmSpeculativeCheck({
        files,
        cwd,
        changedFiles: [srcFile],
        trackedFiles: [srcFile, testFile],
        shell,
      });

      const hit = await takeSpeculativeCheck(files, cwd, 'npm run --silent test');
      expect(hit).not.toBeNull();
      expect(hit?.exitCode).toBe(0);

      // Mutate file after warming -> digest mismatch must invalidate speculative result!
      warmSpeculativeCheck({
        files,
        cwd,
        changedFiles: [srcFile],
        trackedFiles: [srcFile, testFile],
        shell,
      });
      fs.writeFileSync(srcFile, 'export const add = (a, b) => a - b;\n');
      const stale = await takeSpeculativeCheck(files, cwd, 'npm run --silent test');
      expect(stale).toBeNull();
    } finally {
      await abortSpeculativeCheck(files);
      await fs.promises.rm(cwd, { recursive: true, force: true, maxRetries: 15, retryDelay: 120 }).catch(() => {});
    }
  });

  it('detects exact A -> B -> A code-state oscillation and exports dead-end anchors for compaction', () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'v12-cycle-'));
    try {
      const target = path.join(cwd, 'router.ts');
      const detector = new CodeStateCycleDetector();

      // State A fails check
      fs.writeFileSync(target, 'export const parse = (s: string) => decodeURIComponent(s);\n');
      const anchor = detector.recordFailedRun(cwd, [target], 3, 'npm test', 'Expected "a b", got "a+b"');
      expect(anchor).toContain('Dead-end code state');
      const ledger = formatCompactionFactLedger(mergeFactAnchors([], [anchor!]));
      expect(ledger).toContain('Dead-end code state');

      // State B is distinct -> no cycle warning
      fs.writeFileSync(target, 'export const parse = (s: string) => s.replace(/\\+/g, " ");\n');
      expect(detector.checkAfterEdit(cwd, [target])).toBeNull();

      // Revert back to exact State A -> immediate [cycle-detected] dead-end warning!
      fs.writeFileSync(target, 'export const parse = (s: string) => decodeURIComponent(s);\n');
      const warn = detector.checkAfterEdit(cwd, [target]);
      expect(warn).toContain('[cycle-detected]');
      expect(warn).toContain('step 3');
      expect(warn).toContain('Expected "a b", got "a+b"');
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });
});
