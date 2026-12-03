import type { SettingsNotice } from '@favilla/core/i18n';
import type {
  BackgroundRun,
  DiffFile,
  Effort,
  Message,
  PermissionRequest,
  PreparingInput,
  QuestionRequest,
  QueuedInput,
  SettingBasis,
  SessionMeta,
  ShellJobRun,
  SessionUsage,
  StreamDraft,
  Todo,
  ToolDisplay,
} from '@favilla/core/types';

export type { CheckResult, ContextReport, PlanMeter, DiffFile, Effort, Goal, Message, Mode, PermissionRequest, PreparingInput, QuestionRequest, QueuedImage, QueuedInput, SessionFoldGroup, SessionUsage, ShellJobRun, StreamDraft, Todo, ToolDisplay, ToolResultPart } from '@favilla/core/types';

/**
 * The user's message while the turn gets it ready. One the window drew itself the moment it was sent, before the
 * server said anything, is `local`, and its pictures carry their own bytes (`preview`, a data URL) as the server has
 * kept none of them yet.
 */
export type PreparingView = Omit<PreparingInput, 'attachments'> & {
  attachments?: (import('@favilla/core/types').QueuedImage & { preview?: string })[];
  local?: boolean;
};

/** A picture of a message the agent did not read: since the server keeps the bytes, it comes by its address (`url`). */
export interface ReturnedImage {
  mediaType: string;
  data: string;
  name?: string;
  url?: string;
}

export interface ModelView {
  ref: string;
  provider: string;
  id: string;
  name: string;
  family: string;
  contextWindow: number;
  /** The window the provider reports, before an override in the settings. */
  nativeWindow?: number;
  /** Nothing states the window: `nativeWindow` is what Favilla assumes. */
  windowAssumed?: boolean;
  maxOutput: number;
  efforts: Effort[];
  defaultEffort: Effort;
  vision: boolean;
  description?: string;
}

export interface ProviderView {
  basis?: SettingBasis;
  id: string;
  name: string;
  description?: string;
  api: string;
  auth: 'key' | 'none';
  local: boolean;
  /** Answers one request at a time: no summary is written in the background beside the agent's work. */
  serial: boolean;
  baseUrl: string;
  configured: boolean;
  /** Added by the user in the settings, so it can be removed there. */
  custom?: boolean;
  keys: number;
  /** The key in use: its last characters and where it is kept (never the key itself). */
  key?: { tail: string; from: 'config' | 'env' | 'file' | 'saved'; name?: string };
  /** The key saved in Favilla, when there is one, and whether it is the one in use. */
  saved?: { tail: string; used: boolean };
  error?: string;
  enabled: boolean;
  /** The server is asked for its models, so its list can be fetched again. */
  lists: boolean;
  /** When the model list in hand was fetched (ms). */
  fetched?: number;
  fetching: boolean;
  /** How its last model request failed, while no request has gone through since. */
  trouble?: { kind: 'quota' | 'auth' | 'network'; at: number };
  state: ProviderState;
  models: ModelView[];
  /** Models added by hand because the server does not list them, with the window Favilla takes for each. */
  added?: { id: string; contextWindow: number }[];
}

export type ProviderState = 'ready' | 'off' | 'no-key' | 'fetching' | 'key-refused' | 'quota' | 'unreachable' | 'absent' | 'no-models' | 'error';

export interface Info {
  basis?: SettingBasis;
  version: string;
  cwd: string;
  home: string;
  platform: string;
  desktop: boolean;
  deltaViews?: boolean;
  config: { model?: string; effort?: Effort; language: string; theme: string; proxy: string; proxyPasswordSaved?: boolean; subagents?: 'explicit' | 'auto' | 'off'; subagentModel: string; shadowModel?: string; guard: string; webSearch: boolean | 'builtin' | 'provider'; skills: boolean; shell: string; voice: string; answerFormat: 'natural' | 'structured' | 'plain'; voiceWithPersona: 'yield' | 'blend' | 'off'; tools: 'auto' | 'favilla' | 'claude' | 'codex'; globalConfig: string; compactAt: number; windows: { ref: string; contextWindow: number }[]; visions: { ref: string; vision: boolean }[]; computer: boolean; lowMemory: boolean; browser: 'fresh' | 'keep' | 'visible' | 'edge' | 'chrome'; browserPath: string; browserFound: boolean };
  settingsNotices?: SettingsNotice[];
  /** The shell agent commands run in, and why when it is not the one asked for. */
  shell?: { name: string; path: string; fallback?: string };
  /** What the window had open last time, kept by the server (ui-state.json). */
  ui?: { folder?: string; recent?: string[]; session?: string; layout?: { sidebar: boolean; panel: boolean }; last?: { model?: string; effort?: Effort }; pinned?: string[]; collapsed?: string[]; sessionGroups?: import('@favilla/core/types').SessionFoldGroup[]; favoriteModels?: string[] };
  /** What the installed extensions bring: their settings with the values set, and their words for the cards. */
  extensions?: {
    name: string;
    title?: string;
    note?: string;
    settings: {
      key: string;
      label: string;
      note?: string;
      options: { value: string; label: string }[];
      current: string;
      showWhen?: { key: string; not?: string; in?: string[] };
      confirm?: { values: string[]; title: string; body: string; confirmLabel?: string; cancelLabel?: string; confirmKey?: string };
      hidden?: boolean;
    }[];
    strings: Record<string, Record<string, string>>;
  }[];
}

