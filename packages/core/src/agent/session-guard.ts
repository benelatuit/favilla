import os from 'node:os';
import path from 'node:path';
import type { FavillaConfig } from '../config/config';
import type { SessionContext } from './session-context';
import type {
  AgentEventBody,
  Message,
  PermissionDecision,
  PermissionRequest,
  Question,
  QuestionRequest,
} from '../types';
import type { ToolBinding } from '../tools/types';
import {
  guardLine,
  guardShell,
  guardSubcommands,
  localPathVerdicts,
  outsideArgs,
  outsidePath,
  splitCommands,
  userNamedRoots,
  withoutHereText,
  words,
  type GuardContext,
} from '../guard/guard';
import { outsideDirectory } from '../guard/local-paths';
import { explicitlyRequested, type Catastrophe } from '../guard/catastrophe';
import { catastropheRefusal } from '../guard/i18n';
import { scratchDir } from '../prompt/system';
import { assetsDir, isInside, normalizeForCompare, readSelector, resolvePath } from '../util/paths';
import { capture } from '../util/proc';
import { Deferred } from '../util/async';
import { newId } from '../util/id';

const ISOLATED_TEMP_DIR = /(?:[\\/]\.favilla(?:-[\w-]+)?[\\/]|[\\/]favilla[-_][\w-]+|[\\/]eval[-_]tmp)/i;

/** True when `dir` is a dedicated sandboxed temp folder rather than the host OS's shared `%TEMP%` / `/tmp`. */
export function isIsolatedTempDir(dir: string = os.tmpdir()): boolean {
  return Boolean(dir) && ISOLATED_TEMP_DIR.test(dir);
}

export function shellMutatesDirs(command: string, cwd: string, dirs: string[], shell: GuardContext['shell']): boolean {
  if (!dirs.length) return false;
  const hitDir = (raw: string) => {
    if (!raw || raw.startsWith('-')) return false;
    const expanded = raw.replace(/^(?:\$\{?HOME\}?|%USERPROFILE%|\$env:USERPROFILE)(?=[\\/]|$)/i, os.homedir());
    const abs = resolvePath(cwd, expanded);
    return dirs.some((d) => isInside(d, abs) || isInside(abs, d));
  };
  const cleaned =
    shell === 'cmd' || shell === 'powershell'
      ? (guardLine(command, shell) ?? command)
      : withoutHereText(guardLine(command, shell) ?? command);
  const fragments = [cleaned, ...(guardSubcommands(cleaned, shell) ?? [])];
  for (const frag of fragments) {
    for (const seg of splitCommands(frag, shell)) {
      const ws = words(seg);
      let prev = '';
      for (const w of ws) {
        if (/^\d*>>?/.test(w)) {
          const target = w.replace(/^\d*>>?/, '');
          if (target && hitDir(target)) return true;
        } else if (/^\d*>>?$/.test(prev) && hitDir(w)) {
          return true;
        }
        prev = w;
      }
      while (ws.length && /^(?:sudo|doas|env|nohup|time|command|exec|\w+=\S*)$/.test(ws[0])) ws.shift();
      const cmd = path.basename(ws[0] ?? '').replace(/\.(?:exe|cmd|bat)$/i, '').toLowerCase();
      const mutator =
        /^(?:rm|rmdir|rd|del|erase|rimraf|trash|remove-item|ri|mv|move|move-item|cp|copy|copy-item|chmod|chown|icacls|takeown|ln|mklink|touch|mkdir|md|tee|git)$/.test(cmd) ||
        (/^(?:sed|perl)$/.test(cmd) && ws.some((a) => /^-[a-zA-Z]*i/.test(a)));
      if (mutator && ws.slice(1).some((a) => hitDir(a.replace(/^(?:-[-\w]*|\w+)=/, '')))) return true;
    }
  }
  return false;
}

