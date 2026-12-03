import type { ReactNode } from 'react';
import type { BackgroundRun, BackgroundTask } from '@favilla/core/types';
import type { JobStatus } from '../../../lib/jobs';
import type { StepOutcome } from '../../../lib/steps';
import type { ChildView, ToolDisplay, ToolResultPart } from '../../../lib/types';
import type { Kind } from '../icons';

/** A step at work: when it started, what it has written so far, its sub-steps, its card as it stands. */
export interface RunningState {
  started: number;
  output: string;
  sub: string[];
  display?: ToolDisplay;
}

export type DisplayKind = ToolDisplay['kind'];
export type DisplayOf<K extends DisplayKind> = Extract<ToolDisplay, { kind: K }>;

/** Everything a step's view is worked out from: the call, how it stands, and what the session knows about it. */
export interface StepContext {
  t: (key: string) => string;
  cwd: string;
  home?: string;
  sessionId?: string;
  /** Every result of the session, for the viewer to walk the pictures of. */
  getResults: () => ReadonlyMap<string, ToolResultPart>;
  name: string;
  kind: Kind;
  title: string;
  input?: Record<string, unknown>;
  result?: ToolResultPart;
  running?: RunningState;
  forming?: string;
  outcome: StepOutcome;
  /** An approval card holds the step: it has not started. */
  waiting: boolean;
  /** A sub-agent's own sessions, as the store follows them. */
  kids?: ChildView[];
  /** The user stopped this sub-agent earlier. */
  stoppedBefore: boolean;
  /** The background job a command left, as the server lists it now. */
  job: JobStatus | null;
  /** The background work this call started, as the session records it. */
  task?: BackgroundTask;
  /** That work, still running in this process. */
  live?: BackgroundRun;
  /** What the step's line names, in words: a sub-agent's report and its links are titled by it. */
  what: string;
}

/** What a step opens into is drawn with the whole output, once it is asked for (useFull). */
export interface BodyContext extends StepContext {
  result: ToolResultPart;
  content: string;
  /** The button that loads the rest of a clipped output, or nothing. */
  more: ReactNode;
  /** Find asked for the whole output. */
  whole: boolean;
  /** A read of several files: its list names files, each shown whole, not the entries of a folder. */
  batch: boolean;
}

/**
 * How one sort of result reads (a terminal, a diff, a page): the figures on the right of its line, what it opens
 * into, and what stays under its line folded. A presenter says only what is its own; how a step stands (waiting,
 * running, refused) is said once for every sort, in resolveToolView.
 */
export interface Presenter<D> {
  /** The figures on the line. `undefined` leaves the line to how the step ended; `null` keeps it empty. */
  meta?(d: D, ctx: StepContext): ReactNode | undefined;
  /** What the step opens into. Without one, the result's text in the mono face. */
  body?(d: D, ctx: BodyContext): ReactNode;
  /** Under the folded line of a step that has ended. */
  trailer?(d: D, ctx: StepContext): ReactNode;
  /** Views that show their own failure keep their shape when the step fails, is cancelled or is denied. */
  ownsFailure?: boolean;
  /** False where the folded line says a failure in its own words (a command's last lines, the checks' count). */
  failureLine?: false;
}

export type Presenters = { [K in DisplayKind]?: Presenter<DisplayOf<K>> };

/** A step worked out for drawing: its line, what it opens into, and what shows under the line while it is folded. */
export interface ToolView {
  verb: string;
  target: ReactNode;
  /** The figures on the right of the line. */
  meta: ReactNode;
  /** Whether the line opens at all; a step that has nothing to show is a still line. */
  expandable: boolean;
  /** Whole paths at the top of what the step opens into, when the line has not said them in full. */
  paths: string[];
  /** Under the folded line. */
  trailer: ReactNode;
  /** A read of several files: its list names files, each shown whole, not the entries of a folder. */
  batch: boolean;
  copy: string;
}