export interface SessionListItem extends SessionMeta {
  /** Another Favilla folder it is in: listed from there and only read here. */
  home?: string;
  live: string | null;
}

/** Who writes a session this window only reads, and the other Favilla folder it is in, if it is. */
export interface Following {
  holder: number | null;
  home?: string;
}

/** What changed in a followed session, from its event stream. */
export interface FollowChange {
  meta: SessionMeta;
  added: Message[];
  reset: boolean;
  activeStart: number;
  todos: Todo[];
  usage: SessionUsage;
  following: Following;
}

export interface SessionView {
  meta: SessionMeta;
  messages: Message[];
  /**
   * Asked with `?after=<id>&count=<n>`, a server that can answers with the messages from this index on only; the
   * window joins them to the ones it holds. Absent, `messages` is the whole conversation.
   */
  deltaFrom?: number;
  /** Drawn by the window from the session's row while its view is on the way: nothing in it is the server's yet. */
  sessionLoading?: boolean;
  /**
   * The window's own mark: a branch just made from this session, drawn on in place from the history it shares with it,
   * so the conversation goes on where it stands instead of opening as another one.
   */
  carried?: string;
  activeStart: number;
  todos: Todo[];
  usage: SessionUsage;
  status: 'idle' | 'running' | 'compacting' | 'waiting';
  /** What a running session is doing besides its own steps: retrying a request, checking its answer. */
  statusDetail?: string;
  /** The user's message while the turn gets it ready, with the brief agent's latest step; null once it is in the conversation. */
  preparing?: PreparingView | null;
  pending: { permissions: PermissionRequest[]; questions: QuestionRequest[]; plans: { id: string; plan: string }[] };
  /** Messages sent while the agent works, until it reads them. */
  queued?: QueuedInput[];
  /** A model picked while the session works, taking over once it stops. */
  held?: string | null;
  model: ModelView;
  turns: string[];
  /** What is under way, from the server: for a session opened mid-turn (after a reload, or coming back to it). */
  /** Messages Favilla stopped before reading, kept until a window acknowledges receipt. */
  returned?: { id?: string; text: string; images: ReturnedImage[] }[];
  /** A session this window only reads: another process writes it (`holder`), or it is in another Favilla folder. */
  following?: Following;
  live?: { draft?: StreamDraft | null; turnStarted: number | null; preparing?: PreparingInput | null; running: { callId: string; name: string; title: string; input: Record<string, unknown>; started: number }[]; children: { callId: string; sessionId: string; model?: string; effort?: string; steps?: { id: string; name: string; input: Record<string, unknown>; started: number; ended?: number; failed?: boolean }[] }[]; background?: BackgroundRun[]; shellJobs?: ShellJobRun[] };
}

export interface DraftPart {
  kind: 'text' | 'reasoning' | 'tool';
  text: string;
  name?: string;
}

export interface Draft {
  id: string;
  parts: Map<number, DraftPart>;
}

export interface RunningTool {
  callId: string;
  name: string;
  title: string;
  input: Record<string, unknown>;
  started: number;
  output: string;
  sub: string[];
  /** The call's card as it stands, from a tool that shows its work while it runs. */
  display?: ToolDisplay;
}

/** One step of a sub-agent, as its events report it. */
export interface ChildStep {
  id: string;
  name: string;
  title: string;
  input: Record<string, unknown>;
  started: number;
  ended?: number;
  failed?: boolean;
}

/** A sub-agent at work (or done), followed from its events: its steps, what it is doing now, what it used. */
export interface ChildView {
  sessionId: string;
  steps: ChildStep[];
  activity: 'starting' | 'thinking' | 'writing' | 'tool' | 'waiting' | 'done';
  /** When the current activity began. */
  since: number;
  /** The end of what it is thinking, for the line that says so. */
  thought: string;
  tokens: number;
  model?: string;
  effort?: string;
  /** The user stopped it before it finished. */
  stopped?: boolean;
}

export interface McpServerView {
  basis?: SettingBasis;
  name: string;
  state: 'connecting' | 'ready' | 'failed' | 'off';
  tools: string[];
  error?: string;
  /** Its settings; env vars and headers by name only, their values never leave the config file. */
  config: { command: string; args: string[]; env: string[]; cwd: string; enabled: boolean } | { url: string; headers: string[]; enabled: boolean } | null;
}

export interface TurnChanges {
  turn: string;
  /** via: a file tool changed it, or a command did (seen by the folder's snapshots). */
  files: (DiffFile & { via?: 'tool' | 'command' })[];
}

/** GET /api/sessions/search: the sessions whose messages hold the words, and the line each was found in. */
export interface SessionSearch {
  ids: string[];
  snippets: Record<string, string>;
}

/** POST /api/folders/check: which of the folders asked about are still there. */
export interface FolderCheck {
  existing: string[];
  missing: string[];
}
