import fs from 'node:fs';
import path from 'node:path';
import type { CheckResult as SharedCheckResult } from '../types';
import { displayPath, isInside, resolvePath, toForward } from '../util/paths';
import { cleanTerminal, oneLine } from '../util/text';
import { beforeTree, changedTests, newGoTests } from './before';
import {
  detectChecks,
  failureBlocks,
  findHoistedNodeBin,
  folderCommand,
  hasProjectManifest,
  nodeBinCmd,
  quoteFor,
  readOutput,
  relatedCommand,
  withFilter,
  type Check,
  type CheckName,
} from './check-detect';
import { clearCommandFailure, recordCommandFailureDelta, unreadFailureSourceSlices } from './failure-context';
import { describeProbe, probeChanges } from './probe';
import { agentEnv, runShell } from './shell';
import { takeSpeculativeCheck } from './speculative-check';
import { foregroundTimeout, type ToolDef } from './types';

export {
  detectChecks,
  failureBlocks,
  findHoistedNodeBin,
  quoteFor,
  readOutput,
  relatedCommand,
  type Check,
  type CheckName,
};

type CheckResult = SharedCheckResult & { timeoutDetail?: string };

export interface CheckInput {
  /** Which checks to run; default types, lint and test (build only when named). */
  only?: CheckName[];
  /** A folder to check instead of the working directory (a package in a monorepo). */
  path?: string;
  /** Run only tests whose name matches (pytest -k, go -run, cargo, vitest/jest -t). */
  filter?: string;
  /** Only the tests the files changed in this session can affect. */
  related?: boolean;
  /** Run on the code as it was before this session's changes, with the session's test files as they are now. */
  before?: boolean;
  /** Explicit test-sensitivity sample: at most two partial-revert runs instead of the automatic old-code run. */
  probe?: boolean;
}

const baselines = new WeakMap<object, Map<string, Set<string>>>();

interface SingleCheckOutcome {
  result: CheckResult;
  scopeNotes: string[];
  told?: string;
  rawFailed?: string;
}

