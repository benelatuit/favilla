/** The store's shapes: the window's state, its UI, the documents in the panel, and what is under way in a session. */

import type { BackgroundRun, ShellJobRun } from '@favilla/core/types';
import type { UpdateView } from '@favilla/core/update/view';
import type { MenuEntry } from '../../components/ui/Menu';
import type { ServerEvent } from '../api';
import type { ChildView, Draft, DraftPart, Effort, Info, Mode, ProviderView, ReturnedImage, RunningTool, SessionFoldGroup, SessionListItem, SessionView } from '../types';

export interface Toast {
  id: number;
  level: 'info' | 'warn' | 'error';
  text: string;
  load?: () => void;
}

export interface DialogState {
  title: string;
  body?: string;
  confirm: string;
  cancel: string;
  danger?: boolean;
  resolve: (ok: boolean) => void;
}

/** A page of the settings. */
export type SettingsPage = 'general' | 'appearance' | 'providers' | 'models' | 'rules' | 'style' | 'personas' | 'presets' | 'tools' | 'mcp' | 'mail' | 'remote' | 'usage' | 'storage';

export interface UiState {
  /** Docked on wide windows; a drawer on narrow ones. */
  sidebar: boolean;
  panel: boolean;
  panelTab: 'preview' | 'changes' | 'context' | 'outline';
  /** The settings: open where they were left (true), or open on a page that a link elsewhere names. */
  settings: boolean | SettingsPage;
  /** The setting on that page the link is about (`provider-<id>`), brought into view and opened. */
  settingsAt: string | null;
  palette: boolean;
  /** The browser's folder browser (the desktop app uses the system dialog). */
  picker: boolean;
  dialog: DialogState | null;
  menu: { x: number; y: number; entries: MenuEntry[] } | null;
  /** The session whose title is being edited in the sidebar. */
  renaming: string | null;
  /** The id of the user message being edited in place, to be sent again in a new branch. */
  editing: string | null;
  /** Pictures open in the full-screen viewer, which one is shown, and which opening this is (each starts afresh). */
  viewer: { images: ViewerImage[]; index: number; opened: number } | null;
  /** A sub-agent's whole conversation, open in a sheet over the timeline. */
  sheet: { sessionId: string; title: string } | null;
  /** Files and turns' changes open in the side panel, a tab each, with the session each was opened in (lib/docs.ts). */
  docs: PanelDoc[];
  /** The one of them the panel shows; null shows the panel's own tab. */
  doc: string | null;
  /** The panel takes all the width the conversation can give. */
  panelMax: boolean;
  /** The panel was opened to show a document, and shuts again when the last one closes. */
  panelForDocs: boolean;
}

/** A file an answer named, at its lines; a relative path is the session's project's. */
export interface FileDoc extends DocBase {
  kind: 'file';
  path: string;
  line?: number;
  end?: number;
  session?: string;
}

/**
 * A file an answer named that is no text: a picture, a video, a sound or a PDF shown or played, any other file
 * described. A relative path is the session's project's.
 */
export interface MediaDoc extends DocBase {
  kind: 'media';
  path: string;
  session?: string;
}

/** Every file one turn changed, at one of them; the title is the turn's first words ('' for a turn without them). */
export interface ChangesDoc extends DocBase {
  kind: 'changes';
  session: string;
  turn: string;
  file?: string;
  title: string;
}

interface DocBase {
  id: string;
  /** The session open when it was opened: each session has its own tabs. */
  owner: string | null;
  /** How many times it has been opened: each opening goes to its lines again. */
  at: number;
  /** What the panel showed before it: a document's id, '' for the panel's own tab, 'closed' for a shut panel. */
  back: string;
}

export type PanelDoc = FileDoc | MediaDoc | ChangesDoc;

/** Choices made before a session exists; they apply to the session the first message creates. */
export interface DraftOptions {
  model?: string;
  effort?: Effort;
  mode?: Mode;
}

