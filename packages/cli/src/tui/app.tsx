import { SettingsError } from '@favilla/core/config/document';
import React, { useEffect, useMemo, useRef, useState } from 'react';
import os from 'node:os';
import path from 'node:path';
import { Box, Static, Text, render, useApp, useInput, useWindowSize } from 'ink';
import type { AgentEvent, Effort, ImagePart, Message, PermissionRequest, QuestionRequest, QueuedInput, Runtime, Session, SessionUsage, Todo } from '@favilla/core';
import { VERSION, agentEnv, attach, exitProcess, expandMentions, runShell, toForward } from '@favilla/core';
import { Editor, type Seed } from './editor';
import { bareTitle, fmtDuration, fmtTokens, ledgerLine, noticeBlock, textBlock, thinkingBlock, todoLines, toolBlock, toolLabel, userBlock } from './format';
import { bold, paint, setTerminalTheme } from './theme';
import { renderMarkdown } from './markdown';
import { language, printSettingError, setLanguage, t } from './i18n';
import { newerVersion } from '../update-notice';
import { clip, cols, liveTailLines } from './text';
import { settledLength, tail } from './stream';
import { addHistory, loadHistory } from './history';
import { COMMANDS, loadCustomCommands } from './commands';
import { transcriptLines, userText } from './transcript';
import { Pager, PermissionPrompt, PickerView, PlanPrompt, QuestionPrompt, childLines, type ChildView, type Picker } from './views';
import { StreamMeter, type StatusBarInput } from './hud';
import { pen, type PenMode } from './pen';
import { playPrismIntro } from './prism';
import { item, opening, StatusFooter, LiveLine, Printed, type Item } from './scrollback';
import { renderLive, type Stream } from './reply-stream';
import { sessionCommands, type EditTarget } from './session-commands';
import { childProgress } from './child-progress';
import { shellWakeBanner, useJobOutput, type PagerPage, type OpenPager } from './jobs-view';
import { useSuggestions } from './suggestions';
export { formatHelp } from './help';
export { formatStatusBar, type StatusBarInput } from './hud';

interface TuiOptions {
  cwd: string;
  prompt?: string;
  model?: string;
  effort?: Effort;
  mode?: Session['meta']['mode'];
  resume?: string;
}

interface Running {
  name: string;
  title: string;
  started: number;
  tail: string;
}

/** Two presses of esc (or ctrl+c) within this long count as one gesture. */
const DOUBLE_MS = 1200;
/** A turn that took longer than this rings the terminal's bell when it ends. */
const BELL_AFTER_MS = 20_000;

/** What to do after a turn failed, by the kind of failure: the provider's own words are printed above it. */
function failureAdvice(kind: string | undefined, text: string): string[] {
  const say = (() => {
    switch (kind) {
      case 'auth':
        return /no api key/i.test(text) ? t('This provider has no API key yet. Set it in the config file or its environment variable.') : t('The provider turned down the API key. Check it in the config file.');
      case 'model_not_found':
        return t('The provider does not have this model.');
      case 'network':
        return t('Could not reach the provider. Check its address and the HTTPS proxy.');
      case 'quota':
        return t('This account has used up its quota with the provider.');
      default:
        // A busy or failing service: the engine's own message already says to wait or pick another model.
        return '';
    }
  })();
  return [say, t('/retry tries again from where it stopped. /model picks another model.')].filter(Boolean);
}

/** Window title and taskbar progress (Windows Terminal, ConEmu, iTerm2 read OSC 9;4): the work shows from other tabs. */
function terminalState(title: string, busy: boolean): void {
  if (!process.stdout.isTTY) return;
  process.stdout.write(`\x1b]0;${busy ? '◐ ' : ''}${title.replace(/[\x00-\x1f]/g, ' ')}\x07\x1b]9;4;${busy ? 3 : 0};0\x07`);
}

