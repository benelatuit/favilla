import type { ToolProfileName } from '../config/config';
import type { Question, Todo } from '../types';
import { readTool, writeTool, editTool, patchTool } from './fs-tools';
import { shellTool, jobTool } from './shell-tools';
import { grepTool, globTool } from './search-tools';
import { todoTool, taskTool, askTool, planTool , attemptsTool } from './agent-tools';
import { goalTool } from './goal';
import { checkTool, type CheckName } from './check';
import { paintTool } from './paint';
import { watchTool } from './watch';
import { musicTool } from './music';
import { filmTool } from './film';
import { reviewTool } from './review';
import { briefTool } from './brief';
import { loadToolsTool } from './load';
import { rememberTool } from './memory';
import { recallTool } from './recall';
import { webFetchTool, webSearchTool } from './web-tools';
import { DESKTOP_ACTIONS, desktopTool } from './desktop';
import { symbolsTool } from './symbols';
import { ACTION_KEYS, browserTool, type BrowserAction } from './browser';
import { readManyTool, searchTool } from './favilla-tools';
import { notebookEditTool } from './notebook';
import { MAIL_ACTIONS, mailTool } from './mail';
import type { ShellInfo } from './shell';
import { bool, invalid, num, numberValue, str, stringValue, ToolInputError, type ToolBinding, type ToolContext } from './types';
import { withExtensionTools } from '../extensions/registry';

/**
 * Three tool surfaces over shared implementations: Favilla's own (the default for every family), Claude-style
 * (Read/Edit/Bash/Grep/TodoWrite, which tools: 'auto' gives Claude, DeepSeek, GLM and open models) and Codex-style
 * (shell_command, a freeform apply_patch, update_plan; 'auto' gives GPT).
 */
export interface ProfileContext {
  shell: ShellInfo;
  cwd: string;
  timeoutMs: number;
  vision: boolean;
  /** main: full set; explore: read-only research sub-agent; general: sub-agent that may edit. */
  role: 'main' | 'explore' | 'general';
  /** hosted: the provider searches (no tool here); client: Favilla's own search tool; off: none. */
  search: 'hosted' | 'client' | 'off';
  /** A headless browser was found (the browser and paint tools need one). */
  screenshot: boolean;
  skills?: boolean;
  /** The folder is in a git repository: attempts works in worktrees and is offered only then. */
  git?: boolean;
  /** The folder holds code (a project marker or code files): symbols is offered only then. */
  code?: boolean;
  /** The project has Jupyter notebooks: only then is the notebook tool offered. */
  notebooks?: boolean;
  /** The user turned computer control on (main agent only). */
  computer?: boolean;
  /** The user's mail accounts (addresses), when any is set up: then the mail tool is offered. */
  mail?: string[];
  /** Running unattended (-p / autonomous): no ask tool is offered. */
  autonomous?: boolean;
  /** Session started in or entered plan mode: present_plan / ExitPlanMode / exit_plan_mode is offered only then. */
  plan?: boolean;
  /** Sub-agent delegation enabled (`false` when `config.subagents === 'off'`). Defaults to true. */
  subagents?: boolean;
  noShell?: boolean;
}

/**
 * The file a favilla-surface edit or write is for: path, file_path from the Claude habit, or paths with one entry from
 * read's habit. 7 of the 10 edits without a path in the evals sent paths, and were told file_path was missing, a key
 * the schema does not have (2026-11-06).
 */
function targetPath(a: Record<string, unknown>): string {
  const p = str(a, 'path', false) ?? str(a, 'file_path', false) ?? str(a, 'filePath', false);
  if (p) return p;
  const list = strs(a.paths);
  if (list?.length === 1) return list[0];
  throw new ToolInputError('Missing required parameter "path".');
}

const APPLY_PATCH_GRAMMAR = `start: begin_patch hunk+ end_patch
begin_patch: "*** Begin Patch" LF
end_patch: "*** End Patch" LF?

hunk: add_hunk | delete_hunk | update_hunk
add_hunk: "*** Add File: " filename LF add_line+
delete_hunk: "*** Delete File: " filename LF
update_hunk: "*** Update File: " filename LF change_move? change?

filename: /(.+)/
add_line: "+" /(.*)/ LF -> line

change_move: "*** Move to: " filename LF
change: (change_context | change_line)+ eof_line?
change_context: ("@@" | "@@ " /(.+)/) LF
change_line: ("+" | "-" | " ") /(.*)/ LF
eof_line: "*** End of File" LF

%import common.LF
`;

const obj = (properties: Record<string, unknown>, required: string[]) => ({ type: 'object', properties, required, additionalProperties: false });

const decimal = /^\s*-?\d+(\.\d+)?\s*$/;
function arrayOption(v: unknown, key: string): unknown[] | undefined {
  if (v === undefined || Array.isArray(v)) return v;
  if (typeof v === 'string') {
    try { const list: unknown = JSON.parse(v); if (Array.isArray(list)) return list; } catch { /* report the original value */ }
  }
  return invalid(key, 'an array', v);
}

// Consecutive paint calls often reuse their canvas dimensions or crop. Keep one small tuple per field.
const previousTuple = new Map<string, { text: string; values: number[] }>();
function integerOption(a: Record<string, unknown>, key: string) {
  const n = numberValue(a[key], key);
  return Number.isSafeInteger(n) ? n : invalid(key, 'an integer', a[key]);
}

function numberList(v: unknown, key: string, length: number) {
  if (v === undefined) return;
  if (typeof v === 'string') {
    const last = previousTuple.get(key);
    if (last?.text === v) return last.values.slice();
  }
  const values = arrayOption(v, key)!;
  if (values.length !== length) return invalid(key, `${length} numbers`, v);
  const numbers = values.map(x => numberValue(x, key));
  if (typeof v === 'string' && v.length <= 128) previousTuple.set(key, { text: v, values: numbers.slice() });
  return numbers;
}
/** Four numbers [x, y, width, height] or undefined: an image crop region. */
function regionBox(v: unknown): number[] | undefined {
  if (v === undefined || v === null) return undefined;
  const box = numberList(v, 'region', 4)!;
  if (box[2] <= 0 || box[3] <= 0) return invalid('region', '[x, y, width, height] with positive width and height', v);
  return box;
}
/** Search and fetch parameters, the same on every surface. */
const SEARCH_PROPS = {
  query: { type: 'string' },
  allowed_domains: { type: 'array', items: { type: 'string' } },
  blocked_domains: { type: 'array', items: { type: 'string' } },
  read: { type: 'number', description: 'Maximum pages to quote, 0 to 5. Default 3. Use 0 for links.' },
  recency: { type: 'string', enum: ['day', 'week', 'month', 'year'], description: 'Ask engines for recent results.' },
};
const searchArgs = (a: Record<string, unknown>) => {
  const recency = str(a, 'recency', false);
  return { query: str(a, 'query')!, allowed: strs(a.allowed_domains), blocked: strs(a.blocked_domains), read: num(a, 'read'), recency: recency === 'day' || recency === 'week' || recency === 'month' || recency === 'year' ? recency : undefined };
};
const FETCH_PROPS = {
  url: { type: 'string' },
  prompt: { type: 'string', description: 'What to find on the page.' },
  start: { type: 'number', description: 'Read the page text from this character offset.' },
};
const fetchArgs = (a: Record<string, unknown>) => ({ url: str(a, 'url')!, prompt: str(a, 'prompt', false), start: num(a, 'start') });
/** A sub-agent's model and effort, the same on every surface: the user may ask for a cheaper or stronger one. */
const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
/**
 * The models by provider, every provider named: a flat list cut at the first dozen showed only the first two
 * providers' models, and an agent asked for DeepSeek guessed a provider name that does not exist. A name that matches
 * no model gets this list back (Session.subagentModel), so it is not in every request: there it was 1k characters,
 * with a thousand more of one provider cut off (2026-11-07).
 */
export function modelsByProvider(refs: string[], perProvider = 8): string {
  const groups = new Map<string, string[]>();
  for (const ref of refs) {
    const cut = ref.indexOf('/');
    if (cut <= 0) continue;
    const p = ref.slice(0, cut);
    groups.set(p, [...(groups.get(p) ?? []), ref.slice(cut + 1)]);
  }
  return [...groups]
    .map(([p, ids]) => `${ids.slice(0, perProvider).map((id) => `${p}/${id}`).join(', ')}${ids.length > perProvider ? ` (+${ids.length - perProvider} more of ${p})` : ''}`)
    .join('; ');
}

function agentProps(): Record<string, unknown> {
  return {
    model: { type: 'string', description: 'Optional model override (provider/model or id).' },
    effort: { type: 'string', enum: EFFORTS, description: 'Optional reasoning effort override.' },
    background: {
      type: 'boolean',
      description: 'Return immediately and deliver the report later; general agents reserve their listed files until done.',
    },
  };
}
const agentChoice = (a: Record<string, unknown>) => {
  const effort = str(a, 'effort', false);
  if (effort !== undefined && !EFFORTS.includes(effort)) {
    throw new ToolInputError(`Parameter "effort" needs one of ${EFFORTS.join(', ')}, received ${JSON.stringify(effort)}.`);
  }
  return { model: str(a, 'model', false), effort, background: bool(a, 'background') ? true : undefined };
};
const DESCRIBE = { type: 'string', description: 'Short label in the user language.' };
/** Goal criteria a run proves. The session reads them from the call itself and marks them met only if the run passes. */
const PLAN_STEPS = { type: 'array', items: { type: 'string' }, description: 'Ordered verifiable steps.' };
const MEETS = { type: 'array', items: { type: 'integer' }, description: '1-based criteria numbers proven on pass.' };
function strs(v: unknown): string[] | undefined {
  if (Array.isArray(v)) {
    const out = v.filter((x): x is string => typeof x === 'string' && !!x.trim());
    return out.length ? out : undefined;
  }
  if (typeof v === 'string') {
    const t = v.trim();
    if (!t) return undefined;
    if (t.startsWith('[') && t.endsWith(']')) {
      try {
        const parsed: unknown = JSON.parse(t);
        if (Array.isArray(parsed) && parsed.every((x) => typeof x === 'string')) {
          const out = parsed.filter((x) => !!x.trim());
          return out.length ? out : undefined;
        }
      } catch {
        /* Literal path such as "[id].tsx" */
      }
    }
    return [v];
  }
  return undefined;
}

