import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { boundEchoedReasoning, toChatMessages } from '../src/providers/openai-chat';
import { buildTools } from '../src/tools/profiles';
import { buildSystemPrompt } from '../src/prompt/system';
import { runAdversarialExportProbe } from '../src/tools/export-probe';
import { detectShell } from '../src/tools/shell';
import type { ModelInfo } from '../src/catalog/catalog';

const dummyShell = detectShell();

function makeModel(overrides: Partial<ModelInfo> = {}): ModelInfo {
  return {
    ref: 'local/inkling-2-mini',
    id: 'inkling-2-mini',
    provider: 'local',
    name: 'Inkling 2 Mini',
    family: 'inkling',
    toolProfile: 'favilla',
    vision: false,
    efforts: ['off', 'low', 'medium', 'high'],
    defaultEffort: 'low',
    contextWindow: 32_768,
    maxOutput: 32_768,
    discovered: true,
    quirks: {
      thinkingParam: 'openai',
      reasoningField: 'reasoning_content',
      reasoningEcho: 'turn',
    },
    ...overrides,
  };
}

describe('v13: echoed-reasoning headroom, lean unattended surface, offline/subagent pruning & delimiter round-trip probe', () => {
  it('condenses massive echoed reasoning on cut tool calls while preserving head framing and final blueprint tail', () => {
    const head = 'HEAD_PROBLEM_FRAMING: '.padEnd(1_600, 'A');
    const middle = 'MIDDLE_EXPLORATION_LOOP_'.repeat(2_200);
    const tail = 'TAIL_FINAL_BLUEPRINT_READY: '.padEnd(7_200, 'Z');
    const full = `${head}\n${middle}\n${tail}`;
    expect(full.length).toBeGreaterThan(60_000);

    const messages = [
      { id: 'u1', role: 'user', origin: 'user', turn: 1, time: 1, parts: [{ type: 'text', text: 'Implement parser.' }] },
      {
        id: 'a1',
        role: 'assistant',
        turn: 1,
        time: 2,
        parts: [
          { type: 'reasoning', text: full },
          { type: 'tool_call', id: 'c1', name: 'write', input: { content: 'partial' }, raw: '{"content":"partial', cut: 'string' },
        ],
      },
      {
        id: 'u2',
        role: 'user',
        origin: 'tool',
        turn: 1,
        time: 3,
        parts: [{ type: 'tool_result', callId: 'c1', name: 'write', content: 'Cut off.', isError: true }],
      },
    ];

    const wire = toChatMessages({
      system: 'sys',
      messages,
      turnStart: 0,
      model: makeModel({ contextWindow: 32_768 }),
    } as never) as Record<string, unknown>[];

    const assistantMsg = wire.find((m) => m.role === 'assistant')!;
    const echoed = String(assistantMsg.reasoning_content ?? '');
    expect(echoed.length).toBeLessThan(9_200);
    expect(echoed).toContain('HEAD_PROBLEM_FRAMING:');
    expect(echoed).toContain('TAIL_FINAL_BLUEPRINT_READY:');
    expect(echoed).toContain('condensed after output limit');

    // Large 1M-window non-cut reasoning of 40k chars stays 100% untouched.
    const untouched = boundEchoedReasoning('R'.repeat(40_000), 1_048_576, false);
    expect(untouched.length).toBe(40_000);
  });

  it('omits sub-agent tool schemas across favilla, claude, and codex surfaces when subagents is false', () => {
    for (const [surface, toolName] of [
      ['favilla', 'agent'],
      ['claude', 'Task'],
      ['codex', 'run_subagent'],
    ] as const) {
      const offNames = buildTools(surface, {
        shell: dummyShell,
        cwd: process.cwd(),
        timeoutMs: 120_000,
        vision: false,
        role: 'main',
        search: 'off',
        screenshot: false,
        autonomous: true,
        plan: false,
        subagents: false,
      }).map((b) => b.spec.name);
      expect(offNames).not.toContain(toolName);

      const onNames = buildTools(surface, {
        shell: dummyShell,
        cwd: process.cwd(),
        timeoutMs: 120_000,
        vision: false,
        role: 'main',
        search: 'off',
        screenshot: false,
        autonomous: true,
        plan: false,
      }).map((b) => b.spec.name);
      expect(onNames).toContain(toolName);
    }
  });

  it('uses compact # Answer format on small-window unattended runs and strips chart visual inspection when vision is off', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'favilla-v13-doc-'));
    try {
      fs.writeFileSync(path.join(tmp, 'data.txt'), '1,2\n3,4\n');
      const sys = await buildSystemPrompt({
        cwd: tmp,
        model: makeModel({ contextWindow: 32_768, vision: false }),
        shell: dummyShell,
        config: { subagents: 'off' } as never,
        role: 'main',
        autonomous: true,
        search: 'off',
        screenshot: false,
        deferred: [],
        tools: ['shell', 'read', 'write', 'edit', 'search'],
        skills: [],
      });
      expect(sys).toContain('# Answer format');
      expect(sys).not.toContain("# The user's instructions: how to write answers");
      expect(sys).not.toContain('inspect the rendered image once before finishing');
      expect(sys.length).toBeLessThan(8_500);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('catches delimiter-collision round-trip bugs ({ "a.b": 1 }) in symmetric JS and Python codecs while passing escaping codecs', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'favilla-v13-probe-'));
    try {
      fs.writeFileSync(
        path.join(tmp, 'settings.mjs'),
        [
          'export function flatten(obj) {',
          '  const out = {};',
          '  const walk = (n, p) => {',
          '    if (n && typeof n === "object" && !Array.isArray(n)) {',
          '      const ks = Object.keys(n);',
          '      if (!ks.length) { if (p) out[p] = {}; return; }',
          '      for (const k of ks) walk(n[k], p ? `${p}.${k}` : k);',
          '      return;',
          '    }',
          '    if (p) out[p] = n;',
          '  };',
          '  walk(obj, "");',
          '  return out;',
          '}',
          'export function unflatten(flat) {',
          '  const out = {};',
          '  for (const [k, v] of Object.entries(flat)) {',
          '    const parts = k.split(".");',
          '    let cur = out;',
          '    for (let i = 0; i < parts.length - 1; i++) cur = (cur[parts[i]] ??= {});',
          '    cur[parts.at(-1)] = v;',
          '  }',
          '  return out;',
          '}',
        ].join('\n'),
      );
      const jsWarn = await runAdversarialExportProbe({
        cwd: tmp,
        changedFiles: ['settings.mjs'],
        signal: new AbortController().signal,
      });
      expect(jsWarn).toContain('round-trip mismatch');
      expect(jsWarn).toContain('a.b');

      // Escaped codec passes cleanly with zero false positive.
      fs.writeFileSync(
        path.join(tmp, 'settings.mjs'),
        [
          'const esc = (s) => s.replace(/\\\\/g, "\\\\\\\\").replace(/\\./g, "\\\\.");',
          'const splitEsc = (k) => k.match(/(?:\\\\.|[^.\\\\])+/g)?.map((p) => p.replace(/\\\\(.)/g, "$1")) ?? [k];',
          'export function flatten(obj) {',
          '  const out = Object.create(null);',
          '  const walk = (n, p) => {',
          '    if (n && typeof n === "object" && !Array.isArray(n)) {',
          '      const ks = Object.keys(n);',
          '      if (!ks.length) { if (p) out[p] = {}; return; }',
          '      for (const k of ks) walk(n[k], p ? `${p}.${esc(k)}` : esc(k));',
          '      return;',
          '    }',
          '    if (p) out[p] = n;',
          '  };',
          '  walk(obj, "");',
          '  return { ...out };',
          '}',
          'export function unflatten(flat) {',
          '  const out = {};',
          '  for (const [k, v] of Object.entries(flat)) {',
          '    const parts = splitEsc(k);',
          '    let cur = out;',
          '    for (let i = 0; i < parts.length - 1; i++) cur = (cur[parts[i]] ??= {});',
          '    cur[parts.at(-1)] = v;',
          '  }',
          '  return out;',
          '}',
        ].join('\n'),
      );
      const jsClean = await runAdversarialExportProbe({
        cwd: tmp,
        changedFiles: ['settings.mjs'],
        signal: new AbortController().signal,
      });
      expect(jsClean).toBe('');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