export const checkTool: ToolDef<CheckInput> = {
  kind: 'check',
  readOnly: false,
  title: (i) => `Check${i.only?.length ? ` ${i.only.join(', ')}` : ''}${i.path ? ` in ${i.path}` : ''}${i.filter ? ` (${i.filter})` : ''}`,
  async execute(input, ctx) {
    if (input.before && input.probe) return { content: 'Use before or probe, not both: probe starts from passing current tests.', isError: true };
    const quote = quoteFor(ctx.shell.kind);
    if (input.filter?.includes('"') && (ctx.shell.kind === 'pwsh' || ctx.shell.kind === 'powershell' || ctx.shell.kind === 'cmd'))
      return { content: `A filter with a double quote cannot reach the test runner intact through ${ctx.shell.name}: filter on a part of the name without it.`, isError: true };
    const asked = input.path ? resolvePath(ctx.cwd, input.path) : ctx.cwd;
    if (!fs.existsSync(asked)) return { content: `Folder not found: ${input.path}`, isError: true };
    let root = asked;
    let all = detectChecks(root);
    let within: string | null = null;
    if (path.relative(ctx.cwd, asked) && isInside(ctx.cwd, asked) && !hasProjectManifest(asked)) {
      for (let up = path.dirname(asked); isInside(ctx.cwd, up); up = path.dirname(up)) {
        if (hasProjectManifest(up) || (!path.relative(ctx.cwd, up) && detectChecks(up).length)) {
          root = up;
          all = detectChecks(up);
          within = toForward(path.relative(up, asked));
          break;
        }
        if (up === path.dirname(up)) break;
      }
    }
    const want = input.only?.length ? input.only : ((input.before ? ['test'] : ['types', 'lint', 'test']) as CheckName[]);
    const checks = all.filter((c) => want.includes(c.name));
    const shown = displayPath(ctx.cwd, root);
    if (!checks.length) {
      const offered = all.map((c) => c.name).join(', ');
      return {
        content: offered
          ? `No ${want.join('/')} check here; the project has: ${offered}.`
          : `No checks found in ${shown}: no test, type-check or lint command in package.json, pyproject.toml, go.mod, Cargo.toml or a Makefile. Run the project's commands with the shell.`,
        display: { kind: 'checks', results: [], found: all.map((c) => c.name) },
      };
    }
    const timeoutMs = Math.min(600_000, Math.round((ctx.config.bashTimeoutMs ?? 120_000) * 2.5));
    const env = agentEnv({ ...ctx.childEnv, CI: '1', FORCE_COLOR: '0', NO_COLOR: '1' });
    let runRoot = root;
    if (input.before) {
      const originals = ctx.checkpoints?.originals?.() ?? new Map<string, Buffer | null>();
      if (!originals.size) return { content: 'Nothing has changed in this session yet, so the code as it was is the code as it is: check without before.' };
      const rel = path.relative(ctx.cwd, root);
      if (rel.startsWith('..') || path.isAbsolute(rel)) return { content: 'before works on folders inside the working directory.', isError: true };
      const tree = beforeTree(ctx.cwd, ctx.sessionId, originals);
      if ('error' in tree) return { content: `No copy of the old code to check: ${tree.error}.`, isError: true };
      runRoot = path.join(tree.root, rel);
    }

    const points = ctx.checkpoints as typeof ctx.checkpoints | undefined;
    const changed = input.related && points ? [...new Set(points.turns().flatMap((t) => points.files(t)))].filter((f) => fs.existsSync(f)) : [];

    const executeCheck = async (c: Check): Promise<SingleCheckOutcome | null> => {
      if (ctx.signal.aborted) return null;
      const narrow = (input.related && !input.filter ? relatedCommand(c, root, changed, quote) : null) ?? (within ? folderCommand(c, within, input.filter, quote) : null);
      const scopeNotes: string[] = [];
      if (within && c.name === 'test') {
        scopeNotes.push(
          narrow
            ? `Ran the tests in ${within} with the checks of ${displayPath(ctx.cwd, root)}.`
            : `The tests of ${displayPath(ctx.cwd, root)} cannot be narrowed to ${within}, so they all ran.`,
        );
      }
      if (input.related && c.name === 'test') {
        scopeNotes.push(
          narrow
            ? `Ran only the ${narrow.scope}.`
            : changed.length
              ? 'No narrower run was possible here, so the whole suite ran.'
              : 'Nothing has changed in this session yet, so the whole suite ran.',
        );
      }
      const command = narrow?.command ?? withFilter(c, input.filter, quote);
      const logFile = path.join(ctx.outputDir, `${ctx.callId}-${c.name}.log`);
      ctx.progress(`$ ${command}\n`);
      const cachedRun = !input.before && (ctx.remainingWallMs?.() ?? Infinity) > 25_000 ? await takeSpeculativeCheck(ctx.files, runRoot, command) : null;
      if (cachedRun?.output) ctx.progress(cachedRun.output);
      const run =
        cachedRun ??
        (await runShell(ctx.shell, command, {
          cwd: runRoot,
          timeoutMs: foregroundTimeout(ctx, timeoutMs),
          signal: ctx.signal,
          onData: ctx.progress,
          logFile,
          env: pythonPath(env, c, runRoot),
          memoryGuard: ctx.config.memoryGuard !== false,
        }));
      const ok = run.exitCode === 0 && !run.timedOut;
      const { problems, summary } = readOutput(run.output);
      let logPath = run.logPath;
      if (!logPath) {
        fs.mkdirSync(ctx.outputDir, { recursive: true });
        fs.writeFileSync(logFile, cleanTerminal(run.output));
        logPath = logFile;
      }
      const tail = !ok && !problems.length ? cleanTerminal(run.output).trim().split(/\r?\n/).slice(-12).map((l) => oneLine(l, 300)) : [];
      const stopped = run.stoppedFor ? [`Stopped by Favilla: ${run.stoppedFor}. Check one package or one test at a time (path, filter or related).`] : [];
      const result: CheckResult = {
        name: c.name,
        command,
        ok: ok && !run.stoppedFor,
        durationMs: run.durationMs,
        problems: [...stopped, ...problems, ...tail],
        summary,
        logPath,
        timedOut: run.timedOut || undefined,
      };
      if (run.timeoutDetail) result.timeoutDetail = run.timeoutDetail;
      let told: string | undefined;
      let rawFailed: string | undefined;
      if (!result.ok) {
        rawFailed = run.output;
        if (c.name === 'test') told = failureBlocks(run.output) || undefined;
      }
      return { result, scopeNotes, told, rawFailed };
    };

    const staticChecks = checks.filter((c) => c.name === 'types' || c.name === 'lint');
    const restChecks = checks.filter((c) => c.name !== 'types' && c.name !== 'lint');
    const outcomes: SingleCheckOutcome[] = [];
    if (staticChecks.length >= 2 && !ctx.signal.aborted) {
      const pair = await Promise.all(staticChecks.map((c) => executeCheck(c)));
      for (const item of pair) if (item) outcomes.push(item);
    } else {
      for (const c of staticChecks) {
        if (ctx.signal.aborted) break;
        const item = await executeCheck(c);
        if (item) outcomes.push(item);
      }
    }
    for (const c of restChecks) {
      if (ctx.signal.aborted) break;
      const item = await executeCheck(c);
      if (item) outcomes.push(item);
    }

    const results: CheckResult[] = [];
    const blocks = new Map<CheckResult, string>();
    const rawFailedOutputs = new Map<CheckResult, string>();
    const scopes: string[] = [];
    for (const o of outcomes) {
      results.push(o.result);
      scopes.push(...o.scopeNotes);
      if (o.rawFailed !== undefined) rawFailedOutputs.set(o.result, o.rawFailed);
      if (o.told) blocks.set(o.result, o.told);
    }

    const failed = results.filter((r) => !r.ok);
    const incomplete = ctx.signal.aborted || results.length !== checks.length;
    const cp = ctx.checkpoints as typeof ctx.checkpoints | undefined;
    let base = cp ? baselines.get(cp) : undefined;
    const untouched = !input.before && !!cp && !cp.turns().some((t) => cp.files(t).length);
    if (untouched) {
      base ??= new Map();
      baselines.set(cp, base);
      for (const r of results) base.set(`${r.name}:${r.command}`, new Set(r.ok ? [] : r.problems.map(problemKey)));
    }
    const lines: string[] = [
      ...(input.before ? ["On the code as it was before this session's changes, with your test files as they are now:"] : []),
      incomplete ? `Checks interrupted (${results.length}/${checks.length} completed):` : failed.length ? `${failed.length} of ${results.length} checks failed:` : `All ${results.length} checks passed:`,
    ];
    for (const r of results) {
      lines.push(`${r.ok ? '✓' : '✗'} ${r.name}: ${r.command} (${(r.durationMs / 1000).toFixed(1)} s)${r.timedOut ? ` timed out${r.timeoutDetail ? ` (${r.timeoutDetail})` : ''}` : ''}${r.summary ? ` · ${r.summary}` : ''}`);
      if (!input.before && !incomplete) {
        const key = `${r.name}:${r.command}`;
        if (r.ok) clearCommandFailure(ctx.sessionId, runRoot, key, 'check');
        else if (!r.timedOut) {
          const delta = recordCommandFailureDelta(ctx.sessionId, runRoot, key, rawFailedOutputs.get(r)!, 'check', ctx);
          if (delta) lines.push(delta.trim());
        }
      }
      if (!r.ok) {
        const before = !untouched ? base?.get(`${r.name}:${r.command}`) : undefined;
        for (const p of r.problems) lines.push(`  ${p}${before?.has(problemKey(p)) ? '  (failing before this session changed anything)' : ''}`);
        const told = blocks.get(r);
        if (told) lines.push('  What the failing tests reported:', ...told.split('\n').map((l) => (l ? `    ${l}` : '')));
        lines.push(`  full output: ${r.logPath}`);
      }
    }
    if (untouched && failed.length) lines.push('These failures come from the project as it was: nothing has been changed in this session yet.');
    if (!input.before && rawFailedOutputs.size) {
      const failureSlices = unreadFailureSourceSlices([...rawFailedOutputs.values()].join('\n'), runRoot, ctx);
      if (failureSlices) lines.push(failureSlices);
    }
    lines.push(...scopes);
    const slowTest = results.find((r) => r.name === 'test' && r.durationMs > 60_000);
    if (slowTest && !input.related && !input.filter) lines.push(`The tests took ${Math.round(slowTest.durationMs / 1000)} s. While iterating, check with related: true runs only the tests your changes can affect; run them all once more before finishing.`);
    const skipped = all.filter((c) => !want.includes(c.name)).map((c) => c.name);
    if (skipped.length) lines.push(`Not run: ${skipped.join(', ')} (ask for them with only).`);
    const passed = checks.find((c) => c.name === 'test' && results.some((r) => r.name === 'test' && r.ok));
    const verdict = !input.before && !input.probe && !incomplete && passed && ctx.config.beforeTests === true ? await testsOnOldCode(ctx, root, passed, env) : null;
    if (verdict) lines.push(verdict.text);
    const probe = input.probe ? !failed.length && !incomplete && passed
      ? await probeChanges(ctx, root, results.find((r) => r.name === 'test' && r.ok)!.command)
      : { results: [], skipped: 'Current checks did not pass or no test command ran; no probe ran.' } : undefined;
    if (probe) lines.push(describeProbe(probe));
    return {
      content: lines.join('\n'),
      isError: failed.length > 0 || incomplete,
      display: { kind: 'checks', results, found: all.map((c) => c.name), ...(input.before ? { before: true } : {}), ...(incomplete ? { incomplete: true } : {}), ...(probe ? { probe } : {}), ...(verdict ? { verdict: { kind: verdict.kind, files: verdict.files } } : {}) },
    };
  },
};