export interface SessionGuardHost {
  readonly meta: { cwd: string };
  readonly config: FavillaConfig;
  readonly dataDir: string;
  readonly shell: { kind: string };
  readonly interactive: boolean;
  readonly present: boolean;
  readonly parent?: SessionGuardHost;
  readonly messages: Message[];
  readonly status: SessionContext['status'];
  readonly controller: AbortController | null;
  commonWorktree?: Promise<string | undefined>;
  readonly sessionAllows: Set<string>;
  readonly approvedOutsideRoots: Set<string>;
  readonly permissionWaits: Map<string, Deferred<PermissionDecision>>;
  readonly questionWaits: Map<string, Deferred<Record<string, string> | null>>;
  readonly planWaits: Map<string, Deferred<{ approved: boolean; feedback?: string }>>;
  readonly open: {
    permissions: Map<string, PermissionRequest>;
    questions: Map<string, QuestionRequest>;
    plans: Map<string, { id: string; plan: string }>;
  };
  readonly children: Set<{ respondPermission(id: string, decision: PermissionDecision): boolean }>;
  turnUserText(): string;
  setStatus(status: SessionContext['status'], detail?: string): void;
  emit(body: AgentEventBody): void;
  requestPermission(r: Omit<PermissionRequest, 'id'>, opts?: { always?: boolean }, asker?: SessionGuardHost): Promise<PermissionDecision>;
}

export function checkSessionLocalPaths(
  host: SessionGuardHost,
  b: ToolBinding,
  input: Record<string, unknown>,
  tool: string,
  title: string,
): Promise<string | null> | string | null {
  if (b.def.kind === 'read' && typeof input.path === 'string' && readSelector(input.path).path !== input.path)
    input = { ...input, path: undefined, paths: [...(Array.isArray(input.paths) ? input.paths : []), input.path] };
  const workspace = host.meta.cwd;
  const confined = !!host.config.confine;
  const scratch = scratchDir(workspace);
  const cwd = typeof input.workdir === 'string' ? resolvePath(workspace, input.workdir) : workspace;
  const shell = guardShell(host.shell.kind as never);
  const own = [scratch, ...['jobs', 'outputs', 'downloads'].map((dir) => path.join(host.dataDir, dir))];
  const tmpDir = os.tmpdir();
  if (confined && isIsolatedTempDir(tmpDir) && !isInside(tmpDir, workspace)) own.push(tmpDir);
  if (host.config.skills !== false) {
    const skillDirs = [
      path.join(assetsDir(), 'skills'),
      ...(!confined ? ['.agents', '.claude'].map((dir) => path.join(os.homedir(), dir, 'skills')) : []),
    ];
    if (
      b.def.readOnly ||
      (!confined && b.def.kind === 'shell' && typeof input.command === 'string' && !shellMutatesDirs(input.command, cwd, skillDirs, shell))
    ) {
      own.push(...skillDirs);
    }
  }
  const card = { tool, title, detail: typeof input.command === 'string' ? input.command : title };
  const verdicts = localPathVerdicts(b.def.kind, input, { cwd, workspace, shell, own });
  const outside = (roots: string[]) =>
    outsideArgs(input, workspace, workspace, roots, !confined, b.def.kind) ??
    (b.def.kind === 'shell' && typeof input.command === 'string'
      ? outsidePath(input.command, cwd, workspace, roots, shell, !confined)
      : null);
  const hit = outside(own);
  if (hit && confined) return `This run stays inside its folder (${workspace}), and ${hit} is outside it. Use ${scratch} for temporary files.`;
  if (!hit && !verdicts.length) return null;
  return (async () => {
    for (const v of verdicts) {
      if ((await host.requestPermission({ ...card, rule: v.rule!, reason: v.reason!, once: true }, { always: true })) === 'deny')
        return `Not run: ${v.reason} Search inside ${workspace} instead.`;
    }
    if (!hit) return null;
    let owner: SessionGuardHost = host;
    while (owner.parent) owner = owner.parent;
    const mode = owner.config.guard?.mode;
    if (owner.interactive && mode === 'off') return null;
    if (mode === 'block' && !b.def.readOnly) return catastropheRefusal(`${hit} is outside the workspace (${workspace}).`);
    const named = userNamedRoots(owner.messages, owner.meta.cwd);
    host.commonWorktree ??= capture('git', ['worktree', 'list', '--porcelain', '-z'], { cwd: workspace, timeoutMs: 4000 }).then((r) => {
      if (r.code !== 0 || r.stdout.split('\0').includes('bare')) return;
      const dirs = r.stdout
        .split('\0')
        .filter((s) => s.startsWith('worktree '))
        .map((s) => path.resolve(s.slice(9)));
      const root = dirs[0];
      if (!root || !outsideDirectory(root, workspace, workspace) || normalizeForCompare(root) === normalizeForCompare(os.tmpdir())) return;
      return dirs.some((d) => isInside(d, workspace)) ? root : undefined;
    });
    const common = await host.commonWorktree;
    const roots = [...own, ...named, ...(common ? [common] : [])];
    if (owner.interactive && mode !== 'block' && b.def.readOnly) roots.push(...owner.approvedOutsideRoots);
    const target = outside(roots);
    if (!target) return null;
    const reason = `${target} is outside the workspace (${workspace}) and was not named by the user.`;
    if (!owner.interactive || mode === 'block') return catastropheRefusal(reason);
    const rule = b.def.readOnly ? 'outside-workspace-read' : 'outside-workspace-write';
    const decision = await owner.requestPermission({ ...card, reason, rule }, {}, host);
    if (decision === 'allow_session') {
      const base = outsideArgs(input, workspace, workspace, roots, true, b.def.kind) ? workspace : cwd;
      const dir = outsideDirectory(target, base, workspace);
      if (dir && !outside([...roots, dir])) owner.approvedOutsideRoots.add(dir);
    }
    return decision === 'deny' ? catastropheRefusal(reason) : null;
  })();
}