function App({ rt, initial, opts }: { rt: Runtime; initial: Session; opts: TuiOptions }) {
  const app = useApp();
  const { columns, rows } = useWindowSize();
  const width = Math.max(40, (columns || 100) - 1);
  const height = Math.max(12, rows || 30);
  const [session, setSession] = useState<Session>(initial);
  const [epoch, setEpoch] = useState(0);
  const [items, setItems] = useState<Item[]>(() => opening(initial, rt, width));
  const [, setTick] = useState(0);
  const [running, setRunning] = useState<Map<string, Running>>(new Map());
  const [children, setChildren] = useState<Map<string, ChildView>>(new Map());
  const [permission, setPermission] = useState<PermissionRequest | null>(null);
  const [question, setQuestion] = useState<QuestionRequest | null>(null);
  const [plan, setPlan] = useState<{ id: string; plan: string } | null>(null);
  const [picker, setPicker] = useState<Picker | null>(null);
  const [pager, setPager] = useState<PagerPage | null>(null);
  useJobOutput(pager?.refresh, setPager);
  const [activeJobs, setActiveJobs] = useState(() => initial.shellJobs().filter(j => j.state === 'running').length);
  const [usage, setUsage] = useState<SessionUsage>(initial.usage);
  const [todos, setTodos] = useState<Todo[]>(initial.todos);
  const [meta, setMeta] = useState(initial.meta);
  const [status, setStatus] = useState<string>('idle');
  const [streaming, setStreaming] = useState(false);
  /** Sub-agents at work in the background; they can outlast the turn. */
  const [background, setBackground] = useState(0);
  const [turnStart, setTurnStart] = useState<number | null>(null);
  const [armed, setArmed] = useState<{ what: 'quit' | 'esc-empty' | 'esc-text'; at: number } | null>(null);
  const [history, setHistory] = useState<string[]>(() => loadHistory());
  const [queue, setQueue] = useState<QueuedInput[]>(initial.queued);
  const [seed, setSeed] = useState<Seed | undefined>();
  const [editing, setEditing] = useState<EditTarget | null>(null);
  const [shellRun, setShellRun] = useState<{ command: string; tail: string; started: number; abort: AbortController } | null>(null);
  // Changing the language in /settings redraws the live part; what is already printed stays as it was.
  const [, setLang] = useState(language());

  const calls = useRef(new Map<string, { name: string; title: string; input: Record<string, unknown> }>());
  const runningMap = useRef(new Map<string, Running>());
  const runningTimer = useRef<NodeJS.Timeout | null>(null);
  const shellTail = useRef('');
  const shellTimer = useRef<NodeJS.Timeout | null>(null);
  const lastWasCompactTool = useRef(false);
  const stream = useRef<Stream | null>(null);
  const meter = useRef(new StreamMeter());
  const tickTimer = useRef<NodeJS.Timeout | null>(null);
  const held = useRef<Item[] | null>(null);
  const returned = useRef<{ text: string; images: ImagePart[] }[]>([]);
  const shellNotes = useRef<string[]>([]);
  const afterSwitch = useRef<(() => void) | null>(null);
  const sessionRef = useRef(session);
  sessionRef.current = session;
  const widthRef = useRef(width);
  widthRef.current = width;
  const turnStartRef = useRef<number | null>(null);
  /** The error the engine already printed as a notice this turn: the turn's end says what to do, not the error again. */
  const saidError = useRef<string | null>(null);
  /** The last turn ended on an error: /retry picks it up from there. */
  const lastFailed = useRef(false);
  turnStartRef.current = turnStart;

  const customs = useMemo(() => loadCustomCommands(session.meta.cwd), [session.meta.cwd, epoch]);

  /** New scrollback; while the reader is open it waits, so nothing scrolls under the page being read. */
  const add = (tight: boolean, texts: string[]) => {
    const list = texts.filter((x) => x !== undefined && x !== '').map((x) => item(x, tight));
    if (!list.length) return;
    if (held.current) held.current.push(...list);
    else setItems((xs) => [...xs, ...list]);
  };
  const push = (...texts: string[]) => {
    lastWasCompactTool.current = false;
    add(false, texts);
  };
  /** A line that belongs to the item above it: a turn's ledger, a note on what just happened. */
  const pushTight = (...texts: string[]) => {
    lastWasCompactTool.current = false;
    add(true, texts);
  };
  const notice = (level: 'info' | 'warn' | 'error', text: string) => push(noticeBlock(level, text));
  const tick = () => {
    if (tickTimer.current) return;
    tickTimer.current = setTimeout(() => {
      tickTimer.current = null;
      setTick((x) => x + 1);
    }, 33);
  };
  const flushRunning = () => {
    if (runningTimer.current) {
      clearTimeout(runningTimer.current);
      runningTimer.current = null;
    }
    setRunning(new Map(runningMap.current));
  };
  const tickRunning = () => {
    if (runningTimer.current) return;
    runningTimer.current = setTimeout(() => {
      runningTimer.current = null;
      setRunning(new Map(runningMap.current));
    }, 33);
  };
  useEffect(
    () => () => {
      if (tickTimer.current) clearTimeout(tickTimer.current);
      if (runningTimer.current) clearTimeout(runningTimer.current);
      if (shellTimer.current) clearTimeout(shellTimer.current);
    },
    [],
  );

  const openPager: OpenPager = (title, lines, start = 'top', refresh) => {
    held.current ??= [];
    setPager({ title, lines, start, refresh });
  };
  const closePager = () => {
    const waiting = held.current ?? [];
    held.current = null;
    setPager(null);
    if (waiting.length) setItems((xs) => [...xs, ...waiting]);
  };

  /** Show another session: its conversation is printed again below, and its events drive the screen from now on. */
  /**
   * A session nobody wrote in is not kept: every start of the terminal makes one, and leaving it at once or going to
   * another left an "untitled" in /resume and in the app's list each time.
   */
  const dropIfUnused = (s: Session) => {
    const m = s.meta;
    if (s.status !== 'idle' || s.messages.length || m.base || m.branchOf || m.parentId || m.queued?.length || m.tasks?.length || m.goal) return;
    try {
      rt.close(s.id);
      if (!rt.store.locks.holder(s.id)) rt.store.delete(s.id);
    } catch {
      // Kept on disk: an empty entry in the list is all it costs.
    }
  };

  const switchTo = (next: Session, intro: string[] = [], after?: () => void) => {
    if (next.id !== sessionRef.current.id) dropIfUnused(sessionRef.current);
    afterSwitch.current = after ?? null;
    stream.current = null;
    meter.current.reset();
    setStreaming(false);
    lastWasCompactTool.current = false;
    calls.current.clear();
    runningMap.current.clear();
    flushRunning();
    setChildren(new Map());
    setPermission(null);
    setQuestion(null);
    setPlan(null);
    setEditing(null);
    setQueue(next.queued);
    setActiveJobs(next.shellJobs().filter(j => j.state === 'running').length);
    setStatus(next.status === 'idle' ? 'idle' : next.status);
    setTurnStart(null);
    // The new conversation is printed by a new <Static> with its own items, in the same render: one that kept the
    // old items for a frame would print them all again.
    setItems(opening(next, rt, widthRef.current, intro));
    setSession(next);
    setEpoch((e) => e + 1);
  };

  useEffect(() => {
    const s = session;
    setUsage(s.usage);
    setMeta(s.meta);
    setTodos(s.todos);
    const off = s.on((e: AgentEvent) => handle(e));
    // Messages a stop of Favilla left unread come back to the input.
    const unread = s.takeUnread();
    if (unread.length) setSeed({ text: unread.map((u) => u.text).join('\n\n'), images: unread.flatMap((u) => u.images), nonce: Date.now() });
    const after = afterSwitch.current;
    afterSwitch.current = null;
    after?.();
    return off;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [session, epoch]);

  useEffect(() => {
    terminalState(`${meta.title || 'Favilla'} · Favilla`, status !== 'idle');
  }, [status, meta.title]);
  useEffect(() => () => terminalState('Favilla', false), []);
  // A newer version is said once, under the opening, from the answer the update check keeps (update-notice.ts).
  useEffect(() => {
    let gone = false;
    newerVersion(VERSION, rt.config)
      .then((n) => {
        if (!n || gone) return;
        notice('info', n.install === 'npm' ? t('Favilla {v} is available. Update with: npm install -g favilla@latest', { v: n.version }) : t('Favilla {v} is available. Update from the desktop app.', { v: n.version }));
      })
      .catch(() => {});
    return () => {
      gone = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  function finishStream(m: Message): void {
    const s = stream.current;
    const texts = s ? [...s.parts.entries()].filter(([, p]) => p.kind === 'text').sort((a, b) => a[0] - b[0]).map(([, p]) => p) : [];
    let ti = 0;
    let ri = 0;
    const out: string[] = [];
    const w = widthRef.current;
    for (const p of m.parts) {
      if (p.type === 'reasoning' && p.text.trim()) {
        if (ri++ >= (s?.reasoningShown ?? 0)) out.push(thinkingBlock(p.text, w));
      } else if (p.type === 'text' && p.text.trim()) {
        const sp = texts[ti++];
        const done = sp && p.text.startsWith(sp.text.slice(0, sp.done)) ? sp.done : 0;
        const rest = p.text.slice(done);
        if (rest.trim()) out.push(textBlock(rest, w));
      }
    }
    push(...out);
    stream.current = null;
    meter.current.stop();
    setStreaming(false);
    tick();
  }

  function onStreamDelta(e: Extract<AgentEvent, { type: 'stream.text' | 'stream.reasoning' | 'stream.tool' }>): void {
    const s = stream.current;
    if (!s || s.id !== e.messageId) return;
    meter.current.push(e.delta);
    const kind = e.type === 'stream.text' ? 'text' : e.type === 'stream.reasoning' ? 'reasoning' : 'tool';
    const part = s.parts.get(e.index) ?? { kind, text: '', done: 0 };
    part.text += e.delta;
    if (e.type === 'stream.tool') part.name = e.name;
    s.parts.set(e.index, part);
    if (kind === 'text') {
      const rest = part.text.slice(part.done);
      const n = settledLength(rest);
      if (n > 0) {
        const w = widthRef.current;
        // Reasoning that came before goes first, folded, so the scrollback reads in order.
        if (!s.printed) {
          const before = [...s.parts.entries()].filter(([i, p]) => p.kind === 'reasoning' && i < e.index && p.text.trim()).sort((a, b) => a[0] - b[0]);
          push(...before.map(([, p]) => thinkingBlock(p.text, w)));
          s.reasoningShown = before.length;
          s.printed = true;
        }
        push(renderMarkdown(rest.slice(0, n).trimEnd(), w));
        part.done += n;
      }
    }
    tick();
  }

  function handle(e: AgentEvent): void {
    const w = widthRef.current;
    switch (e.type) {
      case 'status':
        setStatus(e.status === 'running' && (e.detail === 'retrying' || e.detail === 'checking' || e.detail === 'shadow-tests' || e.detail === 'auditing' || e.detail === 'thinking') ? e.detail : e.status);
        break;
      case 'background':
        setBackground(e.running.length);
        break;
      case 'turn.start':
        setTurnStart(Date.now());
        saidError.current = null;
        lastFailed.current = false;
        break;
      case 'turn.end': {
        const ms = turnStartRef.current ? Date.now() - turnStartRef.current : 0;
        setTurnStart(null);
        stream.current = null;
        meter.current.stop();
        setStreaming(false);
        runningMap.current.clear();
        flushRunning();
        // Sub-agents of the turn stop with it; background ones go on and report later.
        setChildren((prev) => new Map([...prev].map(([k, c]) => [k, c.background ? c : { ...c, activity: 'done' as const }])));
        if (e.reason === 'aborted') pushTight(paint('brass', `■ ${t('Interrupted.')}`));
        else if (e.reason === 'error') {
          lastFailed.current = true;
          if (!e.error || e.error !== saidError.current) push(noticeBlock('error', e.error ?? t('The turn failed.')));
          pushTight(...failureAdvice(e.errorKind, e.error ?? '').map((l) => paint('faint', `  ${l}`)));
        } else if (e.reason === 'max_steps') push(noticeBlock('warn', t('The turn reached its step limit; say "continue" to go on.')));
        else if (e.reason === 'refusal') push(noticeBlock('warn', t('The model declined to go on with this request.')));
        else pushTight(ledgerLine(sessionRef.current.messages, e.turn, ms));
        if (ms > BELL_AFTER_MS && process.stdout.isTTY) process.stdout.write('\x07');
        break;
      }
      case 'message.added': {
        const m = e.message;
        const wake = shellWakeBanner(m);
        if (wake) push(paint('faint', wake));
        if (m.role === 'user' && m.origin === 'user') push(userBlock(userText(m), m.parts.filter((p) => p.type === 'image').length, w));
        else if (m.role === 'user' && m.origin === 'compaction') push(paint('faint', `── ${t('earlier conversation summarized; continuing from the summary')} ──`));
        else if (m.role === 'assistant') finishStream(m);
        break;
      }
      case 'stream.start':
        stream.current = { id: e.messageId, parts: new Map(), reasoningShown: 0, printed: false };
        meter.current.start();
        setStreaming(true);
        tick();
        break;
      case 'stream.text':
      case 'stream.reasoning':
      case 'stream.tool':
        onStreamDelta(e);
        break;
      case 'stream.end':
        meter.current.stop();
        setStreaming(false);
        break;
      case 'stream.discard':
        if (stream.current?.id === e.messageId) {
          if (stream.current.printed) push(paint('faint', `↻ ${t('The reply above was cut off; the model is asked again.')}`));
          stream.current = null;
          meter.current.stop();
          setStreaming(false);
          tick();
        }
        break;
      case 'tool.start': {
        // A child can report after its tool ended. Its card still needs these fields.
        const { description, background, model, effort } = e.input;
        calls.current.set(e.callId, { name: e.name, title: e.title, input: { description, background, model, effort } });
        runningMap.current.set(e.callId, { name: e.name, title: e.title, started: Date.now(), tail: '' });
        flushRunning();
        break;
      }
      case 'tool.progress': {
        const cur = runningMap.current.get(e.callId);
        if (cur) {
          cur.tail = (cur.tail + e.chunk).slice(-1500);
          tickRunning();
        }
        break;
      }
      case 'tool.end': {
        const c = calls.current.get(e.callId);
        runningMap.current.delete(e.callId);
        flushRunning();
        const block = toolBlock(c?.name ?? e.result.name, c?.title ?? e.result.name, e.result, w, sessionRef.current.meta.cwd);
        const compact = !block.includes('\n');
        add(compact && lastWasCompactTool.current, [block]);
        lastWasCompactTool.current = compact;
        break;
      }
      case 'shell.jobs':
        setActiveJobs(e.jobs.filter(j => j.state === 'running').length);
        break;
      case 'subagent':
        setChildren(prev => childProgress(prev, calls.current.get(e.callId), e));
        break;
      case 'permission.request':
        setPermission(e.request);
        break;
      case 'permission.resolved':
        setPermission((p) => (p?.id === e.id ? null : p));
        break;
      case 'question.request':
        setQuestion(e.request);
        break;
      case 'question.resolved':
        setQuestion((q) => (q?.id === e.id ? null : q));
        break;
      case 'plan.request':
        setPlan({ id: e.id, plan: e.plan });
        break;
      case 'plan.resolved':
        setPlan((p) => (p?.id === e.id ? null : p));
        break;
      case 'todos':
        setTodos(e.todos);
        break;
      case 'usage':
        setUsage(e.usage);
        break;
      case 'meta':
        setMeta(e.meta);
        break;
      case 'notice':
        if (e.level === 'error' && !e.key) saidError.current = e.text;
        push(noticeBlock(e.level, e.key ? t(e.key, { n: e.arg ?? '' }) : e.text));
        break;
      case 'queue':
        setQueue(e.items);
        if (e.returned?.length) {
          returned.current = e.returned;
          push(noticeBlock('warn', e.returned.length === 1 ? t('The agent did not read your last message; ↑ brings it back.') : t('The agent did not read {n} messages; ↑ brings them back.', { n: e.returned.length })));
          sessionRef.current.acknowledgeInputs(e.returned.map((p) => p.id));
        }
        break;
      case 'compaction':
        if (e.phase === 'start') push(paint('faint', `~ ${t('compacting the context…')}`));
        if (e.phase === 'end') push(paint('faint', `~ ${t('context compacted: {a} → {b} tokens', { a: fmtTokens(e.before ?? 0), b: fmtTokens(e.after ?? 0) })}`));
        if (e.phase === 'failed' && e.error) push(noticeBlock('warn', t('Compaction failed: {n}', { n: e.error ?? '' })));
        if (e.phase === 'pruned') push(paint('faint', `~ ${t('trimmed {n} old tool outputs: {m} tokens in context (recall brings them back)', { n: e.count ?? 0, m: fmtTokens(e.after ?? 0) })}`));
        break;
      case 'checkpoint':
        pushTight(paint('faint', `  ${e.files.length === 1 ? t('1 file changed this turn · /diff shows it · /undo puts it back') : t('{n} files changed this turn · /diff shows them · /undo puts them back', { n: e.files.length })}`));
        break;
    }
  }

  const allCommands = [...COMMANDS.map((c) => ({ name: c.name, detail: t(c.detail) })), ...customs.map((c) => ({ name: c.name, detail: c.detail }))];
  const suggest = useSuggestions(session, allCommands);
  const { command, openRewind, externalEdit } = sessionCommands({ rt, session, width, app, notice, setPicker, setLang, children,
    setEditing, setSeed, openPager, push, switchTo, customs, allCommands, prepare, lastFailed, quit });

  /** Text and images as the model gets them: @files attached, and what the user ran with ! in front. */
  function prepare(text: string, images: ImagePart[]): { text: string; images: ImagePart[] } {
    const { text: full, images: attached } = expandMentions(text, session.meta.cwd);
    const ran = shellNotes.current.splice(0);
    // What the user ran goes with the attached files, so their own words show (and edit) as they typed them.
    return { text: attach(full, ran), images: [...images, ...attached] };
  }

  async function submit(raw: string, images: ImagePart[]): Promise<void> {
    const text = raw.trim();
    if (!text && !images.length) return;
    if (text && !text.startsWith('/')) {
      addHistory(text, session.meta.cwd);
      setHistory((h) => [...h.filter((x) => x !== text), text].slice(-1000));
    }
    if (editing) return resend(text, images);
    if (text.startsWith('!') && text.length > 1) return shell(text.slice(1).trim());
    if (text.startsWith('/') && !text.startsWith('//')) {
      setHistory((h) => [...h.filter((x) => x !== text), text].slice(-1000));
      return command(text, images);
    }
    const msg = prepare(text.startsWith('//') ? text.slice(1) : text, images);
    session.send(msg.text, msg.images).catch((e) => notice('error', (e as Error).message));
  }

  /** The message being edited goes out again from where the original was: in its place, or in a new branch. */
  async function resend(text: string, images: ImagePart[]): Promise<void> {
    const target = editing!;
    setEditing(null);
    try {
      const { session: branch, restored } = await rt.branch(session, target.messageId, 'before', { undo: target.undo, replace: target.replace });
      const msg = prepare(text, images);
      const intro = [
        target.replace
          ? paint('violet', `↻ ${t('Message {n} sent again; the conversation after it is gone.', { n: target.n })}`)
          : paint('violet', `⎇ ${t('New branch from message {n} of “{t}”; /resume returns to the original.', { n: target.n, t: clip(session.meta.title || t('untitled'), 40) })}`),
      ];
      if (restored.length) intro.push(paint('brass', `↺ ${t('Put back {n} files: {f}', { n: restored.length, f: restored.map((f) => toForward(f)).join(', ') })}`));
      switchTo(branch, intro, () => branch.send(msg.text, msg.images).catch((e) => notice('error', (e as Error).message)));
    } catch (e) {
      notice('error', (e as Error).message);
    }
  }

  /** `!command`: run it here and now; its output goes to the model with the next message. */
  async function shell(cmd: string): Promise<void> {
    if (!cmd) return;
    const abort = new AbortController();
    shellTail.current = '';
    setShellRun({ command: cmd, tail: '', started: Date.now(), abort });
    const r = await runShell(session.shell, cmd, {
      cwd: session.meta.cwd,
      timeoutMs: 10 * 60_000,
      signal: abort.signal,
      logFile: path.join(os.tmpdir(), `favilla-bang-${process.pid}.log`),
      env: agentEnv(),
      onData: (d) => {
        shellTail.current = (shellTail.current + d).slice(-1500);
        if (!shellTimer.current) {
          shellTimer.current = setTimeout(() => {
            shellTimer.current = null;
            setShellRun((s) => (s ? { ...s, tail: shellTail.current } : s));
          }, 33);
        }
      },
    });
    if (shellTimer.current) {
      clearTimeout(shellTimer.current);
      shellTimer.current = null;
    }
    setShellRun(null);
    push(
      toolBlock(
        '!',
        cmd,
        { type: 'tool_result', callId: 'bang', name: 'shell', content: r.output, isError: false, display: { kind: 'terminal', command: cmd, output: r.output, exitCode: r.exitCode, durationMs: r.durationMs, cwd: session.meta.cwd, timedOut: r.timedOut } },
        widthRef.current,
        session.meta.cwd,
      ),
    );
    const out = r.output.length > 4000 ? `…${r.output.slice(-4000)}` : r.output;
    shellNotes.current.push(`I ran \`${cmd}\` myself (exit ${r.exitCode ?? 'none'}):\n\`\`\`\n${out.trimEnd()}\n\`\`\``);
    pushTight(paint('faint', `  ${t('The output goes to the agent with your next message.')}`));
  }

  function quit(): void {
    dropIfUnused(sessionRef.current);
    terminalState('', false);
    rt.dispose();
    app.exit();
  }

  const busy = status !== 'idle';
  const prompting = !!(permission || question || plan || picker || pager);

  // One stop ends the turn and every sub-agent, the ones in the background too.
  const ctrlC = () => {
    if (shellRun) return shellRun.abort.abort();
    if (busy || background) return session.abort();
    if (armed?.what === 'quit' && Date.now() - armed.at < DOUBLE_MS) return quit();
    setArmed({ what: 'quit', at: Date.now() });
  };
  const escape = (empty: boolean) => {
    if (shellRun) return shellRun.abort.abort();
    if (busy || background) return session.abort();
    if (editing) {
      setEditing(null);
      setSeed({ text: '', nonce: Date.now() });
      return notice('info', t('Edit cancelled.'));
    }
    const what = empty ? 'esc-empty' : 'esc-text';
    if (armed?.what === what && Date.now() - armed.at < DOUBLE_MS) {
      setArmed(null);
      if (empty) return openRewind();
      return setSeed({ text: '', nonce: Date.now() });
    }
    setArmed({ what, at: Date.now() });
  };
  useEffect(() => {
    if (!armed) return;
    const timer = setTimeout(() => setArmed(null), DOUBLE_MS);
    return () => clearTimeout(timer);
  }, [armed]);
  // The second press has to land on the same input: typing or a panel opening in between disarms it.
  // Passed to the editor only while an esc is armed, so ordinary typing never renders the whole app.
  const disarmEsc = () => setArmed(null);
  useEffect(() => {
    if (prompting) setArmed(null);
  }, [prompting]);

  // While a prompt has the keys, ctrl+c still stops the agent.
  useInput(
    (input, key) => {
      if (key.ctrl && input === 'c') ctrlC();
    },
    { isActive: prompting && !pager },
  );

  const upEmpty = (): boolean => {
    const last = queue[queue.length - 1];
    if (last) {
      const back = session.withdraw(last.id);
      if (back) {
        setSeed({ text: back.text, images: back.images, nonce: Date.now() });
        return true;
      }
    }
    if (returned.current.length) {
      const r = returned.current.splice(0);
      setSeed({ text: r.map((x) => x.text).join('\n\n'), images: r.flatMap((x) => x.images), nonce: Date.now() });
      return true;
    }
    return false;
  };

  // First prompt from the command line.
  const started = useRef(false);
  useEffect(() => {
    if (started.current || !opts.prompt) return;
    started.current = true;
    void submit(opts.prompt, []);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // The scrollback stays mounted under the reader: a <Static> mounted again would print everything once more.
  if (pager)
    return (
      <Box flexDirection="column">
        <Static key={epoch} items={items}>
          {(it) => <Printed key={it.id} it={it} />}
        </Static>
        <Pager title={pager.title} lines={pager.lines} width={width} height={height - 1} start={pager.start} onClose={closePager} />
      </Box>
    );

  // The live part stays shorter than the screen, or the terminal would redraw all of it on every frame.
  const active = [...children.values()].filter((c) => c.activity !== 'done');
  const runningEntries = [...running.entries()].map(([id, r]) => ({ id, r, lines: liveTailLines(r.tail) }));
  const runningRows = runningEntries.reduce((n, x) => n + 1 + x.lines.length, 0);
  const childRows = active.length ? childLines(active, width, 0).length : 0;
  const shellLines = shellRun ? liveTailLines(shellRun.tail) : [];
  const shellRows = shellRun ? 1 + shellLines.length : 0;
  const todoRows = busy && todos.some((x) => x.status !== 'completed') ? todoLines(todos).length : 0;
  const reserved = 10 + runningRows + childRows + shellRows + todoRows + Math.min(queue.length, 3) + (editing ? 1 : 0) + (prompting ? 12 : 0);
  const liveRows = Math.max(3, height - reserved);
  const live = renderLive(stream.current, width, liveRows);
  const ctxPct = usage.contextWindow ? Math.round((usage.contextTokens / usage.contextWindow) * 100) : 0;
  const planWindows = (usage.plan?.windows ?? []).map((w) => `${w.minutes === 10080 ? t('week') : w.minutes % 1440 === 0 ? `${w.minutes / 1440}d` : `${Math.round(w.minutes / 60)}h`} ${Math.round(Math.max(0, 100 - w.usedPercent))}%`);
  // What the turn is doing now, for the pen of its line: the newest part of the reply tells thinking from writing.
  let newest: { at: number; kind?: string } = { at: -1 };
  for (const [at, p] of stream.current?.parts ?? []) if (at > newest.at) newest = { at, kind: p.kind };
  const penMode: PenMode =
    status === 'compacting' ? 'fold' : status === 'retrying' || status === 'waiting' ? 'wait' : status === 'thinking' ? 'think' : running.size || shellRun ? 'step' : newest.kind === 'reasoning' ? 'think' : newest.kind === 'tool' ? 'step' : 'write';
  const statusText =
    status === 'compacting' ? t('Compacting context') : status === 'retrying' ? t('Retrying') : status === 'checking' ? t('Checking the answer covers every request') : status === 'shadow-tests' ? t('Running the shadow tests another model wrote from the request') : status === 'auditing' ? t('Measuring the page at desktop and phone width') : status === 'thinking' ? t('Thinking; this model does not show its thoughts') : status === 'waiting' ? t('Waiting for you') : t('Working');
  const hint = armed?.what === 'quit' ? t('press ctrl+c again to quit') : armed?.what === 'esc-empty' ? t('esc again: go back to an earlier message') : armed?.what === 'esc-text' ? t('esc again: clear the input') : '';

  const statusInput: StatusBarInput = {
    model: meta.model,
    effort: session.modelInfo.efforts.length ? meta.effort : '',
    mode: meta.mode,
    branch: !!meta.branchOf,
    goal: meta.goal?.criteria.length ? { done: meta.goal.criteria.filter((c) => c.done).length, total: meta.goal.criteria.length } : undefined,
    activeChildren: active.length,
    activeJobs,
    ctxPct,
    ctxTokens: usage.contextTokens,
    ctxWindow: usage.contextWindow,
    compactAt: usage.compactAt,
    totalInput: usage.totalInput,
    totalOutput: usage.totalOutput,
    cacheRead: usage.cacheRead,
    tps: usage.lastSpeed,
    cost: usage.cost,
    planWindows,
    cwd: meta.cwd,
    hint: hint || undefined,
    width,
  };

  return (
    <Box flexDirection="column">
      <Static key={epoch} items={items}>
        {(it) => <Printed key={it.id} it={it} />}
      </Static>
      {live ? <Text>{live}</Text> : null}
      {runningEntries.map(({ id, r, lines }) => (
        <Box key={id} flexDirection="column">
          {/* The step the prompt below asks about is not running yet: it waits, and its clock would only count the wait. */}
          {permission && permission.tool === r.name && permission.title === r.title ? (
            <Text wrap="truncate-end">{`${paint('brass', '?')}   ${bold(toolLabel(r.name))} ${paint('muted', clip(bareTitle(r.name, r.title), Math.max(10, width - cols(toolLabel(r.name)) - 26)))} ${paint('brass', t('waiting for you'))}`}</Text>
          ) : (
            <LiveLine line={(f) => `${pen('step', f, 3)} ${bold(toolLabel(r.name))} ${paint('muted', clip(bareTitle(r.name, r.title), Math.max(10, width - cols(toolLabel(r.name)) - 16)))} ${paint('faint', fmtDuration(Date.now() - r.started))}`} />
          )}
          {lines.length > 0 ? (
            <Text wrap="truncate-end">
              {lines.map((l) => paint('faint', `    ${clip(l, Math.max(10, width - 6))}`)).join('\n')}
            </Text>
          ) : null}
        </Box>
      ))}
      {active.length ? <LiveLine line={(f) => childLines(active, width, f).join('\n')} /> : null}
      {shellRun ? (
        <LiveLine
          line={(f) =>
            `${pen('step', f, 3)} ${bold('!')} ${paint('muted', clip(shellRun.command, Math.max(10, width - 22)))} ${paint('faint', fmtDuration(Date.now() - shellRun.started))}` +
            (shellLines.length > 0 ? `\n${shellLines.map((l) => paint('faint', `    ${clip(l, Math.max(10, width - 6))}`)).join('\n')}` : '')
          }
        />
      ) : null}
      {busy && todos.some((x) => x.status !== 'completed') ? <Text>{todoLines(todos).map((l) => `  ${l}`).join('\n')}</Text> : null}
      {/* As wide as the input under them, so their rules line up with its rules. */}
      <Box flexDirection="column" width={width}>
        {permission && <PermissionPrompt req={permission} onDecide={(d) => session.respondPermission(permission.id, d)} />}
        {question && <QuestionPrompt req={question} onAnswer={(a) => session.answerQuestion(question.id, a)} />}
        {plan && <PlanPrompt plan={plan.plan} width={width} onDecide={(ok, fb) => session.respondPlan(plan.id, ok, fb)} />}
        {picker && (
          <PickerView
            picker={picker}
            height={height}
            onClose={() => setPicker(null)}
            onPick={(v) => {
              setPicker(null);
              picker.onPick(v);
            }}
          />
        )}
      </Box>
      {busy && !prompting ? (
        <LiveLine
          line={(f) =>
            `${pen(penMode, f)} ${paint('muted', statusText)}` +
            paint('faint', ` ${turnStart ? fmtDuration(Date.now() - turnStart) : ''} · ${t('esc to interrupt')}${status === 'running' && width >= 68 ? ` · ${t('type to queue a message')}` : ''}`)
          }
        />
      ) : background && !prompting ? (
        <LiveLine
          line={(f) =>
            `${pen('step', f)} ${paint('muted', t('{n} sub-agents in the background', { n: background }))}` +
            paint('faint', `${width >= 72 ? ` · ${t('the agent goes on when they are done')}` : ''} · ${t('esc stops them')}`)
          }
        />
      ) : null}
      {queue.slice(-3).map((q) => (
        <Text key={q.id} wrap="truncate-end">
          {paint('faint', `  ↳ ${t('queued')}: `)}
          {paint('muted', clip(q.text.replace(/\s+/g, ' '), Math.max(12, width - 30)))}
          {q.images ? paint('violet', ` [${q.images}]`) : ''}
          {q === queue[queue.length - 1] ? paint('faint', `  ${t('↑ takes it back')}`) : ''}
        </Text>
      ))}
      <Box height={1} />
      {editing ? <Text wrap="truncate-end">{paint('violet', `✎ ${t(editing.replace ? 'Editing message {n}: enter sends it again in its place · esc cancels' : 'Editing message {n}: enter sends it in a new branch from there · esc cancels', { n: editing.n })}`)}</Text> : null}
      <Editor
        active={!prompting}
        width={width}
        cwd={session.meta.cwd}
        placeholder={
          busy
            ? t('Queue a message for the agent…')
            : meta.mode === 'plan'
              ? t('What should change? Nothing is touched until you approve the plan.')
              : t('Ask, or describe a change. @ attaches files, / for commands, alt+v pastes a picture')
        }
        history={history}
        seed={seed}
        onSubmit={(text, images) => void submit(text, images)}
        onEscape={escape}
        onEdit={armed && armed.what !== 'quit' ? disarmEsc : undefined}
        onCtrlC={ctrlC}
        onShiftTab={() => session.setMode(meta.mode === 'build' ? 'plan' : 'build')}
        onTranscript={() => openPager(t('Transcript'), transcriptLines(session.messages, rt.store.blobs, widthRef.current - 1, session.meta.cwd), 'end')}
        onUpEmpty={upEmpty}
        onExternalEdit={externalEdit}
        onNotice={notice}
        suggest={suggest}
        maxRows={Math.max(3, Math.min(12, height - 14))}
      />
      <StatusFooter input={statusInput} meter={meter.current} live={busy && streaming && !hint} />
    </Box>
  );
}

export const TUI_MAX_FPS = 60;

export async function runTui(rt: Runtime, opts: TuiOptions): Promise<void> {
  setTerminalTheme();
  setLanguage(rt.config.language);
  let session: Session;
  try {
    session = opts.resume
      ? await rt.get(opts.resume, { interactive: true, model: opts.model })
      : await rt.start({ cwd: opts.cwd, model: opts.model, effort: opts.effort, mode: opts.mode, interactive: true, deferProjectFacts: true });
  } catch (e) {
    if (e instanceof SettingsError) printSettingError(e.problem);
    else console.error((e as Error).message);
    exitProcess(1);
    return;
  }
  rt.housekeeping();
  if (!opts.prompt && !opts.resume && !process.env.CI) {
    await playPrismIntro(session, Math.max(40, (process.stdout.columns || 100) - 1));
  }
  const ink = render(<App rt={rt} initial={session} opts={opts} />, {
    exitOnCtrlC: false,
    incrementalRendering: true,
    maxFps: TUI_MAX_FPS,
    kittyKeyboard: { mode: 'auto', flags: ['disambiguateEscapeCodes'] },
  });
  await ink.waitUntilExit();
  await rt.shutdown();
  exitProcess(0);
}

export { App };
