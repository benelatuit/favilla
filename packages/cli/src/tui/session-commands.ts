import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { useApp } from 'ink';
import type { FileContent, DiffFile, Effort, ImagePart, Message, ModelInfo, Session } from '@favilla/core';
import { appPath, findRoot, homePath, makeDiff, sameContent, toForward, withImages } from '@favilla/core';
import { type Seed } from './editor';
import { contextLines, diffLines, fmtAgo, fmtTokens } from './format';
import { added as plus, paint, removed as minus } from './theme';
import { t } from './i18n';
import { clip } from './text';
import { PROMPTS, expandCustom, loadCustomCommands } from './commands';
import { personaCommand } from './persona';
import { presetCommand } from './preset';
import { transcriptLines, transcriptMarkdown, userText } from './transcript';
import { copyText } from './clipboard';
import { type ChildView, type Picker } from './views';
import { formatUsageBlock } from './hud';
import { settingsCommands, type SettingsContext } from './slash-settings';
import { formatHelp } from './help';
import { openJobs, type OpenPager } from './jobs-view';

export interface EditTarget { messageId: string; undo: boolean; replace: boolean; n: number }
interface CommandContext extends SettingsContext {
  app: ReturnType<typeof useApp>;
  children: Map<string, ChildView>;
  setEditing: (target: EditTarget) => void;
  setSeed: (seed: Seed) => void;
  openPager: OpenPager;
  push: (...texts: string[]) => void;
  switchTo: (next: Session, intro?: string[]) => void;
  customs: ReturnType<typeof loadCustomCommands>;
  allCommands: { name: string; detail: string }[];
  prepare: (text: string, images: ImagePart[]) => { text: string; images: ImagePart[] };
  lastFailed: { current: boolean };
  quit: () => void;
}