export async function showSessionPermission(
  host: SessionGuardHost,
  r: Omit<PermissionRequest, 'id'>,
  asker: SessionGuardHost,
): Promise<PermissionDecision> {
  const request: PermissionRequest = { ...r, id: newId('p') };
  const d = new Deferred<PermissionDecision>();
  host.permissionWaits.set(request.id, d);
  const stopped = asker === host ? undefined : asker.controller?.signal;
  const withdraw = () => {
    if (host.permissionWaits.delete(request.id)) d.resolve('deny');
  };
  stopped?.addEventListener('abort', withdraw, { once: true });
  if (stopped?.aborted) withdraw();
  host.open.permissions.set(request.id, request);
  const prev = host.status;
  host.setStatus('waiting', 'permission');
  host.emit({ type: 'permission.request', request });
  const answer = await d.promise;
  const decision = r.once && answer === 'allow_session' ? 'allow' : answer;
  stopped?.removeEventListener('abort', withdraw);
  host.open.permissions.delete(request.id);
  host.emit({ type: 'permission.resolved', id: request.id, decision });
  if (host.status === 'waiting') host.setStatus(prev === 'waiting' ? 'running' : prev);
  return decision;
}

export async function decideSessionCatastrophe(
  host: SessionGuardHost,
  risks: Catastrophe[],
  card: Pick<PermissionRequest, 'tool' | 'title' | 'detail'>,
  confirm: (r: Omit<PermissionRequest, 'id'>) => Promise<PermissionDecision>,
): Promise<{ refusal?: string; asked: boolean }> {
  let owner: SessionGuardHost = host;
  while (owner.parent) owner = owner.parent;
  const said = owner.turnUserText();
  const needsAnswer = risks.filter(
    (r) => !explicitlyRequested(said, r, { cwd: owner.meta.cwd, workspace: owner.meta.cwd, shell: guardShell(host.shell.kind as never) }),
  );
  if (!needsAnswer.length) return { asked: false };
  const reason = needsAnswer.map((r) => r.reason).join('\n');
  const decision = await confirm({ ...card, reason, rule: 'catastrophe', once: true });
  return decision === 'deny' ? { refusal: catastropheRefusal(reason), asked: true } : { asked: true };
}

export async function askSessionUser(host: SessionGuardHost, questions: Question[]): Promise<Record<string, string> | null> {
  if (host.parent || !host.interactive) return null;
  const id = newId('q');
  const d = new Deferred<Record<string, string> | null>();
  host.questionWaits.set(id, d);
  host.open.questions.set(id, { id, questions });
  host.setStatus('waiting', 'question');
  host.emit({ type: 'question.request', request: { id, questions } });
  const answers = await d.promise;
  host.open.questions.delete(id);
  host.emit({ type: 'question.resolved', id });
  host.setStatus('running');
  return answers;
}

export async function requestSessionPlanApproval(
  host: SessionGuardHost,
  plan: string,
): Promise<{ approved: boolean; feedback?: string } | null> {
  if (host.parent || !host.interactive) return null;
  const id = newId('a');
  const d = new Deferred<{ approved: boolean; feedback?: string }>();
  host.planWaits.set(id, d);
  host.open.plans.set(id, { id, plan });
  host.setStatus('waiting', 'plan');
  host.emit({ type: 'plan.request', id, plan });
  const verdict = await d.promise;
  host.open.plans.delete(id);
  host.emit({ type: 'plan.resolved', id, approved: verdict.approved });
  host.setStatus('running');
  return verdict;
}