export interface State {
  info: Info | null;
  providers: ProviderView[];
  sessions: SessionListItem[];
  folder: string;
  recent: string[];
  /** Sessions kept at the top of the sidebar, newest pin first. */
  pinned: string[];
  /** Folders folded in the sidebar, by folderKey. */
  collapsed: string[];
  /** Sessions the user gathered into a fold-group inside their folder in the sidebar, each group's folder by folderKey. */
  sessionGroups: SessionFoldGroup[];
  /** Models the user starred, first in the model picker, in the order they were starred. */
  favoriteModels: string[];
  activeId: string | null;
  session: SessionView | null;
  drafts: Map<string, Draft>;
  draftTails: DraftTails;
  running: Map<string, RunningTool>;
  /** The sub-agents of the open session's calls, by call id, followed while they work and kept after. */
  children: Map<string, ChildView[]>;
  /** The open session's sub-agents at work in the background; they can outlast its turn. */
  background: BackgroundRun[];
  /**
   * The open session's shell jobs in the background, its sub-agents' with them: running, lately ended, left by an
   * earlier run. A list that moves only running jobs' latest lines comes in without telling subscribers (jobsShape).
   */
  shellJobs: ShellJobRun[];
  connection: import('../api').ConnectionState;
  toasts: Toast[];
  loading: boolean;
  /**
   * At start, from the first frame until the session the window had open is back or found gone: the welcome page
   * stands in for it meanwhile and leaves out what it would add (the folder's sessions and branch).
   */
  reopening: boolean;
  /** What the update feed says and how far a download has come (core/src/update/updater.ts); null until the server says. */
  update: UpdateView | null;
  /** Tool results of the open session by call id (for pairing calls with results). */
  results: Map<string, import('../types').ToolResultPart>;
  ui: UiState;
  draft: DraftOptions;
  /** When the current turn started, for the elapsed time shown while the agent works. */
  turnStarted: number | null;
  /** Why the open session's last turn ended on an error, and what kind of failure it was, until the next one starts. */
  failed: Failure | null;
  /** What is under way in the sessions that are not open, so going back to one loses nothing. */
  lives: Map<string, Live>;
  /** Messages the agent never read (the turn was interrupted or failed), for the composer to take back in. */
  returned: { items: { text: string; images: ReturnedImage[] }[]; at: number } | null;
}

/** A picture for the viewer: where it loads from, its name, and where it came from. */
export interface ViewerImage {
  src: string;
  name: string;
  caption?: string;
}

export type HeldPart = DraftPart & { at: number };
export type DraftTails = Map<string, Map<number, HeldPart>>;

/** What is under way in one session: messages being written, tools running, its sub-agents, the turn's start. */
export interface Live {
  drafts: Map<string, Draft>;
  draftTails: DraftTails;
  running: Map<string, RunningTool>;
  children: Map<string, ChildView[]>;
  background: BackgroundRun[];
  shellJobs: ShellJobRun[];
  turnStarted: number | null;
  /**
   * Why the last turn ended on an error, or that it was stopped, until the next one starts. The toast that says it
   * goes after a few seconds; this keeps a line at the end of the conversation, where a message with no reply and no
   * reason had stood.
   */
  failed: Failure | null;
}

/**
 * A turn's failure: the provider's own words, and its kind (auth, network, model_not_found…) when a provider failed.
 * A turn the user stopped is kind 'aborted' with no words.
 */
export type Failure = { text: string; kind?: string };

export type SessionEvent = Extract<ServerEvent, { sessionId: string }>;

export interface SessionObserver {
  id: string;
  event: (event: SessionEvent) => void;
  reconnect: () => void;
}

export type StreamPiece = Extract<ServerEvent, { type: 'stream.text' | 'stream.reasoning' | 'stream.tool' }>;

export interface ViewRequest {
  promise: Promise<void>;
  opening: boolean;
  again: boolean;
  latestDraft?: string;
  retired: Set<string>;
  committed: Set<string>;
  turnEnded: boolean;
  turnChanged: boolean;
  backgroundChanged: boolean;
  shellJobsChanged: boolean;
  tools: Map<string, import('../types').ToolResultPart | undefined>;
  status?: Pick<SessionView, 'status' | 'statusDetail'>;
}