export function sessionCommands(context: CommandContext) {
  const { rt, session, width, app, notice, setPicker, children, setEditing, setSeed, openPager,
    push, switchTo, customs, allCommands, prepare, lastFailed, quit } = context;
  const { openSettings, statusLines, openVoice, rename } = settingsCommands(context);
  const meta = session.meta;
  /** Open a file in $VISUAL / $EDITOR (Notepad on Windows); the terminal is handed over until it closes. */
  async function editFile(file: string): Promise<boolean> {
    const editor = process.env.VISUAL || process.env.EDITOR || (process.platform === 'win32' ? 'notepad' : 'vi');
    try {
      await app.suspendTerminal(async () => {
        // On Windows the editor is found through the shell, so the path is quoted for it.
        const win = process.platform === 'win32';
        spawnSync(editor, [win ? `"${file}"` : file], { stdio: 'inherit', shell: win });
      });
      return true;
    } catch (e) {
      notice('warn', t('Could not open the editor {e}: {n}', { e: editor, n: (e as Error).message }));
      return false;
    }
  }

  async function externalEdit(text: string): Promise<string | null> {
    const file = path.join(os.tmpdir(), `favilla-prompt-${process.pid}.md`);
    fs.writeFileSync(file, text);
    try {
      return (await editFile(file)) ? fs.readFileSync(file, 'utf8').replace(/\s+$/, '') : null;
    } finally {
      fs.rmSync(file, { force: true });
    }
  }

  /** The rule files the model reads: yours for every project, and this project's at its root. */
  function openRules(): void {
    const global = appPath('AGENTS.md');
    const root = findRoot(session.meta.cwd);
    const known = ['AGENTS.md', 'CLAUDE.md', '.favilla/AGENTS.md'].map((n) => path.join(root, n)).find((f) => fs.existsSync(f));
    const project = known ?? path.join(root, 'AGENTS.md');
    const state = (f: string) => (fs.existsSync(f) ? t('{n} lines', { n: fs.readFileSync(f, 'utf8').split('\n').length }) : t('new file'));
    setPicker({
      title: t('Rules'),
      hint: t('enter opens it in your editor · the agent reads it again when you close it'),
      options: [
        { label: t('Yours, for every project'), detail: `${homePath(global)} · ${state(global)}`, value: global },
        { label: t('This project'), detail: `${homePath(project)} · ${state(project)}`, value: project },
      ],
      onPick: async (file) => {
        if (!fs.existsSync(file)) {
          fs.mkdirSync(path.dirname(file), { recursive: true });
          fs.writeFileSync(file, '');
        }
        const before = fs.readFileSync(file, 'utf8');
        if (!(await editFile(file))) return;
        const after = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
        if (!after.trim() && !before.trim()) fs.rmSync(file, { force: true });
        if (after === before) return notice('info', t('The rules did not change.'));
        await session.reloadRules();
        notice('info', t('Rules saved; the agent follows them from its next step.'));
      },
    });
  }

  function lastAnswer(): string {
    const m = [...session.messages].reverse().find((x) => x.role === 'assistant' && x.parts.some((p) => p.type === 'text' && p.text.trim()));
    return m ? m.parts.filter((p) => p.type === 'text').map((p) => (p as { text: string }).text).join('\n\n').trim() : '';
  }

  async function openRewind(): Promise<void> {
    const users = session.messages.filter((m) => m.role === 'user' && m.origin === 'user' && !m.replay);
    if (!users.length) return notice('info', t('No earlier messages in this session.'));
    const turns = session.checkpoints.turns();
    const paths = new Set<string>();
    const counts = new Map<string, number>();
    for (const turn of turns.reverse()) {
      for (const c of await session.turnChangesAsync(turn)) paths.add(c.path);
      counts.set(turn, paths.size);
    }
    const changedFrom = (m: Message) => counts.get(m.turn ?? '') ?? 0;
    const list = users.map((m, i) => ({ m, n: i + 1 })).reverse();
    setPicker({
      title: t('Go back to an earlier message'),
      hint: t('enter chooses · esc closes'),
      options: list.map(({ m, n }) => {
        const changed = changedFrom(m);
        return { label: `${n}. ${clip(userText(m).replace(/\s+/g, ' '), Math.max(20, width - 40))}`, detail: [fmtAgo(m.time), changed ? t('{n} files changed since', { n: changed }) : ''].filter(Boolean).join(' · '), value: m.id };
      }),
      onPick: (id) => {
        const hit = list.find((x) => x.m.id === id)!;
        const changed = changedFrom(hit.m);
        // Sent again in place, the conversation after it goes; in a new branch, it stays beside it.
        const actions = [
          ...(changed ? [{ label: t('Edit and send again, putting back the {n} files changed since', { n: changed }), value: 'undo' }] : []),
          { label: changed ? t('Edit and send again, leaving the files as they are') : t('Edit and send again'), value: 'keep' },
          ...(changed ? [{ label: t('Edit and send in a new branch, putting back the {n} files changed since', { n: changed }), value: 'branch-undo' }] : []),
          { label: changed ? t('Edit and send in a new branch, leaving the files as they are') : t('Edit and send in a new branch'), value: 'branch-keep' },
          { label: t('Branch after this exchange: a new session continues from its answer'), value: 'after' },
        ];
        setPicker({
          title: t('Message {n}', { n: hit.n }),
          hint: t('Sent again, the conversation after it goes; a new branch keeps it.'),
          options: actions,
          onPick: async (how) => {
            if (how === 'after') {
              try {
                const { session: branch } = await rt.branch(session, id, 'after');
                switchTo(branch, [paint('violet', `⎇ ${t('New branch after message {n}; /resume returns to the original.', { n: hit.n })}`)]);
              } catch (e) {
                notice('error', (e as Error).message);
              }
              return;
            }
            const original = withImages(structuredClone(hit.m), rt.store.blobs, true);
            const imgs = original.parts.filter((p): p is ImagePart => p.type === 'image' && !!p.data);
            setEditing({ messageId: id, undo: how.endsWith('undo'), replace: !how.startsWith('branch'), n: hit.n });
            setSeed({ text: userText(hit.m), images: imgs, nonce: Date.now() });
          },
        });
      },
    });
  }

  async function sessionDiff(): Promise<DiffFile[]> {
    // Each file once: as it was before the session first touched it, and as it is after the last change.
    const byPath = new Map<string, { before: FileContent; after: FileContent }>();
    for (const turn of session.checkpoints.turns())
      for (const c of await session.turnChangesAsync(turn)) {
        const cur = byPath.get(c.path);
        byPath.set(c.path, { before: cur ? cur.before : c.before, after: c.after });
      }
    return [...byPath.entries()].filter(([, v]) => !sameContent(v.before, v.after)).map(([p, v]) => makeDiff(p, v.before, v.after, v.before === null ? 'add' : v.after === null ? 'delete' : 'update'));
  }

  function openAgents(): void {
    const live = [...children.values()];
    const stored = rt.store.list({ children: true }).filter((m) => m.parentId === session.id);
    const ids = new Set([...live.map((c) => c.sessionId), ...stored.map((m) => m.id)]);
    if (!ids.size) return notice('info', t('No sub-agents in this session yet.'));
    const options = [...ids].map((id) => {
      const c = live.find((x) => x.sessionId === id);
      const m = stored.find((x) => x.id === id);
      const state = c ? (c.activity === 'done' ? t('done') : t('working')) : t('done');
      return { label: clip(c?.description ?? m?.title ?? id, 50), detail: [state, c ? t('{n} steps', { n: c.steps.length }) : '', c?.model ?? m?.model ?? '', m ? fmtAgo(m.updated) : ''].filter(Boolean).join(' · '), value: id };
    });
    setPicker({
      title: t('Sub-agents'),
      options,
      onPick: (id) => {
        const child = session.descendant(id);
        const messages = child?.messages ?? rt.store.load(id)?.messages ?? [];
        const title = options.find((o) => o.value === id)?.label ?? id;
        openPager(`⎇ ${title}`, transcriptLines(messages, rt.store.blobs, width - 1, child?.meta.cwd ?? stored.find(m => m.id === id)?.cwd ?? meta.cwd), 'end');
      },
    });
  }

  async function command(line: string, images: ImagePart[]): Promise<void> {
    const [cmd, ...rest] = line.split(/\s+/);
    const arg = rest.join(' ').trim();
    const custom = customs.find((c) => c.name === cmd);
    if (custom) {
      const msg = prepare(expandCustom(custom, arg), images);
      session.send(msg.text, msg.images).catch((e) => notice('error', (e as Error).message));
      return;
    }
    switch (cmd) {
      case '/exit':
      case '/quit':
        return quit();
      case '/help':
        return push(formatHelp(allCommands, width));
      case '/model': {
        if (arg) return switchModel(arg);
        const options: Picker['options'] = [];
        const ready = rt.catalog.providers().filter((p) => rt.catalog.isConfigured(p));
        let timer: NodeJS.Timeout | undefined;
        await Promise.race([Promise.all(ready.map((p) => rt.catalog.discover(p.id).catch(() => []))), new Promise((r) => (timer = setTimeout(r, 2000)))]);
        clearTimeout(timer);
        for (const p of ready) {
          let models: ModelInfo[] = [];
          try {
            models = rt.catalog.models(p.id);
          } catch {
            /* removed meanwhile */
          }
          for (const m of models) options.push({ label: m.ref, detail: `${fmtTokens(m.contextWindow)} · ${m.name}${m.ref === session.modelInfo.ref ? ` · ${t('current')}` : ''}`, value: m.ref });
        }
        if (!options.length) return notice('warn', t('No configured providers. Use /login or set an API key.'));
        return setPicker({ title: t('Switch model'), options, onPick: (v) => switchModel(v) });
      }
      case '/effort': {
        const efforts = session.modelInfo.efforts;
        if (!efforts.length) return notice('info', t('This model has no reasoning effort setting.'));
        const apply = (v: Effort) => {
          session.setEffort(v);
          push(paint('faint', `${t('effort')} → ${v}`));
        };
        if (arg) {
          if (!efforts.includes(arg as Effort)) return notice('warn', `${t('effort')}: ${efforts.join(' · ')}`);
          return apply(arg as Effort);
        }
        return setPicker({ title: t('Reasoning effort'), options: efforts.map((x) => ({ label: x, value: x, detail: x === meta.effort ? t('current') : undefined })), onPick: (v) => apply(v as Effort) });
      }
      case '/plan': {
        const word = arg.toLowerCase();
        if (word && word !== 'on' && word !== 'off' && word !== 'plan' && word !== 'build' && word !== 'default') {
          return notice('warn', `${t('mode')}: ${t('plan')} · ${t('default')}`);
        }
        const next = word === 'on' || word === 'plan' ? 'plan' : word === 'off' || word === 'build' || word === 'default' ? 'build' : meta.mode === 'plan' ? 'build' : 'plan';
        session.setMode(next);
        return push(paint('faint', `${t('mode')} → ${next === 'plan' ? t('plan') : t('default')}`));
      }
      case '/rewind':
        return openRewind();
      case '/fork':
      case '/branch': {
        const last = [...session.messages].reverse().find((m) => m.role === 'user' && m.origin === 'user');
        if (!last) return notice('info', t('Nothing to copy yet.'));
        try {
          const branch = await rt.fork(session, last.id, 'after');
          switchTo(branch, [paint('violet', `⎇ ${t('Continuing in a copy of “{t}”; /resume returns to the original.', { t: clip(session.meta.title || t('untitled'), 40) })}`)]);
        } catch (e) {
          notice('error', (e as Error).message);
        }
        return;
      }
      case '/diff': {
        const diff = await sessionDiff();
        if (!diff.length) return notice('info', t('This session has not changed any files (in this run).'));
        const added = diff.reduce((n, f) => n + f.added, 0);
        const removed = diff.reduce((n, f) => n + f.removed, 0);
        return openPager(`${t('Changes in this session')}  ${plus(added)} ${minus(removed)}`, diffLines(diff, width - 1, 0, meta.cwd), 'top');
      }
      case '/transcript':
        return openPager(t('Transcript'), transcriptLines(session.messages, rt.store.blobs, width - 1, meta.cwd), 'end');
      case '/agents':
        return openAgents();
      case '/rules':
      case '/memory':
        return openRules();
      case '/persona': {
        const done = personaCommand(arg, session.meta.cwd);
        push(done.text);
        if (done.changed) await session.reloadRules();
        return;
      }
      case '/preset': {
        const done = presetCommand(arg, session.meta.cwd);
        push(done.text);
        if (done.changed) await session.reloadRules();
        return;
      }
      case '/copy': {
        const text = lastAnswer();
        if (!text) return notice('info', t('No answer to copy yet.'));
        return notice('info', (await copyText(text)) ? t('Copied the last answer ({n} characters).', { n: text.length }) : t('Could not reach the clipboard.'));
      }
      case '/export': {
        const title = (session.meta.title || 'session').replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-|-$/g, '').slice(0, 40) || 'session';
        const file = arg ? path.resolve(session.meta.cwd, arg) : appPath('exports', `${title}-${session.id}.md`);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, transcriptMarkdown(session.messages, rt.store.blobs, session.meta));
        return notice('info', t('Saved the conversation to {n}', { n: toForward(file) }));
      }
      case '/context':
        return push(contextLines(session.contextReport(), width).join('\n'));
      case '/status':
        return push(statusLines().join('\n'));
      case '/settings':
        return openSettings();
      case '/jobs':
        return openJobs(session, setPicker, openPager, notice);
      case '/voice':
        return openVoice();
      case '/rename':
        return rename(arg);
      case '/retry': {
        if (!lastFailed.current) return notice('info', t('Nothing to try again: the last turn did not fail.'));
        lastFailed.current = false;
        session.retry()?.catch((e) => notice('error', (e as Error).message));
        return;
      }
      case '/compact': {
        if (session.messages.filter((m) => !m.replay).length < 2) return notice('info', t('No earlier messages in this session.'));
        push(paint('faint', `~ ${t('compacting…')}`));
        await session.compact('manual');
        return;
      }
      case '/review':
      case '/init': {
        const msg = prepare(cmd === '/review' ? PROMPTS.review(arg) : PROMPTS.init(), images);
        session.send(msg.text, msg.images).catch((e) => notice('error', (e as Error).message));
        return;
      }
      case '/undo': {
        const turns = session.checkpoints.turns();
        let target: string | undefined;
        for (let i = turns.length - 1; i >= 0; i--) {
          if ((await session.turnChangesAsync(turns[i])).length > 0) {
            target = turns[i];
            break;
          }
        }
        if (!target) return notice('info', t('No file changes to undo.'));
        const restored = await session.undoFiles(target);
        if (!restored.length) return notice('info', t('No file changes to undo.'));
        return push(paint('brass', `↺ ${t('Put back {n} files: {f}', { n: restored.length, f: restored.map((f) => toForward(f)).join(', ') })}`));
      }
      case '/new': {
        const s = await rt.start({ cwd: session.meta.cwd, model: `${meta.provider}/${meta.model}`, effort: meta.effort, interactive: true, deferProjectFacts: true });
        return switchTo(s);
      }
      case '/resume': {
        if (arg) {
          const all = rt.store.list({ limit: 200 }).filter((m) => m.id !== session.id);
          const hit = all.find((m) => m.id === arg) ?? all.find((m) => m.id.startsWith(arg));
          if (!hit) return notice('info', t('No other sessions in this folder.'));
          return switchTo(await rt.get(hit.id, { interactive: true }));
        }
        const list = rt.store.list({ cwd: session.meta.cwd, limit: 50 }).filter((m) => m.id !== session.id);
        if (!list.length) return notice('info', t('No other sessions in this folder.'));
        return setPicker({
          title: t('Resume a session'),
          options: list.map((m) => ({ label: `${m.branchOf ? '⎇ ' : ''}${m.title || t('untitled')}`, detail: `${fmtAgo(m.updated)} · ${m.model}`, value: m.id })),
          onPick: async (id) => switchTo(await rt.get(id, { interactive: true })),
        });
      }
      case '/cost': {
        return push(formatUsageBlock(session.usage, { hasPricing: !!session.modelInfo.pricing, width: width }));
      }
      default:
        return notice('warn', t('Unknown command {n}. /help lists them; // at the start sends a message that begins with /.', { n: cmd }));
    }
  }

  async function switchModel(ref: string): Promise<void> {
    try {
      const done = await session.setModel(ref);
      push(paint('faint', done === 'held' ? t('{n} takes over once this turn stops.', { n: ref }) : `${t('model')} → ${ref}`));
    } catch (e) {
      notice('error', (e as Error).message);
    }
  }
  return { command, openRewind, externalEdit };
}