/** One cell of a Jupyter notebook: Claude Code's names and parameters on the claude surface, plain ones elsewhere. */
function notebookBinding(style: 'claude' | 'plain'): ToolBinding {
  const k = style === 'claude' ? { path: 'notebook_path', cell: 'cell_id', source: 'new_source', mode: 'edit_mode' } : { path: 'path', cell: 'cell', source: 'source', mode: 'mode' };
  return {
    def: notebookEditTool,
    spec: {
      name: style === 'claude' ? 'NotebookEdit' : 'notebook_edit',
      description: `Edits one .ipynb cell (${k.cell}: cell id or 1-based number; ${k.mode}: replace|insert|delete; replacing a code cell drops old outputs).`,
      parameters: obj(
        {
          [k.path]: { type: 'string' },
          [k.cell]: { type: 'string', description: 'Cell id or 1-based number.' },
          [k.source]: { type: 'string', description: 'The new source of the cell.' },
          cell_type: { type: 'string', enum: ['code', 'markdown'] },
          [k.mode]: { type: 'string', enum: ['replace', 'insert', 'delete'] },
        },
        [k.path],
      ),
    },
    normalize: (a) => {
      const mode = str(a, k.mode, false) ?? str(a, 'mode', false);
      const type = str(a, 'cell_type', false);
      const cell = a[k.cell] ?? a.cell ?? a.cell_id;
      const source = a[k.source] ?? a.source ?? a.new_source;
      return {
        path: str(a, k.path, false) ?? str(a, 'path', false) ?? str(a, 'notebook_path'),
        cell: cell === undefined || cell === null ? undefined : String(cell),
        source: typeof source === 'string' ? source : '',
        cellType: type === 'markdown' ? 'markdown' : type === 'code' ? 'code' : undefined,
        mode: mode === 'insert' || mode === 'delete' ? mode : 'replace',
      };
    },
  };
}

const CHECKS = ['types', 'lint', 'test', 'build'];

const CHECK_ALIASES: Record<string, CheckName> = {
  types: 'types',
  type: 'types',
  typecheck: 'types',
  tsc: 'types',
  lint: 'lint',
  linter: 'lint',
  eslint: 'lint',
  test: 'test',
  tests: 'test',
  unit: 'test',
  build: 'build',
  compile: 'build',
};

/** The project's own checks in one call, on every surface (no model was trained on a tool like it). */
function checkBinding(): ToolBinding {
  return {
    def: checkTool,
    spec: {
      name: 'check',
      description: `Runs project typecheck, lint, and tests (plus build when in only), reporting file:line failures. path: subpackage; filter: test pattern; related: changed-file tests; before: pre-session code; probe: test sensitivity. meets: criteria proved on pass.`,
      parameters: obj({ only: { type: 'array', items: { type: 'string', enum: CHECKS } }, path: { type: 'string' }, filter: { type: 'string' }, related: { type: 'boolean' }, before: { type: 'boolean' }, probe: { type: 'boolean' }, meets: MEETS }, []),
    },
    normalize: (a) => {
      const rawOnly = strs(a.only);
      let only: CheckName[] | undefined;
      if (rawOnly?.length) {
        const seen = new Set<CheckName>();
        for (const item of rawOnly) {
          const mapped = CHECK_ALIASES[item.trim().toLowerCase()];
          if (!mapped) throw new ToolInputError(`Parameter "only" entries must be one of ${CHECKS.join(', ')}, received ${JSON.stringify(item)}.`);
          seen.add(mapped);
        }
        only = [...seen];
      }
      return { only, path: str(a, 'path', false), filter: str(a, 'filter', false), related: bool(a, 'related'), before: bool(a, 'before'), probe: bool(a, 'probe') };
    },
  };
}

/** Arguments of the job tools (job, background_job): output, input, wait and kill. */
function jobArgs(a: Record<string, unknown>) {
  const id = str(a, 'id', false) ?? str(a, 'job_id', false) ?? str(a, 'shell_id', false) ?? str(a, 'bash_id');
  const rawAction = str(a, 'action', false)?.trim().toLowerCase();
  let action: 'output' | 'input' | 'wait' | 'kill';
  if (!rawAction || rawAction === 'output' || rawAction === 'read' || rawAction === 'status' || rawAction === 'logs') action = 'output';
  else if (rawAction === 'input' || rawAction === 'write' || rawAction === 'send' || rawAction === 'stdin') action = 'input';
  else if (rawAction === 'wait') action = 'wait';
  else if (rawAction === 'kill' || rawAction === 'stop' || rawAction === 'terminate' || rawAction === 'cancel') action = 'kill';
  else throw new ToolInputError(`Parameter "action" needs one of output, input, wait, kill, received ${JSON.stringify(a.action)}.`);
  return {
    id,
    action,
    filter: str(a, 'filter', false),
    input: str(a, 'text', false) ?? str(a, 'input', false),
    until: str(a, 'until', false),
    timeoutMs: num(a, 'timeout_ms'),
  };
}

const JOB_PARAMS = obj(
  { id: { type: 'string' }, action: { type: 'string', enum: ['output', 'input', 'wait', 'kill'] }, text: { type: 'string' }, filter: { type: 'string' }, until: { type: 'string' }, timeout_ms: { type: 'integer' } },
  ['id', 'action'],
);