export type TestVerdict = 'catches' | 'pass-before' | 'no-build';

const judged = new WeakMap<object, Set<string>>();

function runnerCmdInBeforeTree(c: Check, beforeRunRoot: string): string {
  if (c.runner !== 'vitest' && c.runner !== 'jest') return '';
  const pkgBinRel = c.runner === 'vitest' ? 'vitest/vitest.mjs' : 'jest/bin/jest.js';
  const inTree = findHoistedNodeBin(beforeRunRoot, pkgBinRel);
  if (inTree) return nodeBinCmd(beforeRunRoot, inTree);
  if (c.binAbs && fs.existsSync(c.binAbs)) {
    const fwd = toForward(c.binAbs);
    return `node ${/\s/.test(fwd) ? `"${fwd}"` : fwd}`;
  }
  return c.bin ?? `npx --no-install ${c.runner}`;
}

async function testsOnOldCode(
  ctx: Parameters<ToolDef['execute']>[1],
  root: string,
  c: Check,
  env: NodeJS.ProcessEnv,
): Promise<{ text: string; kind: TestVerdict; files: string[] } | null> {
  const cp = ctx.checkpoints as typeof ctx.checkpoints | undefined;
  if (!cp?.originals) return null;
  const originals = cp.originals();
  const { files, key } = changedTests(ctx.cwd, originals);
  const mine = files.map((f) => path.join(ctx.cwd, f)).filter((abs) => !path.relative(root, abs).startsWith('..'));
  if (!mine.length) return null;
  let seen = judged.get(cp);
  if (!seen) judged.set(cp, (seen = new Set()));
  if (seen.has(key)) return null;
  seen.add(key);
  const rel = mine.map((abs) => path.relative(root, abs).replace(/\\/g, '/'));
  const quote = quoteFor(ctx.shell.kind);
  const tree = beforeTree(ctx.cwd, ctx.sessionId, originals);
  if ('error' in tree) return null;
  const cwd = path.join(tree.root, path.relative(ctx.cwd, root));
  let command: string | null = null;
  switch (c.runner) {
    case 'go': {
      const pkgs = [...new Set(rel.filter((f) => f.endsWith('_test.go')).map((f) => `./${path.posix.dirname(f)}`))];
      const names = new Set<string>();
      for (const abs of mine.filter((f) => f.endsWith('_test.go'))) for (const n of newGoTests(originals.get(abs)?.toString('utf8') ?? null, fs.readFileSync(abs, 'utf8'))) names.add(n);
      if (pkgs.length) command = `go test -count=1 ${names.size ? `-run ${quote(`^(${[...names].join('|')})$`)} ` : ''}${pkgs.join(' ')}`;
      break;
    }
    case 'vitest':
      command = `${runnerCmdInBeforeTree(c, cwd)} run ${rel.map(quote).join(' ')}`;
      break;
    case 'jest':
      command = `${runnerCmdInBeforeTree(c, cwd)} ${rel.map(quote).join(' ')}`;
      break;
    case 'node-test':
      command = `node --test ${rel.map(quote).join(' ')}`;
      break;
    case 'pytest': {
      const py = rel.filter((f) => f.endsWith('.py'));
      if (py.length) command = `${c.command} ${py.map(quote).join(' ')}`;
      break;
    }
  }
  if (!command) return null;
  ctx.progress(`$ ${command}   (on the code before this session's changes)\n`);
  const logFile = path.join(ctx.outputDir, `${ctx.callId}-before.log`);
  const run = await runShell(ctx.shell, command, { cwd, timeoutMs: foregroundTimeout(ctx, 180_000), signal: ctx.signal, env: pythonPath(env, c, cwd), logFile, memoryGuard: ctx.config.memoryGuard !== false });
  if (run.timedOut || run.stoppedFor || ctx.signal.aborted) return null;
  const out = cleanTerminal(run.output);
  const named = files.join(', ');
  if (run.exitCode === 0) return { kind: 'pass-before', files, text: `Your tests in ${named} also pass on the code as it was before this session's changes (${command}), so they do not catch what you fixed: a test for a fix fails without it and passes with it.` };
  if (/\[build failed\]|\bundefined: |cannot find package|SyntaxError|Cannot find module|ModuleNotFoundError|ImportError|error TS\d+/.test(out))
    return { kind: 'no-build', files, text: `Your tests in ${named} do not build on the code as it was before this session's changes (they use what the change adds), so whether they catch the fix is not known.` };
  return { kind: 'catches', files, text: `Your tests in ${named} fail on the code as it was before this session's changes and pass now: they catch what you fixed.` };
}

function problemKey(line: string): string {
  return line
    .replace(/\(\d+(\.\d+)?\s*m?s\)/g, '')
    .replace(/0x[0-9a-f]+/gi, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function pythonPath(env: NodeJS.ProcessEnv, c: Check, cwd: string): NodeJS.ProcessEnv {
  return c.runner === 'pytest' ? { ...env, PYTHONPATH: [cwd, env.PYTHONPATH].filter(Boolean).join(path.delimiter) } : env;
}
