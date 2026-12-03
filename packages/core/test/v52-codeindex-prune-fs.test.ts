import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { shapeIncomingResult } from '../src/agent/session-prune';
import {
  extractDefSymbol,
  extractImports,
  extractQuerySignals,
} from '../src/tools/codeindex';
import { forgetCodeIndexes, searchCode } from '../src/tools/codesearch';
import { FileTracker } from '../src/tools/filestate';
import { editTool, patchTool, probeStreamingEditMiss } from '../src/tools/fs-tools';
import { findSymbolRange } from '../src/tools/outline';
import type { Message, ToolResultPart } from '../src/types';

describe('v52 codeindex typed symbols, alias graph, cache-safe incoming dedup & fs-tools guards', () => {
  it('extracts typed TS const symbols, resolves @/ and @scope/pkg imports, quotes error strings, and keeps codeindex.ts < 1200 lines', async () => {
    const codeindexSrc = fs.readFileSync(
      path.resolve(__dirname, '../src/tools/codeindex.ts'),
      'utf8',
    );
    expect(codeindexSrc.split(/\r?\n/).length).toBeLessThan(1200);

    expect(extractDefSymbol('export const editTool: ToolDef<EditInput> = {', '.ts')).toBe('edittool');
    expect(extractDefSymbol('export const parseFrame: (buf: Uint8Array) => Frame = (buf) => buf;', '.ts')).toBe('parseframe');
    expect(extractDefSymbol('declare const SESSION_STORE: Store;', '.ts')).toBe('session_store');
    expect(extractDefSymbol('const { alpha, beta } = opts;', '.ts')).toBeNull();
    expect(extractDefSymbol('export const data: Record<string, unknown> = {};', '.ts')).toBeNull();

    const tsSample = [
      'export const defaultEngine: MvccEngine = createDefaultEngine();',
      '',
      '/** Core snapshot engine. */',
      'export class MvccEngine {',
      '  commit() { return true; }',
      '}',
    ].join('\n');
    const symRange = findSymbolRange(tsSample, '.ts', 'MvccEngine');
    expect(symRange).toEqual({ start: 3, end: 6, exact: true });

    const sig = extractQuerySignals(
      `Users don't expect "Stale snapshot watermark" or 'Invalid WAL frame' when reading \`MvccEngine\` \`\`\`"ignored inside fence"\`\`\``,
    );
    expect(sig.exactStrings).toContain('stale snapshot watermark');
    expect(sig.exactStrings).toContain('invalid wal frame');
    expect(sig.exactStrings).not.toContain('ignored inside fence');
    expect(sig.exactStrings.some((s) => s.includes('expect'))).toBe(false);

    const aliasImps = extractImports(
      `import { reconcileInvoice } from '@/ledger/reconcile';\nimport { auditLog } from '@acme/billing/audit/trail';\n`,
      'apps/web/routes/pay.ts',
      '.ts',
    );
    expect(aliasImps).toEqual(expect.arrayContaining(['ledger/reconcile', 'src/ledger/reconcile', 'reconcile', 'billing/src/audit/trail']));

    const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'favilla-v52-index-'));
    const put = (rel: string, body: string) => {
      fs.mkdirSync(path.dirname(path.join(repo, rel)), { recursive: true });
      fs.writeFileSync(path.join(repo, rel), body, 'utf8');
    };
    try {
      put(
        'src/ledger/reconcile.ts',
        `export interface InvoiceHandler { (id: string): boolean }\nexport const reconcileInvoice: InvoiceHandler = (id) => {\n  if (!id) throw new Error('Invoice sequence mismatch');\n  return true;\n};\n`,
      );
      put(
        'src/routes/checkout.ts',
        `import { reconcileInvoice } from '@/ledger/reconcile';\nexport const submitCheckout: () => boolean = () => reconcileInvoice('inv-1');\n`,
      );
      put(
        'src/routes/refund.ts',
        `import { reconcileInvoice } from '@/ledger/reconcile';\nexport const submitRefund: () => boolean = () => reconcileInvoice('inv-2');\n`,
      );
      for (let i = 0; i < 60; i++) {
        put(`src/misc/mod_${i}.ts`, `export function helperMod${i}(x: number) { return x + ${i}; }\n`);
      }
      forgetCodeIndexes();
      const res = await searchCode(repo, 'Fix "Invoice sequence mismatch" during checkout', {
        limit: 5,
        includeRepoMap: true,
        signal: new AbortController().signal,
      });
      expect(res.hits[0]?.file).toBe('src/ledger/reconcile.ts');
      expect(res.hits.flatMap((h) => [h.file, ...(h.related ?? [])])).toContain('src/routes/checkout.ts');
      expect(res.repoMap).toContain('src/ledger/reconcile.ts (2 importers: invoicehandler, reconcileinvoice)');
    } finally {
      forgetCodeIndexes();
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  it('folds active-epoch superset sub-range reads beyond 6 messages, duplicate check outputs, and 28+ line passing suites', () => {
    const blobs = new Map<string, string>();
    const blobStore = {
      put(raw: string) {
        const id = `blob_${blobs.size + 1}`;
        blobs.set(id, raw);
        return id;
      },
    };
    const mkMsg = (id: string, role: 'user' | 'assistant', parts: Message['parts']): Message => ({
      id,
      role,
      time: 1,
      parts,
    });
    const bigBody = Array.from({ length: 80 }, (_, i) => `${String(i + 1).padStart(4)}  const snapshotLineValue_${i + 1} = ${i} + 100000;`).join('\n');
    const history: Message[] = [
      mkMsg('m0', 'user', [
        {
          type: 'tool_result',
          callId: 'c_sup',
          name: 'read',
          content: bigBody,
          evidence: { reads: [{ path: 'src/engine.ts', ranges: [[1, 80]], total: 80, digest: 'dig1' }] },
        },
      ]),
    ];
    for (let k = 0; k < 10; k++) {
      history.push(mkMsg(`m_${k}`, k % 2 === 0 ? 'assistant' : 'user', [{ type: 'text', text: `step ${k}` }]));
    }
    const subBody = Array.from({ length: 30 }, (_, i) => `${String(i + 20).padStart(4)}  const snapshotLineValue_${i + 20} = ${i + 19} + 100000;`).join('\n');
    const subRead: ToolResultPart = {
      type: 'tool_result',
      callId: 'c_sub',
      name: 'read',
      content: subBody,
      evidence: { reads: [{ path: 'src\\engine.ts', ranges: [[20, 49]], total: 80, digest: 'dig1' }] },
    };
    shapeIncomingResult(subRead, history, 0, blobStore);
    expect(subRead.pruned).toBe(true);
    expect(subRead.content).toContain('Lines 20-49 already shown unchanged in recent read (1-80, call_id=c_sup)');

    // Intervening write must prevent folding
    const historyWithWrite: Message[] = [
      ...history,
      mkMsg('m_w', 'user', [{ type: 'tool_result', callId: 'c_edit', name: 'edit', content: 'ok', evidence: { writes: ['src/engine.ts'] } }]),
    ];
    const subAfterWrite: ToolResultPart = {
      type: 'tool_result',
      callId: 'c_sub2',
      name: 'read',
      content: subBody,
      evidence: { reads: [{ path: 'src/engine.ts', ranges: [[20, 49]], total: 80, digest: 'dig1' }] },
    };
    shapeIncomingResult(subAfterWrite, historyWithWrite, 0, blobStore);
    expect(subAfterWrite.pruned).toBeUndefined();

    // Duplicate check output folds when no mutations intervened
    const checkText = Array.from({ length: 30 }, (_, i) => `check line ${i} ${'x'.repeat(35)}`).join('\n');
    const checkHist: Message[] = [
      mkMsg('mc1', 'user', [{ type: 'tool_result', callId: 'chk_1', name: 'check', content: checkText }]),
    ];
    const checkDup: ToolResultPart = { type: 'tool_result', callId: 'chk_2', name: 'check', content: checkText };
    shapeIncomingResult(checkDup, checkHist, 0, blobStore);
    expect(checkDup.pruned).toBe(true);
    expect(checkDup.content).toContain('Unchanged check output');

    // Medium-sized (32 lines, >1600 chars) passing test run folds middle passing lines
    const medLines = [
      ...Array.from({ length: 5 }, (_, i) => `header ${i} ${'h'.repeat(40)}`),
      ...Array.from({ length: 22 }, (_, i) => ` ✓ test/suite_${i}.test.ts (14 tests) ${10 + i}ms ${'p'.repeat(28)}`),
      ...Array.from({ length: 5 }, (_, i) => `summary ${i} Tests 308 passed (308) [exit 0]`),
    ].join('\n');
    const medShell: ToolResultPart = { type: 'tool_result', callId: 'sh_med', name: 'shell', content: medLines };
    shapeIncomingResult(medShell, [], 0, blobStore);
    expect(medShell.pruned).toBe(true);
    expect(medShell.content).toContain('passing test lines folded (exit 0); full output in recall call_id=sh_med');
  });

  it('early-stops streaming edits batch on missing path, refuses ghost empty-file creation, and partially applies multi-file patches past stale files', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'favilla-v52-fs-'));
    try {
      const streamingMissing = `{"path":"src/missing-target.ts","edits":[{"old_string":"alpha","new_string":"${'b'.repeat(160)}`;
      const probeRes = probeStreamingEditMiss(streamingMissing, dir);
      expect(probeRes.ready).toBe(true);
      expect(probeRes.error).toContain('File not found: src/missing-target.ts');
      expect(probeRes.error).toContain('Stopped streaming edits batch early');

      const files = new FileTracker();
      const ctx = {
        cwd: dir,
        sessionId: 's_v52',
        turn: 1,
        signal: new AbortController().signal,
        files,
        checkpoints: { capture() {} },
      } as unknown as Parameters<typeof editTool.execute>[1];

      const editMiss = await editTool.execute(
        { path: 'src/ghost.ts', old: '', new: '', edits: [{ old: 'foo', new: 'bar' }] },
        ctx,
      );
      expect(editMiss.isError).toBe(true);
      expect(editMiss.content).toContain('File not found: src/ghost.ts');
      expect(fs.existsSync(path.join(dir, 'src/ghost.ts'))).toBe(false);

      // Multi-file patch where a.ts became stale on disk while b.ts is clean
      const aAbs = path.join(dir, 'a.ts');
      const bAbs = path.join(dir, 'b.ts');
      fs.writeFileSync(aAbs, 'export const a = 1;\n', 'utf8');
      fs.writeFileSync(bAbs, 'export const b = 1;\n', 'utf8');
      files.recordRead(aAbs);
      files.recordRead(bAbs);
      // External modification to a.ts makes it stale
      fs.writeFileSync(aAbs, 'export const a = 1;\n// external edit\n', 'utf8');

      const patchInput = [
        '*** Begin Patch',
        '*** Update File: a.ts',
        '@@',
        '-export const a = 1;',
        '+export const a = 2;',
        '*** Update File: b.ts',
        '@@',
        '-export const b = 1;',
        '+export const b = 2;',
        '*** End Patch',
      ].join('\n');
      const patchRes = await patchTool.execute({ patch: patchInput }, ctx);
      expect(patchRes.isError).toBe(true);
      expect(patchRes.content).toContain('Partially applied patch');
      expect(fs.readFileSync(bAbs, 'utf8')).toBe('export const b = 2;\n');
      expect(fs.readFileSync(aAbs, 'utf8')).toContain('// external edit');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