/** The session's history beyond what compaction kept: a tool output in full, a message by #N, or words found anywhere. */
function recallBinding(): ToolBinding {
  return {
    def: recallTool,
    spec: {
      name: 'recall',
      description: `Retrieves pruned/compacted session history: pass call_id (optional query filter), message (#N), or query (words/regex) across messages and outputs.`,
      parameters: obj({ call_id: { type: 'string' }, message: { type: 'integer', description: '0-based message index (#N).' }, query: { type: 'string' }, from: { type: 'number' } }, []),
    },
    normalize: (a) => {
      const rawMsg = a.message;
      const message =
        typeof rawMsg === 'number' && Number.isSafeInteger(rawMsg) && rawMsg >= 0
          ? rawMsg
          : typeof rawMsg === 'string' && /^\s*#?\d+\s*$/.test(rawMsg)
            ? Number(rawMsg.trim().replace(/^#/, ''))
            : rawMsg === undefined ? undefined : invalid('message', 'a nonnegative message index', rawMsg);
      if (message !== undefined && !Number.isSafeInteger(message)) invalid('message', 'a safe message index', rawMsg);
      return {
        callId: str(a, 'call_id', false) ?? str(a, 'callId', false),
        message,
        query: str(a, 'query', false),
        from: num(a, 'from'),
      };
    },
  };
}

/** Notes on the project that start every later session's prompt. */
function rememberBinding(): ToolBinding {
  return {
    def: rememberTool,
    spec: {
      name: 'remember',
      description: `Saves one durable rule/fact for future sessions (scope: project|global; replaces: exact note to update). Never save task-only notes, secrets, or transient errors.`,
      parameters: obj({ note: { type: 'string' }, scope: { type: 'string', enum: ['project', 'global'] }, replaces: { type: 'string' } }, ['note']),
    },
    normalize: (a) => ({ note: str(a, 'note'), scope: str(a, 'scope', false) === 'global' ? 'global' : 'project', replaces: str(a, 'replaces', false) }),
  };
}

/** The tool that loads the ones the main session holds back until it needs them. */
export function loadToolsBinding(media?: string[]): ToolBinding {
  const extra = media?.length ? ` Also unlocks and loads on-demand media tools: ${media.join(', ')}.` : '';
  return {
    def: loadToolsTool,
    spec: {
      name: 'load_tools',
      description: `Loads full instructions and schemas for deferred tools listed in short.${extra}`,
      parameters: obj({ names: { type: 'array', items: { type: 'string' } } }, ['names']),
    },
    normalize: (a) => ({ names: strs(a.names) ?? [] }),
  };
}

/** A fresh read-only sub-agent reviews the session's net change against the request and the criteria. */
function reviewBinding(): ToolBinding {
  return {
    def: reviewTool,
    spec: {
      name: 'review',
      description: `Fresh read-only sub-agent reviewing the net diff for path:line bugs, missed edge cases, and missing tests. Only for large/risky logic changes, not small fixes or browser-checked UI.`,
      parameters: obj({ focus: { type: 'string' } }, []),
    },
    normalize: (a) => ({ focus: str(a, 'focus', false) }),
  };
}

function briefBinding(): ToolBinding {
  return {
    def: briefTool,
    spec: {
      name: 'brief',
      description: `Runs a research agent to study real examples, choose a direction, and lock reviewable criteria before making an open-ended deliverable (site, film, poster, deck, game) from a brief prompt. Not for fixes, edits to existing work, or specced code. note: extra user constraints to pass on.`,
      parameters: obj({ note: { type: 'string' } }, []),
    },
    normalize: (a) => ({ note: str(a, 'note', false) }),
  };
}

/** Watching a rendered video as a viewer would: motion over time, freezes, jumps, fast moves, hits against a cut list. */
function watchBinding(): ToolBinding {
  return {
    def: watchTool,
    spec: {
      name: 'watch',
      description: `Inspects a rendered video frame-by-frame (requires ffmpeg), reporting freezes, jumps, fast unblurred motion, loudness, cut/audio-hit sync against optional cuts (YAML/JSON), and recycled shot compositions (>=8 shots). Attaches motion timeline and 12 frames (at: start seconds).`,
      parameters: obj({ path: { type: 'string' }, cuts: { type: 'string' }, at: { type: 'number' } }, ['path']),
    },
    normalize: (a) => ({ path: str(a, 'path'), cuts: str(a, 'cuts', false), at: num(a, 'at') }),
  };
}

/** A film rendered from an animation page frame by frame, where a browser is found. */
function filmBinding(skills?: boolean): ToolBinding {
  return {
    def: filmTool,
    spec: {
      name: 'film',
      description: skills === false
        ? `Renders a deterministic animation HTML page defining window.seek(t) (optional window.ready Promise, window.duration, and window.filmEvents Foley cues) via browser + ffmpeg to out (.mp4, .gif, .apng, .webp), full-res keyframe stills (stills: [t1, t2]), 0.1s continuity strips (strip: {from, to, step}), 1:1 loupe crops (crop: [x,y,w,h]), or 12-frame preview sheet (preview: true). Auto-injects offline ES module importmap for 'three', 'three/addons/', '@favilla/npr', 'animejs', and '@favilla/transitions', plus <script src="/__favilla/motion.js"> MotionKit({seed}) (m.spring, m.follow, m.relay, m.eyeTrace, m.stage3D, m.compositor, and auto-analyzed m.audio(t) when sound is set) and <script src="/__favilla/paint.js"> PaintStudio. Supports parallel cached segment rendering (workers, cache), procedural Foley sfx + voiceover ducking (sfx, voice), seconds (seconds overrides window.duration), size [w,h], fps, from/to, blur (2–4), pixel, scale (1..16).`
        : `Renders an animation HTML page (window.seek(t); offline importmap for 'three', 'three/addons/', '@favilla/npr', 'animejs', '@favilla/transitions'; <script src="/__favilla/motion.js"> MotionKit with m.spring/follow/relay, m.stage3D, m.compositor, and m.audio(t); <script src="/__favilla/paint.js"> PaintStudio) to out (.mp4, .gif, .apng, .webp), full-res keyframe stills (stills: [t,...]), 0.1s action strip (strip: {from, to, step}), crop [x,y,w,h], or preview: true. Supports procedural Foley sfx / window.filmEvents + voice mix, cached parallel workers, seconds (seconds overrides window.duration), size [w,h], fps, sound, from/to, blur, pixel, scale. Read motion or pixel skill first.`,
      parameters: obj(
        {
          page: { type: 'string' },
          sound: { type: 'string' },
          voice: { type: 'string', description: 'Optional narration/voiceover audio path mixed cleanly with subtle BGM ducking.' },
          sfx: {
            description: 'Optional procedural Foley cues array [{at, type: "whoosh"|"impact"|"sub-drop"|"riser"|"click"|"shimmer"|"boom"|"footstep", gain?, pitch?, duration?, pan?}] or JSON/YAML path (also reads window.filmEvents automatically).',
            anyOf: [{ type: 'string' }, { type: 'array', items: { type: 'object' } }],
          },
          out: { type: 'string' },
          seconds: { type: 'number' },
          fps: { type: 'number' },
          size: { type: 'array', items: { type: 'number' } },
          from: { type: 'number' },
          to: { type: 'number' },
          stills: { type: 'array', items: { type: 'number' }, description: 'Render full-res PNG keyframes at these timestamps (seconds) for fast director lighting/composition QA without encoding video.' },
          strip: {
            type: 'object',
            description: 'Render a high-res action continuity strip {from, to, step?: 0.1, cols?} across a transition or fast beat.',
            properties: { from: { type: 'number' }, to: { type: 'number' }, step: { type: 'number' }, cols: { type: 'integer' } },
            required: ['from', 'to'],
          },
          crop: { type: 'array', items: { type: 'number' }, description: '[x, y, w, h] pixel loupe crop applied to stills, strip, or preview.' },
          preview: { type: 'boolean' },
          blur: { type: 'integer' },
          pixel: { type: 'boolean' },
          scale: { type: 'integer' },
          workers: { type: 'integer', description: 'Parallel browser render workers for multi-segment .mp4 renders (1..6).' },
          cache: { type: 'boolean', description: 'Reuse cached unchanged ~2s video segments on iterative re-renders (default true).' },
        },
        ['page'],
      ),
    },
    normalize: (a) => ({
      page: str(a, 'page'),
      sound: str(a, 'sound', false),
      voice: str(a, 'voice', false),
      sfx: typeof a.sfx === 'string' || Array.isArray(a.sfx) ? (a.sfx as never) : undefined,
      out: str(a, 'out', false),
      seconds: num(a, 'seconds'),
      fps: num(a, 'fps'),
      size: numberList(a.size, 'size', 2) as [number, number] | undefined,
      from: num(a, 'from'),
      to: num(a, 'to'),
      stills: arrayOption(a.stills, 'stills')?.map((x) => numberValue(x, 'stills')),
      strip: a.strip && typeof a.strip === 'object' && !Array.isArray(a.strip)
        ? {
            from: numberValue((a.strip as Record<string, unknown>).from, 'strip.from'),
            to: numberValue((a.strip as Record<string, unknown>).to, 'strip.to'),
            step: (a.strip as Record<string, unknown>).step === undefined ? undefined : numberValue((a.strip as Record<string, unknown>).step, 'strip.step'),
            cols: (a.strip as Record<string, unknown>).cols === undefined ? undefined : numberValue((a.strip as Record<string, unknown>).cols, 'strip.cols'),
          }
        : undefined,
      crop: a.crop === undefined ? undefined : (numberList(a.crop, 'crop', 4) as [number, number, number, number]),
      preview: bool(a, 'preview') ?? false,
      blur: num(a, 'blur'),
      pixel: bool(a, 'pixel') ? true : undefined,
      scale: num(a, 'scale'),
      workers: num(a, 'workers'),
      cache: a.cache === undefined ? undefined : bool(a, 'cache'),
    }),
  };
}

/**
 * Music from a score in bars, rendered from recorded instruments where a browser is found. The description carries the
 * score's grammar, since skills are off in some runs.
 */
function musicBinding(skills?: boolean): ToolBinding {
  return {
    def: musicTool,
    spec: {
      name: 'music',
      description: skills === false
        ? `Writes (.music.yaml via doc) and renders bar scores on a hybrid acoustic + physical-modeling/synth workstation with tempo-solved film sync, programmable per-part sound/FX/automation, modulated FDN/plate/shimmer reverb, WAV + beats JSON, piano roll, and bar-by-bar report (plan: true for fast symbolic check; bars: [from, to] for phrase audition; out for WAV path). Score fields: cue, length (s), fps, key, meter, tempo, groove (true allows tuneless riff/electronic cues), swing (0..0.35), palette (chamber | orchestral | pastoral | mallets | keys | hybrid | rock | electronic | lofi | custom), room (dry | studio | salon | chamber | hall | church | plate | shimmer), master ({saturation, stereoWidth, reverbMix}), loudness (music/master -15 | film -14 | bed | dB), cuts, sync ([{at, bar, beat, name, hit}]). Voices include recorded orchestra/chamber/choir/piano plus 22 code-modeled instruments: acoustic-guitar, nylon-guitar, koto, epiano/rhodes, crystal-bell, modeled-violin, modeled-cello, electric-guitar/rhythm-guitar/clean-guitar, lead-guitar, electric-bass, supersaw, analog-pad, synth-pluck, synth-brass, sub-bass/808, reese-bass, kick, snare, hihat, clap, taiko, braam, riser. Supports chords (Dmaj9, F#m7b5, power chords D5/Bb5), inline dyads/chords "[D2+A2+D3]!:.5", articulations (. staccato, - tenuto, > accent, ^ marcato, ! spiccato/palm-mute, * pizz, /Pitch glide), drum grids (pattern: "X..x ..o. X.x. ..og", step: 0.25), sound ({cutoff, resonance, brightness, warmth, drive, attack, release, vibrato, unison, detune, pan, width, modelBlend}), fx ({reverbSend, chorus, sidechain, delay: {time: "1/8d", feedback, mix, pingPong}}), and bar automation (automate: {cutoff: "1: 600 -> 5: 8200", gainDb, send, drive, pan}).`
        : `Renders music from a .music.yaml bar score (written via doc) on a hybrid recorded + physical-modeling & synth workstation with programmable per-part sound/FX/automation, modulated FDN/plate/shimmer spaces, tempo-solved film sync, WAV + beats output, piano roll, and bar-by-bar report. Read music skill before first call. Score fields: key, meter, tempo, groove, swing, palette, room, master, loudness, cuts, sync, parts (supports sound, fx, automate, pattern drum grids), chords, motifs/cells, dynamics, end (plan: true checks timing/harmony in ms).`,
      parameters: obj({ path: { type: 'string' }, doc: { type: 'string' }, plan: { type: 'boolean' }, bars: { type: 'array', items: { type: 'integer' }, description: 'Optional [fromBar, toBar] 1-based range for fast phrase auditioning.' }, out: { type: 'string' } }, ['path']),
    },
    normalize: (a) => ({ path: str(a, 'path'), doc: typeof a.doc === 'string' || a.doc === undefined ? a.doc : a.doc && typeof a.doc === 'object' && !Array.isArray(a.doc) ? JSON.stringify(a.doc) : invalid('doc', 'a score or its text', a.doc), plan: bool(a, 'plan') ?? false, bars: numberList(a.bars, 'bars', 2) as [number, number] | undefined, out: str(a, 'out', false) }),
  };
}

/**
 * Painting by hand-drawn means on every surface where a browser is found: Favilla's own tool and document, so the
 * description carries what the document can say (skills are off in some runs).
 */
function paintBinding(skills?: boolean): ToolBinding {
  return {
    def: paintTool,
    spec: {
      name: 'paint',
      description: skills === false
        ? `Paints/retouches layered 2D raster art on cached persistent canvases (outside project; unchanged layers cached; broken scripts preserve prior layer; restore: "best"|"clean" rollback) and cuts subjects from backgrounds (cut, key, tolerance, soft, flood, trim, size). Not for UI icons, charts, diagrams, or logos; for text overlays, paint art in scratch and set HTML/CSS via browser(out). Pass out on the first doc call, structure doc into bottom-to-top named layers: [{name, blend, opacity, lightWrap, clip, cel, defocus, script, items}], inspect via inspect: true or look [x,y,w,h], and edit single layers via layer + mode ("add"|"replace"). Document fields: size [w,h], seed, tile, paper, adjust, and doc-level pixel (boolean, scale 2..16, or {palette, scale, lockPalette, quantize}; top-level pixel is boolean with top-level scale). Layer script Studio s: 3D anatomy & cloth (s.mannequin, s.sweep, s.drape with joints/pinch folds, s.hand, s.creature, s.flock, s.light3d 2.5D relief lighting, s.relight/s.cel; legacy s.figure/s.bust/s.head), cross-layer anchors (s.pin/s.at), sky/terrain/water (s.wash, s.cloud, s.ridge, s.meadow, s.water, s.foliage, s.rain), brushwork & micro-materials (s.fill, s.ink continuous wet/dry calligraphy, s.brush, s.knife, s.dabs, s.stroke, s.material projective foliage/bark/masonry/shingle/woven/waterRipple, s.scatter perspective blue-noise instancing, s.ribbon, s.locks), perspective & 3D (s.persp, s.cam3d), light/atmosphere (s.projectLight, s.dapple, s.rays, s.mist, s.glaze, s.motes), print & UI plates (s.stock, s.engrave, s.halftone, s.inkpress, s.gradeForUi, s.focalPoint), and pixel art (s.px/s.pixel with spritesheet JSON atlas).`
        : `Paints/retouches layered raster art on cached canvases (restore: "best"|"clean" rollback) and cuts subjects from backgrounds in one call (cut, key, tolerance, soft, trim). Supports Studio JS scripts: 3D anatomical character proportions & cloth folds (s.mannequin, s.sweep, s.drape, s.hand, s.creature, s.pin/s.at), 2.5D relief volumetric lighting (s.light3d), continuous wet/dry ink & projective micro-materials (s.ink, s.material, s.scatter), plein-air sky/terrain/water (s.wash, s.cloud, s.ridge, s.meadow, s.water, s.foliage), brushwork (s.fill, s.brush, s.dabs, s.stroke), 2D/3D perspective (s.persp, s.cam3d), surface light (s.projectLight, s.dapple, s.rays, s.relight), and UI print/grading plates (s.stock, s.engrave, s.halftone, s.gradeForUi, s.focalPoint). Read paint skill first. For pixel art sprites, scenes, tilesets, or spritesheets, read pixel skill first and pass pixel: true (with optional integer scale 1..16).`,
      parameters: obj(
        {
          canvas: { type: 'string' },
          doc: { type: 'string' },
          layers: {
            type: 'array',
            description: 'Batch-create or update multiple layers in ONE render pass instead of separate calls: [{name, below?, mode?: "add"|"replace", blend?, opacity?, clip?, script?, items?, cel?, lightWrap?, defocus?}].',
            items: { type: 'object' },
          },
          layer: { type: 'string' },
          below: { type: 'string', description: 'Place this layer directly below the named layer.' },
          items: { type: 'string' },
          script: { type: 'string', description: 'JS generator running on the layer with Studio `s` (s.mannequin, s.sweep, s.drape, s.light3d, s.ink, s.material, s.scatter, s.pin/s.at, s.wash, s.cloud, s.ridge, s.meadow, s.water, s.fill, s.brush, s.dabs, s.stroke, s.persp, s.cam3d, s.projectLight, s.relight/cel, s.gradeForUi, s.focalPoint, s.px).' },
          mode: { type: 'string', enum: ['add', 'replace'] },
          blend: { type: 'string' },
          opacity: { type: 'number' },
          clip: { type: 'string' },
          cel: { type: 'string', description: 'Subject relighting/cel pass YAML/JSON (e.g. "{ambient: \'#2b3b55\', ambientStrength: 0.5, light: [680, 110], rim: \'#f5fbff\', bounce: \'#e8a258\', transmit: 0.45, trace: 0.5}" or "true").' },
          lightWrap: { type: 'number', description: 'Optical backlight rim-wrap (0..1) bleeding bright underlying backdrop color softly onto foreground silhouette edges.' },
          defocus: { type: 'number', description: 'Depth-of-field blur in px for foreground/background planes.' },
          set: { type: 'string' },
          remove: { type: 'array', items: { type: 'string' } },
          undo: { type: 'integer' },
          restore: { type: 'string', enum: ['best', 'clean'], description: 'Roll back canvas in one step to its highest-scoring pass ("best") or clean baseline ("clean").' },
          out: { type: 'string' },
          look: { type: 'array', items: { type: 'number' } },
          grid: { type: 'boolean' },
          inspect: { type: 'boolean', description: 'Return a 4-panel Optical Proof Sheet (3-value squint, horizontal mirror, auto 2x focal & contact/detail loupes) to sharpen visual self-critique.' },
          observe: { type: 'boolean' },
          path: { type: 'string' },
          cut: { type: 'string' },
          key: { type: 'string' },
          tolerance: { type: 'number' },
          soft: { type: 'number' },
          flood: { type: 'boolean' },
          trim: { type: 'boolean' },
          size: { type: 'array', items: { type: 'number' } },
          pixel: { type: 'boolean', description: 'Crisp integer pixel-art mode (nearest-neighbor, zero AA, zero-margin trim on cut; enables s.px/s.pixel rasterizer & spritesheet JSON export).' },
          scale: { type: 'integer', description: 'Integer nearest-neighbor export upscale factor (1..16) for pixel art (e.g. paint at 32×32, export 4× as 128×128).' },
        },
        [],
      ),
    },
    normalize: (a) => ({
      canvas: a.canvas === undefined ? undefined : stringValue(a.canvas, 'canvas'),
      doc: typeof a.doc === 'string' && a.doc.trim() ? a.doc : a.doc && typeof a.doc === 'object' ? JSON.stringify(a.doc) : undefined,
      layers: typeof a.layers === 'string' || Array.isArray(a.layers) ? (a.layers as string | Record<string, unknown>[]) : undefined,
      layer: a.layer === undefined ? undefined : stringValue(a.layer, 'layer'),
      below: a.below === undefined ? undefined : stringValue(a.below, 'below'),
      items: typeof a.items === 'string' || Array.isArray(a.items) ? (a.items as string | unknown[]) : undefined,
      script: str(a, 'script', false),
      mode: a.mode === 'replace' ? 'replace' : a.mode === 'add' ? 'add' : undefined,
      blend: a.blend === undefined ? undefined : stringValue(a.blend, 'blend'),
      opacity: a.opacity === undefined ? undefined : numberValue(a.opacity, 'opacity'),
      clip: a.clip === undefined ? undefined : stringValue(a.clip, 'clip'),
      cel: typeof a.cel === 'boolean' || typeof a.cel === 'string' || (a.cel && typeof a.cel === 'object') ? (a.cel as boolean | string | Record<string, unknown>) : undefined,
      lightWrap: typeof a.lightWrap === 'boolean' ? a.lightWrap : a.lightWrap === undefined ? undefined : numberValue(a.lightWrap, 'lightWrap'),
      defocus: a.defocus === undefined ? undefined : numberValue(a.defocus, 'defocus'),
      set: typeof a.set === 'string' || (a.set && typeof a.set === 'object') ? (a.set as string | Record<string, unknown>) : undefined,
      remove: strs(a.remove),
      undo: a.undo === undefined ? undefined : integerOption(a, 'undo'),
      out: a.out === undefined ? undefined : stringValue(a.out, 'out'),
      look: a.look === undefined ? undefined : numberList(a.look, 'look', 4),
      grid: a.grid === undefined ? undefined : bool(a, 'grid'),
      observe: a.observe === undefined ? undefined : bool(a, 'observe'),
      path: a.path === undefined ? undefined : stringValue(a.path, 'path'),
      cut: a.cut === undefined ? undefined : stringValue(a.cut, 'cut'),
      key: a.key === undefined ? undefined : stringValue(a.key, 'key'),
      tolerance: a.tolerance === undefined ? undefined : numberValue(a.tolerance, 'tolerance'),
      soft: a.soft === undefined ? undefined : numberValue(a.soft, 'soft'),
      flood: a.flood === undefined ? undefined : bool(a, 'flood'),
      trim: a.trim === undefined ? undefined : bool(a, 'trim'),
      size: a.size === undefined ? undefined : numberList(a.size, 'size', 2),
      restore: a.restore === 'best' || a.restore === 'clean' ? a.restore : undefined,
      inspect: a.inspect === undefined ? undefined : bool(a, 'inspect'),
      pixel: a.pixel === undefined ? undefined : bool(a, 'pixel'),
      scale: a.scale === undefined ? undefined : integerOption(a, 'scale'),
    }),
  };
}

/**
 * The agent's own criteria for done, the same tool on every surface: it is Favilla's own, so no surface has a trained
 * name for it. Called goal until 2026-11-05, Codex's and Claude Code's word for a condition the user sets.
 */
function goalBinding(): ToolBinding {
  return {
    def: goalTool,
    spec: {
      name: 'criteria',
      description: `Tracks acceptance criteria on large tasks. Pass proven item numbers via meets on check/shell when possible, or done + evidence otherwise.`,
      parameters: obj(
        { objective: { type: 'string' }, criteria: { type: 'array', items: { type: 'string' } }, done: { type: 'array', items: { type: 'integer' } }, evidence: { type: 'string' }, active: { type: 'integer' }, clear: { type: 'boolean' } },
        [],
      ),
    },
    normalize: (a) => ({
      objective: str(a, 'objective', false),
      criteria: strs(a.criteria),
      done: a.done === undefined ? undefined : (Array.isArray(a.done) || typeof a.done === 'string' && a.done.trimStart().startsWith('[') ? arrayOption(a.done, 'done')! : [a.done]).map(v => {
        const n = numberValue(v, 'done');
        return Number.isSafeInteger(n) && n >= 1 ? n : invalid('done', 'positive integer indices', v);
      }),
      evidence: str(a, 'evidence', false),
      active: num(a, 'active'),
      clear: bool(a, 'clear'),
    }),
  };
}


/** A symbol's definition, references, or workspace-wide search from the language server: offered in folders of code only. */
function symbolsBinding(): ToolBinding {
  return {
    def: symbolsTool,
    spec: {
      name: 'symbols',
      description: `Finds exact symbol definition, references (path + 1-based line + symbol/column), workspace symbol by name (find="workspace", symbol), or compact repository/subtree architecture map (find="map", path?).`,
      parameters: obj(
        {
          path: { type: 'string' },
          line: { type: 'integer' },
          symbol: { type: 'string' },
          column: { type: 'integer' },
          find: { type: 'string', enum: ['definition', 'references', 'workspace', 'map'] },
        },
        ['find'],
      ),
    },
    normalize: (a) => {
      const f = str(a, 'find', false)?.trim().toLowerCase();
      const pathArg = str(a, 'path', false) ?? str(a, 'file_path', false);
      const symbolArg = str(a, 'symbol', false) ?? str(a, 'query', false);
      let find: 'definition' | 'references' | 'workspace' | 'map';
      if (!f) find = !pathArg && symbolArg ? 'workspace' : 'definition';
      else if (f === 'definition' || f === 'references' || f === 'workspace' || f === 'map') find = f;
      else if (f === 'repo_map' || f === 'architecture') find = 'map';
      else throw new ToolInputError(`Parameter "find" needs one of definition, references, workspace, map, received ${JSON.stringify(a.find)}.`);
      return {
        path: pathArg,
        line: num(a, 'line'),
        symbol: symbolArg,
        column: num(a, 'column'),
        find,
      };
    },
  };
}

function mailBinding(accounts: string[]): ToolBinding {
  return {
    def: mailTool,
    spec: {
      name: 'mail',
      description: `Accesses configured email (${accounts.join(', ')}). actions: accounts | search (query in Gmail syntax, folder, limit=20) | read (id, save_to?) | draft / send (to, cc, bcc, subject, body, attachments, reply_to, reply_all; send asks user approval) | mark (ids + read/starred/archive/move/label/unlabel). account selects mailbox.`,
      parameters: obj(
        {
          action: { type: 'string', enum: [...MAIL_ACTIONS] },
          account: { type: 'string' },
          query: { type: 'string' },
          folder: { type: 'string' },
          limit: { type: 'number' },
          id: { type: 'string' },
          ids: { type: 'array', items: { type: 'string' } },
          save_to: { type: 'string' },
          to: { type: 'array', items: { type: 'string' } },
          cc: { type: 'array', items: { type: 'string' } },
          bcc: { type: 'array', items: { type: 'string' } },
          subject: { type: 'string' },
          body: { type: 'string' },
          attachments: { type: 'array', items: { type: 'string' } },
          reply_to: { type: 'string' },
          reply_all: { type: 'boolean' },
          read: { type: 'boolean' },
          starred: { type: 'boolean' },
          archive: { type: 'boolean' },
          move: { type: 'string' },
          label: { type: 'string' },
          unlabel: { type: 'string' },
        },
        ['action'],
      ),
    },
    normalize: (a) => {
      const action = str(a, 'action') as (typeof MAIL_ACTIONS)[number];
      if (!MAIL_ACTIONS.includes(action)) throw new ToolInputError(`action is one of ${MAIL_ACTIONS.join(', ')}.`);
      return {
        action,
        account: str(a, 'account', false),
        query: str(a, 'query', false),
        folder: str(a, 'folder', false),
        limit: num(a, 'limit'),
        id: str(a, 'id', false),
        ids: strs(a.ids),
        saveTo: str(a, 'save_to', false),
        to: strs(a.to),
        cc: strs(a.cc),
        bcc: strs(a.bcc),
        subject: str(a, 'subject', false),
        body: str(a, 'body', false),
        attachments: strs(a.attachments),
        replyTo: str(a, 'reply_to', false),
        replyAll: bool(a, 'reply_all'),
        read: bool(a, 'read'),
        starred: bool(a, 'starred'),
        archive: bool(a, 'archive'),
        move: str(a, 'move', false),
        label: str(a, 'label', false),
        unlabel: str(a, 'unlabel', false),
      };
    },
  };
}

function attemptsBinding(): ToolBinding {
  return {
    def: attemptsTool,
    spec: {
      name: 'attempts',
      description: `Runs count (2–5, default 3) isolated sub-agents in git worktrees, scores each with check (or project checks), and applies the winner to the working tree. Use for hard, test-verifiable code changes or after repeated failures. task: complete self-contained brief.`,
      parameters: obj({ task: { type: 'string' }, count: { type: 'integer' }, check: { type: 'string' } }, ['task']),
    },
    normalize: (a) => ({ task: str(a, 'task'), count: num(a, 'count'), check: str(a, 'check', false) }),
  };
}

function computerBinding(): ToolBinding {
  return {
    def: desktopTool,
    spec: {
      name: 'computer',
      description: `Controls desktop GUI apps outside files/shell/browser; returns a screenshot. list:true lists windows; window filters/focuses by title. actions run in order: click ([x,y], button?, double?), move, drag, stroke ([[x,y],...], ms?), scroll (lines, at?), type, key ("ctrl+s"), wait (ms), focus, zoom ([x,y,w,h]). Stop if user moves cursor to top-left corner.`,
      parameters: obj(
        {
          window: { type: 'string' },
          actions: { type: 'array', items: { type: 'object' } },
          list: { type: 'boolean' },
        },
        [],
      ),
    },
    normalize: (a) => {
      const actions = arrayOption(a.actions, 'actions') ?? [];
      for (const [i, x] of actions.entries()) {
        if (!x || typeof x !== 'object' || !Object.keys(x).some((k) => DESKTOP_ACTIONS.includes(k))) throw new ToolInputError(`Action ${i + 1} needs one of ${DESKTOP_ACTIONS.join(', ')}.`);
      }
      return { window: str(a, 'window', false), actions, list: bool(a, 'list') };
    },
  };
}

const browserTargets = ['ref', 'target', 'selector'];
// In priority order. A verb in `type` needs evidence it isn't just text for the focused field.
const browserPayloads: Record<string, string[]> = {
  wait: ['ms', 'timeout', 'duration', ...browserTargets],
  click: [...browserTargets, 'x'], hover: [...browserTargets, 'x'],
  check: [...browserTargets, 'x'], uncheck: [...browserTargets, 'x'],
  fill: browserTargets, select: browserTargets, upload: browserTargets,
  press: ['key'], scroll: ['delta', 'y', 'top', ...browserTargets], js: ['code', 'script'],
  tab: ['tab', 'value'], stroke: ['stroke', 'points'], zoom: ['zoom', 'region'],
  reload: [], back: [], forward: [], read: [], measure: [],
};

export function normalizeBrowserAction(raw: unknown, index: number): BrowserAction {
  const label = `Action ${index + 1}`;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) invalid(label, 'an action object', raw);
  const x = { ...raw } as Record<string, unknown>;
  if (typeof x.observe === 'boolean') delete x.observe;

  const explicit = typeof x.action === 'string' ? x.action : typeof x.kind === 'string' ? x.kind : undefined;
  const v = (explicit ?? (typeof x.type === 'string' ? x.type : '')).trim().toLowerCase();
  const known = ACTION_KEYS.includes(v);
  if (explicit !== undefined && !known) invalid(label, `one of ${ACTION_KEYS.join(', ')}`, raw);
  const keys = known ? browserPayloads[v] : undefined;
  const companion = keys?.find(k => x[k] != null);
  const tagged = explicit !== undefined || (keys && !('into' in x) &&
    (companion !== undefined || (!keys.length && !('text' in x) && !('value' in x))));

  if (v === 'type' && (explicit !== undefined || (x.type === 'type' && typeof x.text === 'string'))) {
    const text = explicit !== undefined ? x.value ?? x.text : x.text;
    if (typeof text !== 'string') invalid(`${label} (type)`, 'a text string', raw);
    const into = x.into ?? x.ref ?? x.target ?? x.selector;
    return into ? { type: text, into: String(into) } : { type: text };
  }

  let action = x;
  if (tagged) {
    const payload = companion === undefined ? x[v] : x[companion];
    action = { [v]: keys?.length ? payload : true };
    if (companion === 'x') {
      if (v !== 'click' || typeof x.x !== 'number' || typeof x.y !== 'number')
        invalid(`${label} (${v})`, v === 'click' ? 'a target or numeric x and y' : 'a ref or selector', raw);
      action.click = [x.x, x.y];
    }
    if (action[v] == null) invalid(`${label} (${v})`, 'an action payload', raw);
    const options = v === 'click' ? ['double', 'button', 'hold'] : v === 'select' ? ['option'] :
      v === 'upload' ? ['files'] : v === 'stroke' ? ['ms'] : v === 'tab' ? ['url'] : [];
    for (const k of options) if (k in x) action[k] = x[k];
  }
  if ('fill' in action) {
    const value = typeof x.value === 'string' ? x.value : typeof x.text === 'string' ? x.text : undefined;
    if (value === undefined) invalid(`${label} (fill)`, 'a string "value" (or "text")', x);
    action.value = value;
    delete action.text;
  }
  if (action.wait && typeof action.wait === 'object' && 'ms' in action.wait && typeof action.wait.ms === 'number')
    action.wait = action.wait.ms;
  if (action.wait === undefined && typeof x.ms === 'number' && !ACTION_KEYS.some(k => k !== 'wait' && k in action))
    return { wait: x.ms };
  if (!Object.keys(action).some(k => ACTION_KEYS.includes(k))) invalid(label, `one of ${ACTION_KEYS.join(', ')}`, x);
  return action as BrowserAction;
}

/** The browser on every surface: a page used like a person would, the screenshot tool grown up. */
function browserBinding(): ToolBinding {
  return {
    def: browserTool,
    spec: {
      name: 'browser',
      description: `Opens url (file or http) and runs ordered actions on targets ("e7", CSS, or "text=Label"): click (double?, button?, hold?), hover, fill, type (into?), select, check/uncheck, upload, press, wait (ms/ref/"load"), scroll, back/forward/reload, tab ("new"/"close"/"list"/idx), js, read, measure, stroke ([[x,y],...]), zoom ([x,y,w,h]). Options: width/height, scale (1|2), check_widths (1280×800 & 390×844), full_page, observe:false (run actions/js/measure/read without screenshot), out (PNG), show.`,
      parameters: obj(
        {
          url: { type: 'string' },
          actions: { type: 'array', items: { type: 'object', description: 'One action key per item: {click:"e3"}, {fill:"e5",value:"hi"}, {type:"hi",into:"e5"}, {press:"Enter"}, {wait:250}, {scroll:400}, {js:"..."}, {measure:true}, {zoom:[x,y,w,h]}.' } },
          width: { type: 'integer' },
          height: { type: 'integer' },
          scale: { type: 'integer', enum: [1, 2] },
          check_widths: { type: 'boolean' },
          diff_only: { type: 'boolean' },
          observe: { type: 'boolean' },
          full_page: { type: 'boolean' },
          show: { type: 'boolean' },
          out: { type: 'string' },
        },
        [],
      ),
    },
    normalize: (a) => {
      const actions = (arrayOption(a.actions, 'actions') ?? []).map(normalizeBrowserAction);
      const sc = num(a, 'scale');
      return { url: str(a, 'url', false) ?? str(a, 'target', false), actions, width: num(a, 'width'), height: num(a, 'height'), scale: sc === 2 || sc === 1 || sc === undefined ? sc : invalid('scale', '1 or 2', a.scale), observe: bool(a, 'observe'), checkWidths: bool(a, 'check_widths'), diffOnly: bool(a, 'diff_only'), fullPage: bool(a, 'full_page'), show: bool(a, 'show'), out: str(a, 'out', false) };
    },
  };
}


function todos(raw: unknown, textKey: 'content' | 'step'): Todo[] {
  if (!Array.isArray(raw)) throw new ToolInputError('Expected an array of items.');
  return raw.map((t, i) => {
    const o = (t ?? {}) as Record<string, unknown>;
    const content = String(o[textKey] ?? o.content ?? o.step ?? '').trim();
    if (!content) throw new ToolInputError(`Item ${i + 1} has no ${textKey}.`);
    const s = String(o.status ?? 'pending').toLowerCase().replace(/[\s-]/g, '_');
    const status = s === 'in_progress' || s === 'completed' ? s : s === 'done' || s === 'complete' ? 'completed' : 'pending';
    return { content, status, activeForm: typeof o.activeForm === 'string' ? o.activeForm : undefined } as Todo;
  });
}

function questions(raw: unknown): Question[] {
  const list = Array.isArray(raw) ? raw : raw ? [raw] : [];
  if (!list.length) throw new ToolInputError('Provide at least one question.');
  return list.slice(0, 4).map((q) => {
    const o = (q ?? {}) as Record<string, unknown>;
    const options = (Array.isArray(o.options) ? o.options : []).map((x) => (typeof x === 'string' ? { label: x } : { label: String((x as Record<string, unknown>).label ?? ''), description: (x as Record<string, unknown>).description as string | undefined }));
    return { question: String(o.question ?? ''), header: typeof o.header === 'string' ? o.header : undefined, options: options.filter((x) => x.label), multiSelect: !!(o.multiSelect ?? o.multi_select) };
  });
}

const questionSchema = {
  type: 'array',
  minItems: 1,
  maxItems: 4,
  items: obj(
    {
      question: { type: 'string' },
      header: { type: 'string', description: 'At most 12 characters.' },
      options: {
        type: 'array',
        minItems: 2,
        maxItems: 4,
        items: obj({ label: { type: 'string' }, description: { type: 'string', description: 'What choosing this means.' } }, ['label']),
      },
      multiSelect: { type: 'boolean' },
    },
    ['question', 'options'],
  ),
};

function scriptGuidance(shell: ShellInfo): string {
  const input = shell.kind === 'bash' || shell.kind === 'zsh' || shell.kind === 'sh'
    ? "stdin heredoc (python - <<'PY'\n...\nPY)"
    : shell.kind === 'pwsh' || shell.kind === 'powershell'
      ? "stdin here-string (@'\n...\n'@ | python -)"
      : 'a script file in the scratch folder';
  return `Use ${input} for one-off multi-line probes (not python -c; scratch files only for reusable scripts).`;
}

function webFetchBinding(name: string): ToolBinding {
  const description = 'Read a URL, PDF or JS page. Use prompt to extract facts or start to read original text at an offset.';
  return { def: webFetchTool, spec: { name, description, parameters: obj(FETCH_PROPS, ['url']) }, normalize: fetchArgs };
}

function webSearchBinding(name: string, fetch: string): ToolBinding {
  const description = `Leads are unverified. Answer from page quotes. For missing evidence, use ${fetch} or refine the query.`;
  return { def: webSearchTool, spec: { name, description, parameters: obj(SEARCH_PROPS, ['query']) }, normalize: searchArgs };
}

function askBinding(name: string, description: string): ToolBinding {
  return {
    def: askTool,
    spec: { name, description, parameters: obj({ questions: questionSchema }, ['questions']) },
    normalize: (a) => ({ questions: questions(a.questions ?? a) }),
  };
}

function normalizeEditItem(raw: unknown, index: number): { old: string; new: string; all: boolean } {
  let item: unknown = raw;
  if (typeof item === 'string' && item.trimStart().startsWith('{')) {
    try { item = JSON.parse(item); } catch { /* report original */ }
  }
  if (Array.isArray(item)) {
    if (item[0] === 'old_string' || item[0] === 'new_string') {
      throw new ToolInputError(`Parameter "edits[${index}]" must be an object {"old_string": "...", "new_string": "..."}, not a key-value array.`);
    }
    if ((item.length === 2 || item.length === 3) && typeof item[0] === 'string' && typeof item[1] === 'string') {
      return { old: item[0], new: item[1], all: item.length === 3 ? Boolean(item[2]) : false };
    }
    return invalid(`edits[${index}]`, 'an object with old_string and new_string', item);
  }
  if (!item || typeof item !== 'object') return invalid(`edits[${index}]`, 'an object with old_string and new_string', item);
  const o = item as Record<string, unknown>;
  const oldVal = o.old_string ?? o.oldString ?? o.old ?? o.search ?? o.find;
  const newVal = o.new_string ?? o.newString ?? o.new ?? o.replace ?? o.replacement ?? (o.new_string === null || o.newString === null || o.delete === true || o.remove === true ? '' : undefined);
  if (typeof oldVal === 'string' && newVal === undefined) return invalid(`edits[${index}]`, 'new_string (pass new_string: "" to delete old_string)', Object.keys(o));
  if (typeof oldVal !== 'string' || typeof newVal !== 'string') return invalid(`edits[${index}]`, 'old_string and new_string', Object.keys(o));
  return { old: oldVal, new: newVal, all: (bool(o, 'replace_all') ?? bool(o, 'replaceAll')) ?? false };
}

function normalizeEditArgs(a: Record<string, unknown>, requireRead: boolean) {
  const edits = arrayOption(a.edits, 'edits')?.map((e, i) => normalizeEditItem(e, i));
  const oldVal = a.old_string ?? a.oldString ?? a.old ?? a.search;
  const newVal = a.new_string ?? a.newString ?? a.new ?? a.replace ?? (a.new_string === null || a.newString === null ? '' : undefined);
  if (!edits?.length) {
    const knownEditKey = /^(?:path|file_path|file|filename|old_string|oldString|old|search|new_string|newString|new|replace|replace_all|replaceAll|edits)$/;
    const hasUnknownKey = Object.keys(a).some((k) => !knownEditKey.test(k));
    if (typeof oldVal === 'string' && newVal === undefined && !hasUnknownKey) {
      throw new ToolInputError('Missing required parameter "new_string" (pass "" to delete old_string).');
    }
    if (typeof oldVal !== 'string' || typeof newVal !== 'string') return invalid('edit', 'old_string and new_string, or edits', Object.keys(a));
  }
  return {
    path: targetPath(a),
    old: typeof oldVal === 'string' ? oldVal : '',
    new: typeof newVal === 'string' ? newVal : '',
    all: bool(a, 'replace_all') ?? bool(a, 'replaceAll'),
    edits: edits?.length ? edits : undefined,
    requireRead,
  };
}

function normalizeGlobArg(v: unknown, key: string, required = false): string | undefined {
  if (Array.isArray(v) || (typeof v === 'string' && v.trimStart().startsWith('[') && v.trimEnd().endsWith(']'))) {
    const list = strs(v);
    if (list?.length) return list.length === 1 ? list[0] : `{${list.join(',')}}`;
  }
  return stringValue(v, key, required);
}

function taskBinding(name: string, agentType: 'subagent_type' | 'agent_type' | 'type', description: string): ToolBinding {
  return {
    def: taskTool,
    spec: {
      name,
      description,
      parameters: obj(
        {
          description: { type: 'string', description: agentType === 'type' ? '3-5 words' : '3-5 words.' },
          prompt: { type: 'string', ...(agentType === 'subagent_type' ? { description: 'The complete brief.' } : {}) },
          [agentType]: { type: 'string', enum: ['explore', 'general'] },
          files: { type: 'array', items: { type: 'string' }, description: 'Allowed write paths/globs for general agents; overlapping sets run serially.' },
          ...agentProps(),
        },
        ['description', 'prompt'],
      ),
    },
    normalize: (a) => {
      const rawKind = str(a, agentType, false) ?? str(a, 'type', false) ?? str(a, 'subagent_type', false) ?? str(a, 'agent_type', false) ?? str(a, 'agent', false);
      const kind = rawKind?.trim().toLowerCase();
      if (kind !== undefined && kind !== 'explore' && kind !== 'general') {
        throw new ToolInputError(`Parameter "${agentType}" needs explore or general, received ${JSON.stringify(rawKind)}.`);
      }
      return { description: str(a, 'description'), prompt: str(a, 'prompt'), agent: kind === 'general' ? 'general' : 'explore', files: strs(a.files), ...agentChoice(a) };
    },
  };
}

function addProjectTools(tools: ToolBinding[], pc: ProfileContext): void {
  if (pc.screenshot) tools.push(browserBinding(), paintBinding(pc.skills), musicBinding(pc.skills), filmBinding(pc.skills));
  if (pc.computer && pc.role === 'main') tools.push(computerBinding());
  if (pc.role === 'main' && pc.git !== false) tools.push(attemptsBinding());
  if (pc.mail?.length && pc.role === 'main') tools.push(mailBinding(pc.mail));
  if (pc.code !== false) tools.push(symbolsBinding());
  tools.push(watchBinding());
}

function claudeProfile(pc: ProfileContext): ToolBinding[] {
  const shellLine = `Commands run in ${pc.shell.label}.`;
  const tools: ToolBinding[] = [
    {
      def: readTool,
      spec: {
        name: 'Read',
        description: `Reads a file (${pc.vision ? 'images attached; region [x,y,w,h] crops; ' : ''}max 2000 lines from offset, cat -n format; PDFs page-by-page; .docx/.xlsx/.pptx, notebooks, audio/MIDI .wav/.mp3/.ogg/.flac/.m4a/.mid, directories). Read several files in parallel.`,
        parameters: obj(
          {
            file_path: { type: 'string', description: 'Path of the file to read.' },
            offset: { type: 'integer', description: 'Line number to start from (1-based).' },
            limit: { type: 'integer', description: 'Number of lines to read.' },
            full: { type: 'boolean' },
            tail: { type: 'integer', minimum: 1 },
            ...(pc.vision ? { region: { type: 'array', items: { type: 'number' }, description: 'For one image: [x, y, width, height] in its pixels; that part comes back enlarged.' } } : {}),
          },
          ['file_path'],
        ),
      },
      normalize: (a) => ({ path: str(a, 'file_path', false) ?? str(a, 'path'), offset: num(a, 'offset'), limit: num(a, 'limit'), full: bool(a, 'full'), tail: num(a, 'tail'), region: regionBox(a.region) }),
    },
    {
      def: writeTool,
      spec: {
        name: 'Write',
        description: `Creates a file or overwrites an already-read file (use Edit for targeted changes to existing files).`,
        parameters: obj({ file_path: { type: 'string' }, content: { type: 'string', description: 'The complete file content.' } }, ['file_path', 'content']),
      },
      normalize: (a) => ({ path: str(a, 'file_path', false) ?? str(a, 'path'), content: typeof a.content === 'string' ? a.content : (str(a, 'content') ?? '') }),
    },
    {
      def: editTool,
      spec: {
        name: 'Edit',
        description: `Replaces exact text in file_path (read first; copy old_string without line-number prefix; unique unless replace_all=true).`,
        parameters: obj(
          {
            file_path: { type: 'string' },
            old_string: { type: 'string', description: 'Exact text to replace.' },
            new_string: { type: 'string', description: 'Replacement text (must differ from old_string).' },
            replace_all: { type: 'boolean', description: 'Replace every occurrence (default false).' },
          },
          ['file_path', 'old_string', 'new_string'],
        ),
      },
      normalize: (a) => normalizeEditArgs(a, true),
    },
    ...(pc.notebooks ? [notebookBinding('claude')] : []),
    {
      def: shellTool,
      spec: {
        name: 'Bash',
        description: `${shellLine} Runs non-interactive command from cwd (stdin closed). ${scriptGuidance(pc.shell)} Default timeout ${Math.round(pc.timeoutMs / 1000)}s (max 600000 ms). Use run_in_background=true for servers/REPLs or multi-minute runs (BashOutput/KillShell). Long output is truncated to a file.`,
        parameters: obj(
          {
            command: { type: 'string' },
            timeout: { type: 'integer', description: 'Timeout in milliseconds (max 600000).' },
            description: DESCRIBE,
            run_in_background: { type: 'boolean', description: 'Run without waiting (servers, watchers, or multi-minute runs).' },
            persist: { type: 'boolean', description: 'Keep this background daemon running across reloads.' },
          },
          ['command'],
        ),
      },
      normalize: (a) => ({ command: str(a, 'command'), timeoutMs: num(a, 'timeout'), description: str(a, 'description', false), background: bool(a, 'run_in_background'), persist: bool(a, 'persist'), format: 'claude' }),
    },
    {
      def: jobTool,
      spec: {
        name: 'BashOutput',
        description: `Returns new output from a run_in_background command (filter: regex), or sends input (end lines with \\n) before reading. Do not poll a running job whose completion wakes you.`,
        parameters: obj({ bash_id: { type: 'string' }, filter: { type: 'string' }, input: { type: 'string', description: "Text for the command's standard input." } }, ['bash_id']),
      },
      normalize: (a) => ({ id: str(a, 'bash_id', false) ?? str(a, 'id'), action: 'output', filter: str(a, 'filter', false), input: str(a, 'input', false) }),
    },
    {
      def: jobTool,
      spec: { name: 'KillShell', description: `Stops a background command.`, parameters: obj({ shell_id: { type: 'string' } }, ['shell_id']) },
      normalize: (a) => ({ id: str(a, 'shell_id', false) ?? str(a, 'bash_id', false) ?? str(a, 'id'), action: 'kill' }),
    },
    {
      def: grepTool,
      spec: {
        name: 'Grep',
        description: `Searches file contents with ripgrep (.gitignore respected). output_mode: files_with_matches (default)|content|count; filter with glob/type; multiline spans lines.`,
        parameters: obj(
          {
            pattern: { type: 'string' },
            path: { type: 'string', description: 'File or folder to search (default: working directory).' },
            glob: { type: 'string' },
            type: { type: 'string' },
            output_mode: { type: 'string', enum: ['files_with_matches', 'content', 'count'] },
            '-i': { type: 'boolean', description: 'Case-insensitive.' },
            '-n': { type: 'boolean', description: 'Line numbers in content mode (default true).' },
            '-A': { type: 'integer' },
            '-B': { type: 'integer' },
            '-C': { type: 'integer' },
            head_limit: { type: 'integer', description: 'Return only the first N results.' },
            multiline: { type: 'boolean' },
          },
          ['pattern'],
        ),
      },
      normalize: (a) => {
        const m = str(a, 'output_mode', false);
        return {
          pattern: str(a, 'pattern'),
          path: str(a, 'path', false),
          glob: str(a, 'glob', false),
          type: str(a, 'type', false),
          mode: m === 'content' ? 'content' : m === 'count' ? 'count' : 'files',
          ignoreCase: bool(a, '-i'),
          lineNumbers: bool(a, '-n'),
          after: num(a, '-A'),
          before: num(a, '-B'),
          context: num(a, '-C'),
          limit: num(a, 'head_limit'),
          multiline: bool(a, 'multiline'),
        };
      },
    },
    {
      def: globTool,
      spec: {
        name: 'Glob',
        description: `Finds files by name pattern, newest first (e.g. "**/*.test.ts").`,
        parameters: obj({ pattern: { type: 'string' }, path: { type: 'string', description: 'Folder to search (default: working directory).' } }, ['pattern']),
      },
      normalize: (a) => ({ pattern: normalizeGlobArg(a.pattern, 'pattern', true), path: str(a, 'path', false), ignoreCase: bool(a, 'ignore_case') ?? bool(a, '-i') }),
    },
    webFetchBinding('WebFetch'),
  ];

  if (pc.code !== false) tools.push(checkBinding());
  if (pc.search === 'client') {
    tools.push(webSearchBinding('WebSearch', 'WebFetch'));
  }
  addProjectTools(tools, pc);

  if (pc.role === 'explore') return tools.filter((t) => ['Read', 'Bash', 'BashOutput', 'KillShell', 'Grep', 'Glob', 'WebFetch', 'WebSearch', 'browser', 'symbols', 'watch'].includes(t.spec.name));
  if (pc.role === 'general') return tools;

  tools.push(
    {
      def: todoTool,
      spec: {
        name: 'TodoWrite',
        description: `Tracks >=3-step or multi-part work: create list before starting, keep one item in_progress, mark completed immediately.`,
        parameters: obj(
          {
            todos: {
              type: 'array',
              items: obj(
                {
                  content: { type: 'string', description: 'Imperative form, e.g. "Run the tests".' },
                  status: { type: 'string', enum: ['pending', 'in_progress', 'completed'] },
                  activeForm: { type: 'string', description: 'Present continuous form, e.g. "Running the tests".' },
                },
                ['content', 'status'],
              ),
            },
          },
          ['todos'],
        ),
      },
      normalize: (a) => ({ todos: todos(a.todos, 'content') }),
    },
    ...(pc.subagents !== false
      ? [
          taskBinding(
            'Task', 'subagent_type',
            `Runs an isolated sub-agent with no conversation history and returns its final report (explore: read-only research; general: may edit listed files). Give a complete self-contained brief; multiple calls run in parallel. Report appends changed files and commands run.`,
          ),
        ]
      : []),
    ...(!pc.autonomous
      ? [
          askBinding(
            'AskUserQuestion',
            `Asks 1–4 multiple-choice questions (2–4 options each) when a choice materially changes the work and neither the request nor the files settle it.`,
          ),
        ]
      : []),
    ...(pc.plan !== false
      ? [
          {
            def: planTool,
            spec: {
              name: 'ExitPlanMode',
              description: `In plan mode, submits finished markdown plan (and ordered steps) for user approval.`,
              parameters: obj({ plan: { type: 'string' }, steps: PLAN_STEPS }, ['plan']),
            },
            normalize: (a: Record<string, unknown>) => ({ plan: str(a, 'plan'), steps: strs(a.steps) }),
          },
        ]
      : []),
  );
  return tools;
}

function codexProfile(pc: ProfileContext): ToolBinding[] {
  const tools: ToolBinding[] = [
    {
      def: shellTool,
      spec: {
        name: 'shell_command',
        description: `Runs non-interactive command (${pc.shell.label}) from cwd or workdir (stdin closed). ${scriptGuidance(pc.shell)} timeout_ms default ${pc.timeoutMs} (max 600000). Use run_in_background=true for servers/REPLs or multi-minute runs (background_job). Long output is saved to a file.`,
        parameters: obj(
          {
            command: { type: 'string' },
            description: DESCRIBE,
            workdir: { type: 'string', description: 'Directory to run in (default: working directory).' },
            timeout_ms: { type: 'integer' },
            run_in_background: { type: 'boolean' },
            persist: { type: 'boolean', description: 'Keep this background daemon running across reloads.' },
          },
          ['command'],
        ),
      },
      normalize: (a) => {
        const c = a.command;
        const command = Array.isArray(c) ? (c.length >= 3 && /^(bash|sh|zsh)$/.test(String(c[0])) && c[1] === '-lc' ? String(c[2]) : c.map(String).join(' ')) : str(a, 'command');
        return { command, description: str(a, 'description', false), workdir: str(a, 'workdir', false), timeoutMs: num(a, 'timeout_ms'), background: bool(a, 'run_in_background'), persist: bool(a, 'persist'), format: 'codex' };
      },
    },
    {
      def: patchTool,
      spec: {
        name: 'apply_patch',
        description: `Edits files. FREEFORM: send patch text, not JSON.
*** Begin Patch
*** Update File: path/to/file.py
@@ def example():
-    pass
+    return 123
*** End Patch
Sections: "*** Add File: <path>" (+ lines), "*** Delete File: <path>", "*** Update File: <path>" (optional "*** Move to: <new>"). Prefix lines " "/"-"/"+"; keep 3 context lines; "@@ <header>" when not unique; relative paths.`,
        parameters: obj({ input: { type: 'string', description: 'The full patch text.' } }, ['input']),
        freeform: { syntax: 'lark', definition: APPLY_PATCH_GRAMMAR },
      },
      normalize: (a) => ({ patch: typeof a.input === 'string' ? a.input : (str(a, 'patch', false) ?? str(a, 'input')) }),
    },
    ...(pc.notebooks ? [notebookBinding('plain')] : []),
    {
      def: readTool,
      spec: {
        name: 'read_file',
        description: `Reads a file with line numbers (max 2000 lines; use offset and limit for more).${pc.vision ? ' Images are attached.' : ''} Handles PDFs (page offset/limit), .docx/.xlsx/.pptx, notebooks, and audio/MIDI (.wav/.mp3/.ogg/.flac/.m4a/.mid).`,
        parameters: obj({ path: { type: 'string' }, offset: { type: 'integer', description: '1-based start line.' }, limit: { type: 'integer' }, full: { type: 'boolean' }, tail: { type: 'integer', minimum: 1 } }, ['path']),
      },
      normalize: (a) => ({ path: str(a, 'path', false) ?? str(a, 'file_path'), offset: num(a, 'offset'), limit: num(a, 'limit'), full: bool(a, 'full'), tail: num(a, 'tail') }),
    },
    {
      def: jobTool,
      spec: {
        name: 'background_job',
        description: `Manages a run_in_background command: output (optional regex filter), input (send text ending with \\n), wait (with until regex for a server readiness line; do not wait/poll for exit when completion wakes you), kill.`,
        parameters: JOB_PARAMS,
      },
      normalize: jobArgs,
    },
    webFetchBinding('web_fetch'),
  ];
  if (pc.vision) {
    tools.push({
      def: readTool,
      spec: {
        name: 'view_image',
        description: `Attaches a local image file by path with dimensions; region [x,y,w,h] enlarges a pixel crop.`,
        parameters: obj({ path: { type: 'string' }, region: { type: 'array', items: { type: 'number' }, description: 'For one image: [x, y, width, height] in its pixels; that part comes back enlarged.' } }, ['path']),
      },
      normalize: (a) => ({ path: str(a, 'path', false) ?? str(a, 'file_path'), region: regionBox(a.region) }),
    });
  }
  if (pc.code !== false) tools.push(checkBinding());
  if (pc.search === 'client') {
    tools.push(webSearchBinding('web_search', 'web_fetch'));
  }
  addProjectTools(tools, pc);
  if (pc.role === 'explore') return tools.filter((t) => ['shell_command', 'read_file', 'background_job', 'web_fetch', 'view_image', 'web_search', 'browser', 'symbols', 'watch'].includes(t.spec.name));
  if (pc.role === 'general') return tools;
  tools.push(
    {
      def: todoTool,
      spec: {
        name: 'update_plan',
        description: `Updates task plan (optional explanation + full step list; <=1 in_progress) for >=3-step work.`,
        parameters: obj(
          {
            explanation: { type: 'string' },
            plan: { type: 'array', items: obj({ step: { type: 'string' }, status: { type: 'string', enum: ['pending', 'in_progress', 'completed'] } }, ['step', 'status']) },
          },
          ['plan'],
        ),
      },
      normalize: (a) => ({ todos: todos(a.plan ?? a.todos, 'step'), explanation: str(a, 'explanation', false) }),
    },
    ...(pc.subagents !== false
      ? [
          taskBinding(
            'run_subagent', 'agent_type',
            `Runs an isolated sub-agent with no conversation history and returns its final report (agent_type explore: read-only; general: may edit listed files). Give a complete brief; multiple calls run in parallel.`,
          ),
        ]
      : []),
    ...(!pc.autonomous
      ? [
          askBinding(
            'request_user_input',
            `Asks 1–4 multiple-choice questions when a choice materially changes the work and neither the request nor the code settles it.`,
          ),
        ]
      : []),
    ...(pc.plan !== false
      ? [
          {
            def: planTool,
            spec: { name: 'exit_plan_mode', description: `In plan mode, submits finished markdown plan for user approval.`, parameters: obj({ plan: { type: 'string' }, steps: PLAN_STEPS }, ['plan']) },
            normalize: (a: Record<string, unknown>) => ({ plan: str(a, 'plan'), steps: strs(a.steps) }),
          },
        ]
      : []),
  );
  return tools;
}

/**
 * Favilla's own surface, the same for every model: fewer tools that each do more, described in as few
 * tokens as they need (the schemas are re-read on every step). One read for any number of files and line
 * ranges, one search for contents and names, edit for exact replacements (several per call, all or
 * nothing) next to apply_patch for changes across files, one job tool for background commands.
 */
function favillaProfile(pc: ProfileContext): ToolBinding[] {
  const tools: ToolBinding[] = [
    {
      def: shellTool,
      spec: {
        name: 'shell',
        description: `Runs command in ${pc.shell.label} from cwd/workdir. ${scriptGuidance(pc.shell)} timeout_ms default ${pc.timeoutMs} (max 600000); background=true for servers or multi-minute runs (manage via job); before=true runs current test files against pre-session source (no manual repo copy needed). meets: criteria proved on exit 0.`,
        parameters: obj({ command: { type: 'string' }, description: DESCRIBE, workdir: { type: 'string' }, timeout_ms: { type: 'integer' }, background: { type: 'boolean' }, persist: { type: 'boolean', description: 'Keep this background daemon running across reloads.' }, before: { type: 'boolean' }, meets: MEETS }, ['command']),
      },
      normalize: (a) => ({
        command: str(a, 'command'),
        description: str(a, 'description', false),
        workdir: str(a, 'workdir', false),
        timeoutMs: num(a, 'timeout_ms') ?? num(a, 'timeout'),
        background: bool(a, 'background') ?? bool(a, 'run_in_background'),
        persist: bool(a, 'persist'),
        before: bool(a, 'before'),
        format: 'favilla',
      }),
    },
    {
      def: jobTool,
      spec: {
        name: 'job',
        description: `Manages background=true shell job: output (filter?), input (text+\\n), wait (until readiness regex, default 30s; do not poll for exit when completion wakes you), kill.`,
        parameters: JOB_PARAMS,
      },
      normalize: jobArgs,
    },
    {
      def: readManyTool,
      spec: {
        name: 'read',
        description: `Reads up to 40 files, dirs, ranges ("f:120-200", <=2000 lines), or symbols ("f#name", with 1-hop callers/tests) with line numbers. Unranged >400-line files return lines 1–80 + definitions; outline=true returns definitions only. Supports notebooks, PDFs (ranges=pages), .docx/.xlsx/.pptx, and audio/MIDI ("cue.wav:4-12", .mid).${pc.vision ? ' Attaches images; region [x,y,w,h] crops.' : ''}`,
        parameters: obj({ paths: { type: 'array', items: { type: 'string', examples: ['file:-10', 'file:full'] } }, outline: { type: 'boolean' }, full: { type: 'boolean' }, tail: { type: 'integer', minimum: 1 }, ...(pc.vision ? { region: { type: 'array', items: { type: 'number' }, description: '[x, y, w, h] pixel crop.' } } : {}) }, ['paths']),
      },
      normalize: (a) => {
        const paths = strs(a.paths) ?? strs(a.path) ?? strs(a.file_path);
        if (!paths) throw new ToolInputError('Give paths: the files to read.');
        return { paths, offset: num(a, 'offset'), limit: num(a, 'limit'), full: bool(a, 'full'), tail: num(a, 'tail'), outline: bool(a, 'outline'), region: regionBox(a.region) };
      },
    },
    {
      def: searchTool,
      spec: {
        name: 'search',
        description: `Ripgrep search (.gitignore respected): pattern (regex; mode: content|files|count, type, multiline, context, ignore_case, limit<=300), glob (filename filter/listing), query (plain-language symbol lookup with 1-hop callers).`,
        parameters: obj(
          {
            pattern: { type: 'string' },
            query: { type: 'string' },
            glob: { type: 'string' },
            path: { type: 'string' },
            type: { type: 'string' },
            mode: { type: 'string', enum: ['content', 'files', 'count'] },
            context: { type: 'integer' },
            ignore_case: { type: 'boolean' },
            multiline: { type: 'boolean' },
            limit: { type: 'integer' },
          },
          [],
        ),
      },
      normalize: (a) => {
        const m = str(a, 'mode', false) ?? str(a, 'output_mode', false);
        return {
          pattern: str(a, 'pattern', false),
          query: str(a, 'query', false),
          glob: normalizeGlobArg(a.glob, 'glob', false),
          path: str(a, 'path', false),
          type: str(a, 'type', false),
          mode: m === 'files' || m === 'files_with_matches' ? 'files' : m === 'count' ? 'count' : 'content',
          context: num(a, 'context') ?? num(a, '-C'),
          ignoreCase: bool(a, 'ignore_case') ?? bool(a, '-i'),
          multiline: bool(a, 'multiline'),
          limit: num(a, 'limit') ?? num(a, 'head_limit'),
        };
      },
    },
    {
      def: editTool,
      spec: {
        name: 'edit',
        description: `Replaces exact text in path (no line numbers; unique unless replace_all). Pass edits array for multiple edits in one file.`,
        parameters: obj(
          {
            path: { type: 'string' },
            old_string: { type: 'string' },
            new_string: { type: 'string' },
            replace_all: { type: 'boolean' },
            edits: { type: 'array', items: obj({ old_string: { type: 'string' }, new_string: { type: 'string' }, replace_all: { type: 'boolean' } }, ['old_string', 'new_string']) },
          },
          ['path'],
        ),
      },
      normalize: (a) => normalizeEditArgs(a, false),
    },
    {
      def: writeTool,
      spec: { name: 'write', description: `Creates or replaces a file (batch multiple writes in one response).`, parameters: obj({ path: { type: 'string' }, content: { type: 'string' } }, ['path', 'content']) },
      normalize: (a) => ({ path: targetPath(a), content: typeof a.content === 'string' ? a.content : (str(a, 'content') ?? '') }),
    },
    {
      def: patchTool,
      spec: {
        name: 'apply_patch',
        description: `Multi-file patch (FREEFORM text, not JSON): "*** Begin Patch" .. "*** End Patch" with "*** Update File: <path>" ("*** Move to: <path>"?), "*** Add File: <path>", "*** Delete File: <path>"; prefix lines " "/"-"/"+", 3 context lines, "@@ <header>".`,
        parameters: obj({ input: { type: 'string' } }, ['input']),
        freeform: { syntax: 'lark', definition: APPLY_PATCH_GRAMMAR },
      },
      normalize: (a) => ({ patch: typeof a.input === 'string' ? a.input : (str(a, 'patch', false) ?? str(a, 'input')) }),
    },
    ...(pc.notebooks ? [notebookBinding('plain')] : []),
    webFetchBinding('web_fetch'),
  ];
  if (pc.code !== false) tools.push(checkBinding());
  if (pc.search === 'client') {
    tools.push(webSearchBinding('web_search', 'web_fetch'));
  }
  addProjectTools(tools, pc);
  if (pc.role === 'explore') return tools.filter((t) => ['shell', 'job', 'read', 'search', 'web_fetch', 'web_search', 'browser', 'symbols', 'watch'].includes(t.spec.name));
  if (pc.role === 'general') return tools;
  // No plan tool of its own: the criteria are the checklist, milestones on long work (one list, not two).
  tools.push(
    ...(pc.subagents !== false
      ? [
          taskBinding(
            'agent', 'type',
            `Isolated sub-agent (no history). type: explore (read-only) or general (edits only listed files). Self-contained prompt; parallel calls allowed.`,
          ),
        ]
      : []),
    ...(!pc.autonomous
      ? [
          askBinding(
            'ask',
            `Ask user 1–4 MCQs and wait. Only when neither request nor files settle a material choice.`,
          ),
        ]
      : []),
    ...(pc.plan !== false
      ? [
          {
            def: planTool,
            spec: { name: 'present_plan', description: `Submit finished markdown plan (and ordered steps) for approval in plan mode.`, parameters: obj({ plan: { type: 'string' }, steps: PLAN_STEPS }, ['plan']) },
            normalize: (a: Record<string, unknown>) => ({ plan: str(a, 'plan'), steps: strs(a.steps) }),
          },
        ]
      : []),
  );
  return tools;
}

export function buildTools(profile: ToolProfileName, pc: ProfileContext): ToolBinding[] {
  const built = profile === 'favilla' ? favillaProfile(pc) : profile === 'codex' ? codexProfile(pc) : claudeProfile(pc);
  if (pc.role === 'main') {
    built.push(goalBinding(), reviewBinding(), briefBinding());
    if (!pc.autonomous) built.push(rememberBinding());
    built.push(recallBinding());
    if (!pc.autonomous) built.push(checkpointBinding());
  }
  // The main agent's tools from extensions, each where it asks to be (packages/core/extensions).
  const tools = pc.role === 'main' ? withExtensionTools(built) : built;
  const shelled = pc.noShell ? tools.filter((t) => t.def !== shellTool && t.def !== jobTool) : tools;
  // Benchmarks run offline: a task's fix sits on its project's GitHub page, one fetch away.
  const online = process.env.FAVILLA_WEB_FETCH === 'off' ? shelled.filter((t) => t.def !== webFetchTool) : shelled;
  // FAVILLA_GOAL=off, for benchmarks that measure what the criteria tool is worth: no criteria tool and no meets on runs.
  return process.env.FAVILLA_GOAL === 'off' ? withoutGoal(online) : online;
}

export function useCheckpoint(input: Parameters<ToolContext['checkpoints']['model']['use']>[0], ctx: ToolContext) {
  if (!ctx.checkpoints.canRestore) throw Error('Checkpoints are disabled.');
  ctx.checkpoints.flushMark();
  return ctx.checkpoints.model.use(input, {
    cwd: ctx.cwd, turn: ctx.turn, signal: ctx.signal,
    message: turn => ctx.history?.().find(m => m.turn === turn && m.origin === 'user')?.id ?? null,
    blocked: file => ctx.mayChange?.(file) ?? null, others: since => ctx.checkpoints.otherWrites(since),
    capture: file => ctx.checkpoints.capture(ctx.turn, file), forget: file => ctx.files.afterRestore(file),
  });
}

function checkpointBinding(): ToolBinding {
  return {
    spec: { name: 'checkpoint', description: 'Session file undo: list, create before risky edits, diff, or restore (omit paths for all; pass paths + force: true to overwrite unverified changes). Git remains authoritative.',
      parameters: obj({ action: { type: 'string', enum: ['list', 'create', 'diff', 'restore'] }, point: { type: 'string' }, paths: { type: 'array', items: { type: 'string' } }, force: { type: 'boolean' } }, ['action']) },
    normalize(a) {
      for (const k of Object.keys(a)) if (!['action', 'point', 'paths', 'force'].includes(k)) throw new ToolInputError(`Unknown checkpoint parameter "${k}".`);
      const action = str(a, 'action');
      if (!['create', 'diff', 'list', 'restore'].includes(action!)) return invalid('action', 'list, create, diff or restore', action);
      const targeted = action === 'diff' || action === 'restore';
      const point = str(a, 'point', targeted), paths = arrayOption(a.paths, 'paths');
      if (!targeted && (point || paths) || a.force !== undefined && (action !== 'restore' || typeof a.force !== 'boolean')) throw new ToolInputError('Unexpected checkpoint arguments for this action.');
      if (paths && (!paths.length || !paths.every(p => typeof p === 'string' && p))) return invalid('paths', 'a nonempty list of relative file names', paths);
      if (a.force && !paths) throw new ToolInputError('Name the paths to overwrite.');
      return { action, point, paths, force: a.force };
    },
    def: { kind: 'edit', readOnly: false, title: i => `Checkpoint: ${i.action}`, async execute(input, ctx) {
      if (input.action === 'restore' && ctx.config.guard?.mode !== 'off') {
        if (ctx.config.guard?.mode === 'block' || !ctx.confirm) throw Error('Restore was not approved.');
        const decision = await ctx.confirm({
          title: 'Restore files', detail: `${input.point}: ${input.paths?.join(', ') ?? 'all changed files'}`,
          reason: input.force ? 'Overwrite the selected changes, including other writers.' : 'Restore verified session writes.',
          rule: input.force ? 'checkpoint:force' : 'checkpoint:restore',
        });
        if (decision !== 'allow' && decision !== 'allow_session') throw Error('Restore was not approved.');
      }
      const result = await useCheckpoint(input, ctx);
      return { content: JSON.stringify(result), ...(result.changes && { display: { kind: 'diff' as const, files: result.changes } }),
        ...(result.undoPoint && { restore: { point: result.point, pointAt: result.pointAt, undoPoint: result.undoPoint, restored: result.restored, skipped: result.skipped } }) };
    } },
  };
}

function withoutGoal(tools: ToolBinding[]): ToolBinding[] {
  return tools
    .filter((t) => t.def !== goalTool)
    .map((t) => {
      const props = (t.spec.parameters as { properties?: Record<string, unknown> }).properties;
      if (!props?.meets) return t;
      const { meets: _, ...rest } = props;
      return { ...t, spec: { ...t.spec, description: t.spec.description.replace(/ meets: [^.]*\./, ''), parameters: { ...t.spec.parameters, properties: rest } } };
    });
}
