import { deferred, ASKS_TO_GO_ON, SAYS_NEXT, shouldNudgeToContinue, briefOf, triesFor, PRESENT_RETRIES, RETRY_NOTICES, keptLines, PRUNE_AT, BROWSER_IDLE_MS } from './turn-policy';
import { isSummary } from './session-compaction';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AgentEvent, AgentEventBody, BackgroundRun, BackgroundTask, ShellJobRun, ContextReport, DiffFile, Effort, ImagePart, Goal, Message, Mode, Part, PermissionDecision, PermissionRequest, Question, QuestionRequest, RequestWait, SessionMeta, SessionUsage, StreamDraft, TextPart, ToolCallPart, ToolDisplay, ToolResultPart, FileVersion, TurnEndReason, QueuedInput, QueuedImage, PreparingInput, ReturnedInput, Usage, ToolEvidence } from '../types';
import { EFFORT_ORDER } from '../types';
import { fitEffort, type Catalog, type ModelInfo } from '../catalog/catalog';
import type { FavillaConfig } from '../config/config';
import { isObject } from '../config/schema';
import { DEFAULTS, ignoredProjectKeys } from '../config/config';
import { buildIncrementalSystemDelta } from '../prompt/system';
import { adapterFor } from '../providers';
import { ProviderError, effortRefusal, type EffortRefusal } from '../providers/errors';
import type { ProviderCall, ProviderResult, ToolSpec } from '../providers/types';
import { useCheckpoint } from '../tools/profiles';
import { extensionMessage, extensionPrepareCall, loadExtensions } from '../extensions/registry';
import type { BackgroundWork, ToolAgents, ToolBinding, ToolContext, ToolOutput, SubagentResult } from '../tools/types';
import { maxWallOutageGraceMs, totalRateLimitSleepMs } from '../net/http';
import { ToolInputError } from '../tools/types';
import { extractSidecarTurnFacts, extractTurnHardAnchors, mergeFactAnchors } from './sidecar-facts';
import { CodeStateCycleDetector } from './code-cycle';
import { findBrokenHtmlAssets } from '../tools/diagnostics';
import { findUntestedTurnModules } from './untested-diff';
import { recordProviderStreamCut, relayPacingNote } from './relay-pacing';
import { abortSpeculativeCheck, warmSpeculativeCheck } from '../tools/speculative-check';
import { runAdversarialExportProbe } from '../tools/export-probe';
import { Claims } from './claims';
import { finalWebNote, unverifiedCitedUrls, WebBudget } from './web-budget';
import { warmDraft, warmLookAhead, prefetchedHasUiLead } from './draft-warmup';
import { streamModelCall, type SessionStreamHost, type StreamCallResult } from './session-stream';
import { SpeculativeBatch, isCompleteJsonObject, speculativeBinding } from './speculative-tools';
import { removeShadow } from './shadow-tests';
import { observeOutcome, snapshotVersions } from './evidence';
import { asksForInterface, asksForPage, asksForRedesign, asksForWorkScreen, asksToFix, asksToMake, namesInterface, withoutProhibitions, runsSomething, changesProject, looksLikePlan, namesCode, wantsCodeLocate, languageOf, asksAboutMail, asksForDocuments, asksForWrittenDoc, DOCUMENT_FILE, CODE_FILE } from './turn-checks';
import { sameContent } from '../util/file-content';
import { JobManager, isLongLivedCommand, type Job as BackgroundJob } from '../tools/jobs';
import { ripgrepPath } from '../tools/ripgrep';
import { commandEffects, guardShell, localPathVerdicts, outsideArgs, sensitivePathReason } from '../guard/guard';
import { checkCatastrophe, checkFileCatastrophe, type Catastrophe } from '../guard/catastrophe';
import { activePersona, activeUserPersona, personaText, userPersonaText } from '../prompt/persona';
import { activePreset, type ActivePreset } from '../prompt/preset';
import { dealAppStyles, dealDirections, fill, hasInterface, mentionsInterface, promptAsset, scratchDir } from '../prompt/system';
import { isCodeProject } from '../prompt/env';
import { fullText, release } from '../store/pack';
import type { McpHub } from '../mcp/hub';
import { computeBudget } from '../context/budget';
import { SessionStore } from '../store/sessions';
import { tokens, type TokenEntry } from '../store/token-log';
import { Checkpoints } from './checkpoints';
import { Shadow } from './shadow';
import { newId } from '../util/id';
import { Deferred, isAbortError, sleep } from '../util/async';
import { estimateInboundTokens, estimateMessageTokens, estimatePartTokens, estimateTokens } from '../util/tokens';
import { parseToolArgs } from '../util/json';
import { displayPath, appPath, ensureDir, normalizeForCompare, projectSlug, resolvePath, toForward } from '../util/paths';
import { oneLine } from '../util/text';
import { refineTurnTitle, sessionTitle } from './title';
import { openCriteria } from '../tools/goal';
import { pairToolCalls, sendable, UNANSWERED, UNSTORED_TOOL_OUTPUT } from '../context/prune';
import { findVirtualImageRefs, learnPictureBudget, PICTURE_FLOOR, pictureBytes } from '../context/images';
import { imageSize, sniffImageMediaType } from '../tools/image';
import { BrowserSession, findBrowser, userBrowserDir } from '../tools/browser';
import { keepPrivate } from '../tools/outbound';
import { aboutVideoText, asksForArt, asksForFilm, asksForMusic, BRIEF_REVIEWS, parseReview, reviewPrompt } from './brief';
import { taskTool } from '../tools/agent-tools';
import { reviewTool } from '../tools/review';
import { COPY_SITES } from '../tools/web-tools';
import { DesktopSession } from '../tools/desktop';
import { LanguageServers } from '../tools/lsp';
import { envProxy } from '../net/http';
import { debug } from '../util/log';
import { timedSync } from '../util/slow';
import { shapeIncomingResult } from './session-prune';
export { inferCachedShare } from './session-prune';
import { SessionSummary } from './session-summary';
import { askSessionUser, checkSessionLocalPaths, decideSessionCatastrophe, requestSessionPlanApproval, showSessionPermission, type SessionGuardHost } from './session-guard';
import { buildSessionExtractor, callToolSpecsForSession, checkSessionShadowTests, delegateSubagent, makeSessionBrief, runSessionAttempts, runSessionInCopy, runSessionSubagent, startSessionShadowTests, subagentPolicyOf, type SessionSubagentHost, type ShadowRun, type SubagentInput } from './session-subagents';
import { awaitSessionSettled, collectSessionStepsSoFar, formatJobEndWakeReport, formatSubagentReportText, readSessionShellJobOutput, relaySubagentEvent, restoreSessionShellJobs, startSessionBackgroundTask, stopSessionShellJob, takeSessionBackgroundReports, updateSessionShellJob, type SessionJobChainNode, type SessionTaskHost } from './session-jobs';
import { buildDocSourceCorpus, buildStepReminders, collectPostEditTypeDiagnostics, countRepeatedToolCalls, extractToolFiles, markSessionCriteriaMet, trackSessionToolOutcome, validateSessionWrittenDocument, type SessionPostcheckHost } from './session-postcheck';
import { editQueuedText, listQueuedInputs, listUnreadInputs, packQueuedImage, promoteSteerQueued, restoreUnreadQueue, saveSessionQueue, takeSessionUnreadInputs, withdrawQueuedInput, type PendingInputItem } from './session-queue';
import { PointUndoError, runUndoModelRestore, runUndoSessionFiles, shownTurnChanges, type SessionUndoHost } from './session-undo';
export { PointUndoError };
export { briefOf, triesFor } from './turn-policy';
export { isSummary } from './session-compaction';
export { fitEffort } from '../catalog/catalog';

function isBackgroundWake(m: Message): boolean {
  return m.origin === 'harness' && m.parts.some(p => {
    if (p.type !== 'text') return false;
    const text = p.text.trim().replace(/^<harness-note>\s*|\s*<\/harness-note>$/g, '');
    return /^(?:The background command .+? ended\b|The background sub-agent "|The .+? call ".*" in the background\b|Pre-turn request-only shadow tests\b|Done in the background:)/.test(text)
      || /(?:Carry on with the work this was part of(?:\. If nothing is left to do, tell the user in a few lines what came of it)?|Take it into account before you finish)\.?$/.test(text);
  });
}

/** Exclusive end of the selected stretch, including its ordinary tool results and harness notes. */
export function forkSliceEnd(messages: readonly Message[], at: number, where: 'before' | 'after'): number {
  if (where === 'before') return at;
  const ownTurn = messages[at]?.turn;
  let end = at + 1;
  while (end < messages.length) {
    const m = messages[end];
    if ((m.role === 'user' && m.origin === 'user') || (ownTurn && m.turn && m.turn !== ownTurn && m.origin !== 'compaction') || isBackgroundWake(m)) break;
    end++;
  }
  return end;
}

/** One call a session made, as its progress shows it. */
export interface SessionStep {
  id: string;
  name: string;
  input: Record<string, unknown>;
  started: number;
  ended?: number;
  failed?: boolean;
}

export interface SessionDeps {
  catalog: Catalog;
  config: FavillaConfig;
  store: SessionStore;
  /** MCP servers shared by the runtime's sessions. */
  mcp?: McpHub;
}

export interface StartOptions {
  cwd: string;
  model?: string;
  effort?: Effort;
  mode?: Mode;
  /** A window can open before the project facts needed by the first request are ready. */
  deferProjectFacts?: boolean;
  /** A person can answer permission prompts and questions. */
  interactive?: boolean;
  /** Unattended run: adds the autonomy instructions to the system prompt. */
  autonomous?: boolean;
  /** A headless caller supplied its own MCP server for this run. No built-in tools or hosted search. */
  exclusiveMcp?: string;
  role?: 'main' | 'explore' | 'general';
  purpose?: TokenEntry['role'];
  parent?: Session;
  /** A general sub-agent's files (paths, folders, globs); null: it may change any. */
  claim?: string[] | null;
  /** A sub-agent working in a copy of the repository: its own undo history, not its parent's. */
  isolated?: boolean;
  title?: string;
  /** A branch keeps the preset of the session it came from; otherwise the folder's choice holds. */
  preset?: ActivePreset | null;
  persona?: SessionMeta['persona'] | null;
  userPersona?: SessionMeta['userPersona'] | null;
  /** Sessions that send the same long prefix (the sub-agents of one tool call) share this as the prompt cache key. */
  cacheGroup?: string;
  /** Pre-gathered folder facts and project flags inherited from a source session on fork, avoiding duplicate git/disk scans. */
  initialFacts?: string | Promise<string>;
  noShell?: boolean;
  maxSteps?: number;
  initialFolderFlags?: { code: boolean; git: boolean; notebooks: boolean };
  /** Defer disk file-digest & blob image hydration to an idle tick after returning a session view. */
  deferHydration?: boolean;
}

type PendingInput = PendingInputItem;

/** Release and pruning edit part fields and tool-result images in place. Payload strings and finalized inputs are immutable. */
function cloneMessageForFork(m: Message): Message {
  return { ...m, parts: m.parts.map(p => p.type === 'tool_result' && p.images
    ? { ...p, images: p.images.map(img => ({ ...img })) }
    : { ...p }) };
}

export class Session extends SessionSummary {
  steps = 0;

  /** Keep the report and any later qualification about notes; both messages stay in the append-only history. */
  get answer(): string {
    const last = this.messages.findLast((m) => m.role === 'assistant' && !m.replay && m.parts.some((p) => p.type === 'text'));
    const report = last?.supplementTo ? this.messages.find((m) => m.id === last.supplementTo) ?? last : last;
    const text = (m: Message | undefined) => m?.parts.flatMap((p) => p.type === 'text' ? [p.text] : []).join('') ?? '';
    return report === last ? text(report) : [text(report), text(last)].filter(Boolean).join('\n\n');
  }

  readonly checkpoints: Checkpoints;
  readonly jobs: JobManager;
  private shellRows = new Map<string, { row: ShellJobRun; manager: WeakRef<JobManager>; log: string }>();

  private listeners = new Set<(e: AgentEvent) => void>();
  private awaitingModel = false;
  private pointUndo?: Promise<void>;
  private pending: PendingInput[] = [];
  /** Messages left unread when Favilla last stopped, for the front end to give back. */
  private unread: PendingInput[] = [];
  private callIds?: Set<string>;
  private ranTools = new WeakSet<ToolResultPart>();
  /** The provider's hosted search refused the blocked-domains filter once: it is sent without it. */
  private searchFilterRefused = false;
  private permissionWaits = new Map<string, Deferred<PermissionDecision>>();
  private questionWaits = new Map<string, Deferred<Record<string, string> | null>>();
  private planWaits = new Map<string, Deferred<{ approved: boolean; feedback?: string }>>();
  private open = { permissions: new Map<string, PermissionRequest>(), questions: new Map<string, QuestionRequest>(), plans: new Map<string, { id: string; plan: string }>() };
  private sessionAllows = new Set<string>();
  private approvedOutsideRoots = new Set<string>();
  private scratchDatabases = new Set<string>();
  /** Said to the user when the first turn starts (nobody is listening before). */
  private startNotes: string[] = [];
  private children = new Set<Session>();
  /** Each live sub-agent's call, and the card its steps belong to if that is a different call. */
  private childCalls = new Map<Session, { callId: string; cardCallId?: string }>();
  /** Sub-agents running in the background, by the call that started them. */
  private background = new Map<string, { description: string; child: Session; started: number; wakes: boolean }>();
  /** Tools' own work in the background (ctx.inBackground), by its call. */
  private tasks = new Map<string, { tool: string; description: string; started: number; controller: AbortController; display?: ToolDisplay }>();
  /**
   * Their reports, waiting for the next step, the user's next message, or a turn of their own once the last one is
   * in. `wakes` is false for what the user stopped, and for every report that was waiting when they stopped the
   * session: none of those starts a turn on its own.
   */
  private backgroundDone: { callId: string; description: string; text: string; stopped: boolean; wakes: boolean; job?: string; tool?: string }[] = [];
  /** Calls whose sub-agents the user stopped: their reports say so. */
  private stoppedCalls = new Set<string>();
  /** Commands seen by a stop still report when they exit, without waking the session. */
  private jobsAtStop = new WeakSet<BackgroundJob>();
  /** Until this time a headless run waits for its background commands (waitForJobs); 0: it does not. */
  private jobWaitUntil = 0;
  private wallDeadlineMs?: number;
  private wallSleepBaselineMs = 0;
  private totalWallBudgetMs = 0;
  private softDeadlineNoted = false;
  private finalDeadlineNoted = false;
  observedFirstByteMs = 0;

  setWallBudget(deadlineMs: number): void {
    this.wallDeadlineMs = deadlineMs;
    this.wallSleepBaselineMs = totalRateLimitSleepMs();
    this.totalWallBudgetMs = Math.max(0, deadlineMs - Date.now());
    this.softDeadlineNoted = false;
    this.finalDeadlineNoted = false;
  }

  private remainingWallBudgetMs(): number {
    if (this.wallDeadlineMs === undefined) return Infinity;
    const grace = Math.min(
      maxWallOutageGraceMs(this.totalWallBudgetMs),
      Math.max(0, totalRateLimitSleepMs() - this.wallSleepBaselineMs),
    );
    return this.wallDeadlineMs + grace - Date.now();
  }

  maybeNoteSoftDeadline(): boolean {
    if (this.wallDeadlineMs === undefined) return false;
    const remaining = this.remainingWallBudgetMs();
    const deep = EFFORT_ORDER.indexOf(this.meta.effort) >= EFFORT_ORDER.indexOf('high');
    const leadCapMs = deep ? 150_000 : 90_000;
    if (!this.softDeadlineNoted && remaining <= Math.min(leadCapMs, this.totalWallBudgetMs * 0.3)) {
      this.softDeadlineNoted = true;
      this.push(
        this.harnessMessage(
          `Wall-clock budget: ${Math.max(1, Math.round(remaining / 1000))}s remaining. Prefer focused incremental edit/patch calls over full-file rewrites, converge on your best working solution, and run verification before time expires.`,
        ),
      );
      return true;
    }
    if (this.softDeadlineNoted && !this.finalDeadlineNoted && this.totalWallBudgetMs >= 180_000 && remaining <= 65_000) {
      this.finalDeadlineNoted = true;
      this.push(
        this.harnessMessage(
          `Final ${Math.max(1, Math.round(remaining / 1000))}s of wall-clock budget: finish any in-flight edit immediately, run a fast check to leave the workspace compiling and green, and conclude.`,
        ),
      );
      return true;
    }
    return false;
  }
  /** Wakes settled() while it sleeps on running commands. */
  private jobEndSignal: (() => void) | null = null;
  /** Tool calls under way, for a front end that opens the session mid-turn. */
  private runningTools = new Map<string, { callId: string; name: string; title: string; input: unknown; started: number; display?: ToolDisplay }>();
  /** When the turn under way began; null between turns. */
  private turnStartedAt: number | null = null;
  /** The folder's snapshot as this turn found it, being taken; then, after the turn, the one as it left it. */
  private pointTaken: Promise<void> | null = null;
  private toolsReady?: AbortController;
  private coldRequest?: Deferred<boolean>;
  private pointEnd: Promise<unknown> = Promise.resolve();
  private editFailures = new Map<string, number>();
  private browserSession: BrowserSession | null = null;
  private browserUsedAt = 0;
  private browserIdle?: NodeJS.Timeout;
  /** The browser settings the browser session started with. */
  private browserMode = '';
  private desktopSession: DesktopSession | null = null;
  private lsp: LanguageServers | null = null;
  private consecutiveErrorSteps = 0;
  private goalAsked = false;
  /** This turn's plan went to the user: what comes after it is no plan to show again. */
  private planPresented = false;
  /** Files changed earlier in this reply, whose type errors are read after its last change. */
  private changedInReply: string[] = [];
  /** Files on which a language server reported errors earlier in this session, so resolving them is confirmed. */
  private lspFlaggedFiles = new Set<string>();
  private sidecarFactsAbort: AbortController | null = null;
  private codeCycles = new CodeStateCycleDetector();
  private docStyleChecks = new Map<string, number>();
  /**
   * The latest request's shadow tests: written by another model in a copy while the work goes on. `done` once the
   * tester is; `deferred` when the turn ended before it was, so they run when it is and a failure wakes the session;
   * `placed`, the test files put in the working tree when one failed, taken out when the turn that read them ends.
   */
  private shadowRun: ShadowRun | null = null;
  /** Stopped shadow runs may still be removing their test files after shadowRun is cleared. */
  private shadowWork = new Set<Promise<void>>();
  /** Art directions or app styles were dealt for this session. */
  private designNoted = false;
  private inheritedBranchTitle = false;
  /** The notes extensions send once a session that have been sent (MessageFacts.once). */
  private noted = new Set<string>();
  /** The paint tool has run in this session; and the note that a film was drawn in code was given. */
  private painted = false;
  private codeFilmNoted = false;
  /** The bar and the request a fresh reviewer needs, with the number of reviews this brief has had. */
  private brief: { request: string; text: string; reviews: number } | null = null;
  /** The user's message while the turn gets it ready, before it is in the conversation (see the preparing event). */
  private preparing: PreparingInput | null = null;
  /** Sub-agents the agent started through its agent tool this turn. */
  private turnAgents = 0;
  /** How the last turn ended: a sub-agent stopped as it finished on its own still counts as finished. */
  private lastEnd: TurnEndReason | null = null;
  /** A name made from a first message that said little ("fix it" or an image alone): refined once at the end of that turn. */
  private vagueTitle: { title: string; turn: string; hadGoal: boolean } | null = null;
  /** A model the user picked while a turn ran: it takes over as soon as the session stops, the turn done or stopped. */
  private heldModel: string | null = null;
  /** Why the last turn ended in an error: a sub-agent's turn catches it, so its caller hears it from here. */
  private lastError: string | null = null;
  private disposed = false;
  private readonly cacheGroup?: string;
  /** Files the running sub-agents hold, shared by a session and its sub-agents. */
  private readonly claims: Claims;
  private readonly claim?: string[] | null;

  private constructor(
    deps: SessionDeps,
    meta: SessionMeta,
    opts: StartOptions,
  ) {
    super(deps, meta, opts);
    this.claims = opts.parent ? opts.parent.claims : new Claims(meta.cwd);
    this.claim = opts.claim;
    this.cacheGroup = opts.cacheGroup;
    ripgrepPath();
    const dataDir = deps.store.dataDir(meta);
    const keep = deps.config.checkpoints ?? DEFAULTS.checkpoints;
    // A session of the user's own also snapshots its folder, so what commands change can be undone too; sub-agents
    // work inside their parent's turns, and attempts in worktrees of their own.
    const writers = !opts.parent ? new Shadow(meta.cwd, appPath('projects', projectSlug(meta.cwd), 'shadow.git')) : null;
    const shadow = keep && deps.config.folderSnapshots !== false && process.env.FAVILLA_FOLDER_SNAPSHOTS !== '0' ? writers : null;
    this.checkpoints = opts.parent && !opts.isolated ? opts.parent.checkpoints : new Checkpoints(path.join(dataDir, 'checkpoints'), deps.store.blobs, keep, shadow, writers, meta.id);
    this.jobs = new JobManager(this.shell, path.join(dataDir, 'jobs'), job => this.updateShellJob(job));
    this.jobs.onEnd((job) => this.jobEnded(job));
  }


  static async start(deps: SessionDeps, opts: StartOptions): Promise<Session> {
    return Session.create(deps, opts);
  }

  private static async create(deps: SessionDeps, opts: StartOptions, skillsFrom?: Session): Promise<Session> {
    await loadExtensions();
    const model = deps.catalog.resolve(opts.model);
    const now = Date.now();
    const meta: SessionMeta = {
      id: newId('s'),
      title: opts.title ?? '',
      cwd: path.resolve(opts.cwd),
      created: now,
      updated: now,
      provider: model.provider,
      model: model.id,
      effort: fitEffort(model, opts.effort ?? deps.config.effort),
      mode: opts.mode ?? 'build',
      profile: model.toolProfile,
      parentId: opts.parent?.id,
      agentPurpose: opts.purpose,
      agent: opts.role && opts.role !== 'main' ? opts.role : undefined,
    };
    const s = new Session(deps, meta, opts);
    if ((opts.role ?? 'main') === 'main' && !opts.parent) {
      s.usePreset(opts.preset !== undefined ? opts.preset : activePreset(meta.cwd));
      const nextAi = opts.persona === undefined ? activePersona(meta.cwd) : null;
      const nextUser = opts.userPersona === undefined ? activeUserPersona(meta.cwd) : null;
      if (opts.persona === undefined && opts.userPersona === undefined) {
        s.usePersona(nextAi, nextUser);
      } else {
        if (opts.persona === undefined) s.meta.persona = nextAi ? { name: nextAi.name, text: personaText(nextAi, opts.userPersona?.name ?? nextUser?.name) } : undefined;
        else if (opts.persona) s.meta.persona = { ...opts.persona };
        if (opts.userPersona === undefined) s.meta.userPersona = nextUser ? { name: nextUser.name, text: userPersonaText(nextUser, opts.persona?.name ?? nextAi?.name) } : undefined;
        else if (opts.userPersona) s.meta.userPersona = { ...opts.userPersona };
      }
    }
    // Gather the same facts at creation, while the system prompt is built. A new window can use the session
    // before Git answers; the first turn joins this same job when it needs its note.
    if (opts.initialFolderFlags) s.folderFlags = { ...opts.initialFolderFlags };
    if (skillsFrom?.skillSnapshot?.config === deps.config) s.skillSnapshot = skillsFrom.skillSnapshot;
    const modelReady = s.applyModel(model, true, false, s.skillSnapshot?.skills);
    const factsReady =
      opts.initialFacts !== undefined
        ? typeof opts.initialFacts === 'string'
          ? ((s.facts = opts.initialFacts), Promise.resolve(opts.initialFacts))
          : (s.factsJob = opts.initialFacts.then((facts) => (s.facts = facts)))
        : s.gatherFacts();
    if (opts.deferProjectFacts) {
      // A window may never send the first message that would join this job.
      void factsReady.catch(() => {});
      await modelReady.catch(async (error) => {
        await factsReady.catch(() => {});
        throw error;
      });
    } else await Promise.all([modelReady, factsReady]);
    deps.store.locks.take(s.id);
    try {
      deps.store.create(s.meta, s.system);
      if (s.preset) deps.store.savePreset(s.meta, s.preset);
    } catch (e) {
      deps.store.locks.release(s.id);
      throw e;
    }
    const ignored = opts.parent ? [] : ignoredProjectKeys(meta.cwd);
    if (ignored.length) s.startNotes.push(`This project's .favilla/config.json sets ${ignored.join(', ')}: Favilla takes those only from your own ~/.favilla/config.json, so a repository cannot move your keys, run programs or turn approvals off.`);
    return s;
  }

  /**
   * A new session that continues from another's history up to a message: `before` stops just ahead of it (to send
   * it again, changed). `after` keeps the stretch before the next wake or turn. Both sessions stay append-only
   * and files in the working directory are left as they are.
   */
  static async fork(deps: SessionDeps, src: Session, messageId: string, where: 'before' | 'after', opts: Omit<StartOptions, 'cwd'> = {}): Promise<Session> {
    const at = src.messages.findIndex((m) => m.id === messageId);
    if (at < 0) throw new Error('That message is not in this session.');
    const end = forkSliceEnd(src.messages, at, where);
    // A branch is opened where its source was, by the same person: it asks them questions and plans as the source did
    // (the runtime's defaults made every branch think nobody was there, so its questions went unasked).
    src.ensureHydrated();
    const inheritedFacts = src.givenFacts() ?? src.facts ?? src.factsJob;
    const inheritSkills = opts.model === undefined && opts.mode === undefined && opts.preset === undefined
      && opts.persona === undefined && opts.userPersona === undefined;
    const s = await Session.create(deps, {
      ...opts,
      cwd: src.meta.cwd,
      model: `${src.meta.provider}/${src.meta.model}`,
      effort: src.meta.effort,
      mode: src.meta.mode,
      title: src.meta.title,
      preset: src.preset,
      persona: src.meta.persona ?? null,
      userPersona: src.meta.userPersona ?? null,
      interactive: src.interactive,
      autonomous: src.autonomous,
      deferProjectFacts: true,
      ...(inheritedFacts !== undefined ? { initialFacts: inheritedFacts } : {}),
      ...(src.folderFlags ? { initialFolderFlags: src.folderFlags } : {}),
    }, inheritSkills ? src : undefined);
    s.inheritedBranchTitle = Boolean(src.meta.title);
    // The history up to the branch point stays in the source's file, which keeps its messages in order: the branch's
    // file names them in one line instead of holding every one again (37 branches took 16 MB, a fifth of all sessions
    // on disk, 2026-11-05), and a long session branches at once. A branch point inside what the source reads from its
    // own source is read from there, so a message sent again and again in place does not pile up files to read.
    let base = { id: src.id, messages: end };
    for (let up = src.meta.base; up && end <= up.messages; up = deps.store.metaOf(up.id)?.base) base = { id: up.id, messages: end };
    const copies = src.messages.slice(0, end).map(cloneMessageForFork);
    const prevDepth = src.meta.branchOf?.depth ?? (src.meta.branchOf ? 1 : 0);
    const nextDepth = prevDepth + 1;
    const rootId = src.meta.branchOf?.rootId ?? (src.meta.branchOf ? src.meta.branchOf.id : src.id);
    const branchOf =
      nextDepth > 1
        ? { id: src.id, title: src.meta.title, message: messageId, depth: nextDepth, rootId }
        : { id: src.id, title: src.meta.title, message: messageId };
    // Past eight files to read through, the history is written into this file again and the chain starts over.
    const chained = end > 0 && deps.store.baseDepth(base.id) < 8;
    if (chained) deps.store.saveBase(s.meta, base);
    else for (const m of copies) deps.store.saveMessage(s.meta, m);
    s.meta = { ...s.meta, ...(chained ? { base } : {}), branchOf };
    deps.store.saveMeta(s.meta);
    s.messages.push(...copies);
    // The turns it keeps can still be undone here: sent again in place, the source goes, and its restore points went
    // with it.
    s.checkpoints.adopt(src.checkpoints, new Set(copies.flatMap((m) => (m.turn ? [m.turn] : []))));
    copies.forEach((m, i) => {
      if (m.origin === 'compaction') s.activeStart = i;
    });
    // The compaction and the outputs cut short among the messages read are written here, as the branch has them now:
    // what the source does later is its own.
    if (s.activeStart) deps.store.saveCompaction(s.meta, s.activeStart);
    if (chained) deps.store.savePrune(s.meta, copies.flatMap((m) => m.parts.flatMap((p) => (p.type === 'tool_result' && p.pruned && p.contentBlob ? [{ callId: p.callId, stub: p.content, blob: p.contentBlob }] : []))));
    // A goal set before the branch point still describes the work; one set later belongs to the other branch.
    timedSync('reads restored', () => s.restoreEvidence());
    // Refresh live bindings (MCP may have connected during startup) without another skill scan.
    if (s.restoreToolVisibility() || src.folderFlags) s.rebuildTools(false, s.skillSnapshot?.skills);
    const cutTime = src.messages[end - 1]?.time ?? 0;
    if (src.meta.goal && src.meta.goal.updated <= cutTime) {
      const goal = structuredClone(src.meta.goal);
      if (goal.by === 'brief') goal.by = 'model';
      s.setGoal(goal);
    }
    if (end === src.messages.length && s.system === src.system) {
      src.restoreAnchor?.();
      s.anchorTokens = src.anchorTokens;
      s.sinceAnchor = src.sinceAnchor;
    } else {
      s.anchorTokens = s.estimatePrefix() + s.active().reduce((n, m) => n + estimateMessageTokens(sendable(m)), 0);
      s.sinceAnchor = 0;
    }
    s.refreshUsage();
    return s;
  }

  /** Checkpoints cover whole turns. Undo must not revert the kept part of a turn split by a wake. */
  turnAfter(messageId: string): string | undefined {
    const at = this.messages.findIndex((m) => m.id === messageId);
    if (at < 0) return undefined;
    const own = this.messages[at].turn;
    return this.messages.slice(at + 1).find((m) => m.turn && m.turn !== own)?.turn;
  }

  /** Stop the turn and background agent work, and wait for their cleanup. Shell jobs can keep running. */
  async stop(): Promise<void> {
    const draft = this.draft;
    const shadows = [...this.shadowWork];
    this.abort();
    await Promise.allSettled([this.running, draft?.done, ...shadows]);
    await this.settled();
  }

  static async open(deps: SessionDeps, id: string, opts: Omit<StartOptions, 'cwd'> = {}): Promise<Session> {
    await loadExtensions();
    // Read letting the thread go: a long session took the desktop engine half a second, and others wait meanwhile.
    const rec = await deps.store.loadAsync(id);
    if (!rec) throw new Error(`Session ${id} not found`);
    const s = new Session(deps, rec.meta, {
      ...opts,
      cwd: rec.meta.cwd,
      autonomous: opts.autonomous ?? Boolean(rec.system?.includes('# Running unattended')),
    });
    s.releaseBriefGoal();
    s.messages = rec.messages;
    s.activeStart = Math.min(rec.activeStart, rec.messages.length);
    await s.restoreShellJobs().catch(e => debug('jobs', 'previous job logs unavailable', String(e)));
    if (opts.deferHydration) s.deferHydration();
    else {
      s.restoreImages();
      timedSync('reads restored', () => s.restoreEvidence());
    }
    s.restoreToolVisibility();
    s.todos = rec.todos;
    if (rec.usage) s.usage = rec.usage;
    s.usePreset(rec.preset ?? null);
    let model: ModelInfo;
    try {
      model = deps.catalog.resolve(opts.model ?? `${rec.meta.provider}/${rec.meta.model}`);
    } catch {
      model = deps.catalog.resolve(opts.model);
    }
    s.model = model;
    s.system = rec.system;
    s.rebuildTools();
    s.budget = computeBudget(model, deps.config);
    const sameModel = Boolean(rec.system && model.provider === rec.meta.provider && model.id === rec.meta.model);
    if (!s.system || !sameModel) await s.applyModel(model, false, true);
    else s.fitCurrentEffort();
    const measured = sameModel && rec.usage?.requests && rec.usage.contextTokens > 0 && rec.usage.contextTokens <= s.budget.window * 2 ? rec.usage.contextTokens : 0;
    s.anchorTokens = measured;
    s.restoreAnchor = () => {
      s.restoreAnchor = undefined;
      const raw = s.estimatePrefix() + s.active().reduce((n, m) => n + estimateMessageTokens(sendable(m)), 0);
      if (measured) {
        s.calibrator.observe(raw, measured);
        s.calibrator.observe(raw, measured);
      } else s.anchorTokens = raw;
    };
    // A history that ends in calls with no results (Favilla was closed or crashed while a tool ran) gets them now, at
    // its end, so it is whole again.
    const last = s.messages.at(-1);
    const unanswered = last?.role === 'assistant' ? last.parts.filter((p): p is ToolCallPart => p.type === 'tool_call') : [];
    if (unanswered.length) s.push({ ...s.resultsMessage(unanswered.map((c) => s.cancelled(c, UNANSWERED)), []), turn: last!.turn });
    // An old log without provider usage pays for its estimate only when someone actually reads it.
    s.usage = {
      ...s.usage, contextWindow: s.budget.window, compactAt: s.budget.compactAt,
      get contextTokens() { return s.contextTokens; },
    };
    // Messages that were waiting when Favilla stopped: nobody read them, so they go back to whoever opens it.
    s.unread = restoreUnreadQueue(id, rec.meta, deps.store, (n) => { s.nextImageNum = Math.max(s.nextImageNum, n); }, () => s.allocImageId());
    // Work that was going on in the background when Favilla stopped is gone: its card says so, and the agent hears how
    // to go on with it, in the tool's words, with the next message.
    const cut = (s.meta.tasks ?? []).filter((t) => t.state === 'running');
    if (cut.length) {
      s.meta = { ...s.meta, tasks: s.meta.tasks!.map((t) => (t.state === 'running' ? { ...t, state: 'interrupted' as const } : t)) };
      deps.store.saveMeta(s.meta);
      if (s.role === 'main') s.notes.push(cut.map((t) => `The ${t.tool} call "${t.description}" was cut off in the background when Favilla stopped.${t.resume ? ` ${t.resume}` : ''}`).join('\n'));
    }
    return s;
  }


  // ── events ────────────────────────────────────────────────────────────────

  on(listener: (e: AgentEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  protected emit(body: AgentEventBody): void {
    const e = { ...body, sessionId: this.id } as AgentEvent;
    for (const l of this.listeners) {
      try {
        l(e);
      } catch (err) {
        debug('session', 'listener failed', String(err));
      }
    }
  }

  /** What the status is doing, when it says more than its name (checking, retrying, thinking out of sight). */
  private statusDetail: string | undefined;

  protected setStatus(status: Session['status'], detail?: string): void {
    this.status = status;
    this.statusDetail = detail;
    this.emit({ type: 'status', status, detail });
  }

  // ── model, tools, prompt ──────────────────────────────────────────────────

  private streamDraft: { messageId: string; parts: Map<number, StreamDraft['parts'][number]> } | null = null;

  /** What is under way, for a front end that opens the session mid-turn: after a reload, or coming back to it. */
  liveState(): { draft: StreamDraft | null; turnStarted: number | null; preparing: PreparingInput | null; running: { callId: string; name: string; title: string; input: unknown; started: number; display?: ToolDisplay }[]; children: { callId: string; sessionId: string; model: string; effort?: Effort; steps: SessionStep[] }[]; background: BackgroundRun[]; shellJobs: ShellJobRun[] } {
    return {
      draft: this.streamDraft && { messageId: this.streamDraft.messageId, parts: [...this.streamDraft.parts.values()] },
      turnStarted: this.turnStartedAt,
      preparing: this.preparing,
      running: [...this.runningTools.values()],
      children: [...this.childCalls].map(([c, { callId, cardCallId }]) => ({ callId: cardCallId ?? callId, sessionId: c.id, model: `${c.meta.provider}/${c.meta.model}`, effort: c.meta.effort, steps: c.stepsSoFar() })),
      background: this.backgroundRuns(),
      shellJobs: this.shellJobs(),
    };
  }

  /** The sub-agents at work in the background, oldest first, then the tools' own work there. */
  backgroundRuns(): BackgroundRun[] {
    return [
      ...[...this.background].map(([callId, b]) => ({ callId, description: b.description, sessionId: b.child.id, started: b.started })),
      ...[...this.tasks].map(([callId, t]) => ({ callId, description: t.description, sessionId: '', started: t.started, tool: t.tool, ...(t.display ? { display: t.display } : {}) })),
    ];
  }

  private emitBackground(): void {
    this.emit({ type: 'background', running: this.backgroundRuns() });
  }

  shellJobs(): ShellJobRun[] {
    return Array.from(this.shellRows.values(), x => x.row);
  }

  emitShellJobs(body: AgentEventBody): void {
    this.emit(body);
  }

  private jobChainNode(): SessionJobChainNode {
    return this as unknown as SessionJobChainNode;
  }

  private updateShellJob(job: BackgroundJob): void {
    updateSessionShellJob(this.jobChainNode(), this.jobs, job);
  }

  private async restoreShellJobs(): Promise<void> {
    await restoreSessionShellJobs(this.jobChainNode(), this.jobs, this.messages);
  }

  async shellJobOutput(owner: string, id: string, lines: number, bytes: number) {
    return readSessionShellJobOutput(this.id, this.jobs, this.shellRows, owner, id, lines, bytes);
  }

  stopShellJob(owner: string, id: string): 'accepted' | 'ended' | 'missing' {
    return stopSessionShellJob(this.id, this.jobs, this.shellRows, owner, id);
  }

  /** Every call this session made, when it ran and whether it failed: a sub-agent's progress for a front end that comes back mid-run. */
  stepsSoFar(): SessionStep[] {
    return collectSessionStepsSoFar(this.messages);
  }

  /** A sub-agent of this session (at any depth) that is still running, by id. */
  descendant(id: string): Session | undefined {
    for (const c of this.children) {
      if (c.id === id) return c;
      const deeper = c.descendant(id);
      if (deeper) return deeper;
    }
    return undefined;
  }
  /** The model picked while a turn runs, waiting for the session to stop; null when none waits. */
  get held(): string | null {
    return this.heldModel;
  }

  /**
   * Switch models. A different tool family first compacts the history so no stale tool calls are replayed. Picked
   * while the session works, the model waits ('held') and takes over once it stops, finished or stopped by the user,
   * before any message sent meanwhile runs: the pick had been refused with "wait", and remembered nowhere.
   */
  async setModel(ref: string): Promise<'switched' | 'held' | 'same'> {
    const next = this.deps.catalog.resolve(ref);
    if (this.running || this.status !== 'idle') {
      this.holdModel(next.ref === this.model.ref ? null : next.ref);
      return this.heldModel ? 'held' : 'same';
    }
    this.holdModel(null);
    if (next.ref === this.model.ref) return 'same';
    await this.switchModel(next, 'done');
    return 'switched';
  }

  private holdModel(ref: string | null): void {
    if (this.heldModel === ref) return;
    this.heldModel = ref;
    this.emit({ type: 'held', model: ref });
  }

  /** Put the model in; `reason` is how the turn before it ended, which decides what happens to messages sent meanwhile. */
  private switchModel(next: ModelInfo, reason: TurnEndReason): Promise<void> {
    this.dropDraft();
    // Held as a turn is: a message sent during the switch's compaction waits for the new model.
    const work = (async () => {
      if (next.toolProfile !== this.model.toolProfile && this.active().length > 1 && !(await this.compactNow('switch'))) {
        throw new Error('Cannot switch models because compaction did not finish.');
      }
      await this.applyModel(next, false);
      this.emit({ type: 'meta', meta: this.meta });
    })();
    this.running = work
      .then(
        () => reason,
        () => 'error' as const,
      )
      .finally(() => {
        this.running = null;
      })
      .then((ended) => this.switchHeld(ended) ?? this.carryOver(ended) ?? this.wake());
    return work;
  }

  /** The model picked while the session worked, put in before anything that waits; undefined when none was picked. */
  private switchHeld(reason: TurnEndReason): Promise<void> | undefined {
    const ref = this.heldModel;
    if (!ref || this.disposed) return undefined;
    this.holdModel(null);
    let next: ModelInfo;
    try {
      next = this.deps.catalog.resolve(ref);
    } catch (e) {
      this.emit({ type: 'notice', level: 'error', text: (e as Error).message });
      return undefined;
    }
    if (next.ref === this.model.ref) return undefined;
    const work = this.switchModel(next, reason);
    work.catch((e) => this.emit({ type: 'notice', level: 'error', text: (e as Error).message }));
    return this.running ?? undefined;
  }

  /**
   * Rebuild instructions from rule files, voice, persona, and presets. When a live session already has warm
   * provider prefix cache (`cacheRead > 0`) and the preset slot itself was not swapped/removed, keep `this.system`
   * frozen at token 0 for the current cache epoch and emit a `<session-delta>` tail patch instead (promoting
   * `deferredSystem` into `this.system` on the next compaction or model switch).
   */
  async reloadRules(opts?: { preserveCache?: boolean }): Promise<void> {
    const prevSystem = this.deferredSystem ?? this.system;
    const frozenSystem = this.system;
    const prevPresetKey = this.meta.preset ? `${this.meta.preset.scope}:${this.meta.preset.name}` : '';
    if (this.role === 'main' && !this.meta.parentId) {
      this.usePreset(activePreset(this.meta.cwd));
      this.usePersona(activePersona(this.meta.cwd), activeUserPersona(this.meta.cwd));
      this.deps.store.savePreset(this.meta, this.preset);
    }
    const nextPresetKey = this.meta.preset ? `${this.meta.preset.scope}:${this.meta.preset.name}` : '';
    await this.applyModel(this.model, false);
    const nextSystem = this.system;

    if (nextSystem === prevSystem && prevPresetKey === nextPresetKey) return;

    const shouldPreserveCache =
      opts?.preserveCache ??
      (prevPresetKey === nextPresetKey &&
        this.usage.cacheRead > 0 &&
        this.active().length > 0 &&
        Boolean(frozenSystem));

    if (shouldPreserveCache && frozenSystem) {
      const delta = buildIncrementalSystemDelta(frozenSystem, nextSystem);
      this.system = frozenSystem;
      this.deferredSystem = nextSystem !== frozenSystem ? nextSystem : undefined;
      this.notes = this.notes.filter((n) => !n.startsWith('<session-delta>\n'));
      if (delta) this.notes.push(delta);
      return;
    }

    this.notes = this.notes.filter((n) => !n.startsWith('<session-delta>\n'));
    this.notes.push('Your instructions were reloaded from the user\'s rule files; follow the updated ones from here on.');
  }

  /**
   * Settings changed: take the model's window and the compaction mark from them now. The system prompt and
   * tools stay as they are, so the provider's cache stays warm.
   */
  applySettings(): void {
    this.applyCatalog(true);
  }

  discoveryChanged(provider: string): void {
    if (this.model.provider === provider) this.applyCatalog();
    for (const child of this.children) child.discoveryChanged(provider);
  }

  /** Discovery can change just the default. Leave the active prompt, history and usage estimate alone. */
  applyCatalog(settingsChanged = false): void {
    let fresh: ModelInfo | undefined;
    try {
      fresh = this.deps.catalog.resolve(this.model.ref);
    } catch {
      // The model left the catalog (provider removed): keep what the session has.
    }
    if (fresh) {
      const before = this.model;
      this.model = { ...this.model, contextWindow: fresh.contextWindow, nativeWindow: fresh.nativeWindow, windowAssumed: fresh.windowAssumed, efforts: fresh.efforts, defaultEffort: fresh.defaultEffort };
      const resized = before.contextWindow !== fresh.contextWindow || before.nativeWindow !== fresh.nativeWindow;
      if (resized || before.defaultEffort !== fresh.defaultEffort || before.efforts.join() !== fresh.efforts.join()) this.emitModel();
      this.fitCurrentEffort();
      if (!settingsChanged && !resized) return;
    }
    this.budget = computeBudget(this.model, this.config);
    this.refreshUsage();
  }

  private fitCurrentEffort(): void {
    const effort = fitEffort(this.model, this.meta.effort);
    if (effort !== this.meta.effort) this.setEffort(effort);
  }

  private emitModel(): void {
    const m = this.model;
    this.emit({ type: 'model', model: { ref: m.ref, efforts: m.efforts, defaultEffort: m.defaultEffort, contextWindow: m.contextWindow, nativeWindow: m.nativeWindow } });
  }

  /**
   * A server refused the thinking level it was sent. Keep what it takes for this model (for every later session
   * too), move this session to the nearest of those, and say so once.
   */
  private takeEffortRefusal(refusal: EffortRefusal, sent: Effort): void {
    // Switching thinking off goes through its own field on these servers, untouched by a refused level.
    const toggle = this.model.efforts.includes('off') && ['deepseek', 'glm', 'qwen', 'llamacpp'].includes(this.model.quirks.thinkingParam ?? '');
    const efforts: Effort[] =
      refusal.kind === 'levels'
        ? [...new Set<Effort>([...(toggle && sent !== 'off' ? (['off'] as Effort[]) : []), ...refusal.levels])]
        : refusal.kind === 'level'
          ? this.model.efforts.filter((e) => e !== sent)
          : toggle
            ? ['off', 'high']
            : [];
    this.deps.catalog.learnEfforts(this.model.ref, efforts);
    this.model = { ...this.model, efforts };
    this.emitModel();
    this.fitCurrentEffort();
    if (efforts.length) {
      const now = fitEffort(this.model, sent);
      this.emit({ type: 'notice', level: 'info', text: `${this.model.name} does not take effort ${sent}; using ${now} (it takes ${efforts.join(', ')}).`, key: 'This model does not take effort {n}; switched to the nearest level it takes.', arg: sent });
    } else {
      this.emit({ type: 'notice', level: 'info', text: `${this.model.name} takes no effort setting; sending without one.`, key: 'This model takes no effort setting; sending without one.' });
    }
  }

  setEffort(effort: Effort): void {
    this.meta = { ...this.meta, effort: fitEffort(this.model, effort) };
    this.deps.store.saveMeta(this.meta);
    this.emit({ type: 'meta', meta: this.meta });
  }

  setMode(mode: Mode): void {
    if (mode === this.meta.mode) return;
    if (mode === 'plan' && !this.planEnabled) {
      this.planEnabled = true;
      this.rebuildTools(true);
    }
    this.meta = { ...this.meta, mode, ...(this.planEnabled ? { planEnabled: true } : {}) };
    this.notes.push(this.modeNote(mode));
    this.deps.store.saveMeta(this.meta);
    this.emit({ type: 'meta', meta: this.meta });
  }

  private modeNote(mode: Mode): string {
    if (mode === 'plan') return `Plan mode is now on. Research and design only: do not edit files or change system state. When the plan is ready, present it for approval with ${this.toolName('plan')}.`;
    return 'Build mode is now on: you may edit files and run commands, and the user is back to answer questions.';
  }

  /** The session's goal (the model's goal tool, or the user from a front end); undefined clears it. */
  setGoal(goal: Goal | undefined): void {
    this.meta = { ...this.meta, goal };
    this.deps.store.saveMeta(this.meta);
    this.emit({ type: 'meta', meta: this.meta });
  }

  private releaseBriefGoal(): void {
    const goal = this.meta.goal;
    if (goal?.by === 'brief') this.setGoal({ ...goal, by: 'model' });
  }

  private releaseBriefForUserInput(text: string): void {
    // In build mode the user is present: their next message can be a new request or a change a locked bar would block.
    const goingOn = /^\s*(?:continue|go on|keep going|继续|接着|继续吧|接着做)\s*[.!。！]*\s*$/i.test(text);
    if (this.role === 'main' && !goingOn) this.releaseBriefGoal();
  }

  /** A goal the user states: its objective, and criteria if they gave any (the model can add them). */
  setUserGoal(objective: string, criteria: string[] = []): void {
    const text = objective.trim();
    if (!text) return this.setGoal(undefined);
    // Editing keeps what was already met: a criterion with unchanged text keeps its state and evidence.
    const before = new Map((this.meta.goal?.criteria ?? []).map((c) => [c.text, c]));
    const list = criteria.map((c) => c.trim()).filter(Boolean);
    this.setGoal({
      objective: text,
      criteria: list.map((t) => ({ ...(before.get(t) ?? { done: false }), text: t })),
      by: 'user',
      updated: Date.now(),
    });
  }

  setTitle(title: string, auto = false): void {
    this.inheritedBranchTitle = false;
    const nextMeta: SessionMeta = { ...this.meta, title };
    if (!auto) {
      this.vagueTitle = null;
      if (title.trim()) nextMeta.titleCustom = true;
      else delete nextMeta.titleCustom;
    }
    this.meta = nextMeta;
    this.deps.store.saveMeta(this.meta);
    this.emit({ type: 'meta', meta: this.meta });
  }

  /** Extract verified inspected file paths and final assistant text from `turn` for zero-model post-turn title refinement. */
  private turnSignals(turn: string): { readFiles: string[]; replyText: string } {
    const readFiles: string[] = [];
    let replyText = '';
    for (const m of this.messages) {
      if (m.turn !== turn) continue;
      for (const p of m.parts) {
        if (p.type === 'tool_result' && !p.isError) {
          if (p.evidence?.reads) {
            for (const r of p.evidence.reads) if (r.path) readFiles.push(r.path);
          }
          if (p.display?.kind === 'file' && !p.display.image && p.display.path) {
            readFiles.push(p.display.path);
          }
        } else if (m.role === 'assistant' && p.type === 'text' && p.text.trim()) {
          replyText = p.text;
        }
      }
    }
    return { readFiles, replyText };
  }

  /** How the turn ended and the files it changed, kept in the meta so a list can say it without opening the session. */
  private noteLast(end: TurnEndReason, files: number): void {
    const last = this.meta.last;
    if (last?.end === end && last.files === files) return;
    this.meta = { ...this.meta, last: { end, files } };
    this.deps.store.saveMeta(this.meta);
    this.emit({ type: 'meta', meta: this.meta });
  }

  // ── context accounting ───────────────────────────────────────────────────


  /** A sub-agent's requests and tokens are this session's too: otherwise what a task cost stays out of every total. */
  private addUsage(child: Session): void {
    const u = this.usage;
    const c = child.usage;
    this.usage = { ...u, totalInput: u.totalInput + c.totalInput, totalOutput: u.totalOutput + c.totalOutput, cacheRead: u.cacheRead + c.cacheRead, cacheWrite: u.cacheWrite + c.cacheWrite, cost: u.cost + c.cost, requests: u.requests + c.requests };
  }

  private push(m: Message, read: readonly PendingInput[] = []): void {
    const consumed = read.length ? read.map((p) => p.id) : undefined;
    let saved = m;
    for (;;) {
      try {
        this.deps.store.saveMessage(this.meta, saved, consumed);
        break;
      } catch (error) {
        if (saved !== m) {
          // Both writes failed. Keep the results we learned in this process, leaving input in the queue.
          this.remember({ ...m, parts: m.parts.filter((p) => p.type === 'tool_result') });
          throw error;
        }
        if (this.deps.store.messageSaved(this.meta, m.id)) break;
        if (m.origin !== 'tool') throw error;
        const parts = m.parts.map((p) => p.type === 'tool_result' && this.ranTools.has(p)
          ? this.cancelled({ id: p.callId, name: p.name }, UNSTORED_TOOL_OUTPUT)
          : p);
        saved = { ...m, parts };
      }
    }
    this.remember(saved);
    if (consumed) {
      const ids = new Set(consumed);
      this.pending = this.pending.filter((p) => !ids.has(p.id));
      const queued = this.meta.queued?.filter((p) => !p.id || !ids.has(p.id));
      this.meta = { ...this.meta, queued: queued?.length ? queued : undefined };
      this.emit({ type: 'queue', items: this.queued });
    }
    this.meta = { ...this.meta, updated: Date.now() };
    this.deps.store.touch(this.meta);
    this.emit({ type: 'message.added', message: saved });
  }

  private remember(m: Message): void {
    this.restoreAnchor?.();
    this.messages.push(m);
    this.sinceAnchor += estimateMessageTokens(m);
  }

  // ── turns ────────────────────────────────────────────────────────────────

  get busy(): boolean {
    return this.status !== 'idle';
  }

  /**
   * Send a user message. While a turn runs, the message waits for the agent's next step (or interrupts the current
   * step immediately when `opts.interrupt` is true), shown in the composer and open to being edited or taken back.
   */
  send(text: string, images: ImagePart[] = [], opts?: { interrupt?: boolean }): Promise<void> {
    // The stop is over once the user writes again: a command still running from before may end a later wait.
    this.jobsAtStop = new WeakSet();
    if (this.running) {
      this.pending.push({ id: newId('q'), text, images: images.map(img => ({ ...img, id: this.allocImageId() })), at: Date.now() });
      this.emitQueue();
      if (opts?.interrupt) this.interruptForSteer();
      return this.running;
    }
    return this.startTurn(text, images);
  }

  steerQueued(id?: string): boolean {
    return promoteSteerQueued(this.running, this.pending, id, () => this.emitQueue(), () => this.interruptForSteer());
  }

  editQueued(id: string, text: string): boolean {
    return editQueuedText(this.pending, id, text, () => this.emitQueue());
  }

  private steerInterrupt = false;

  private interruptForSteer(): void {
    this.steerInterrupt = true;
    this.compactAsked?.resolve(false);
    this.compactAsked = null;
    this.controller?.abort();
    this.compactionController?.abort();
    if (this.draft && this.draft.body === undefined) this.dropDraft();
    for (const c of this.children) c.abort();
    for (const t of this.tasks.values()) t.controller.abort();
    for (const [id, d] of this.permissionWaits) {
      d.resolve('deny');
      this.permissionWaits.delete(id);
    }
    for (const [id, d] of this.questionWaits) {
      d.resolve(null);
      this.questionWaits.delete(id);
    }
    for (const [id, d] of this.planWaits) {
      d.resolve({ approved: false, feedback: 'Interrupted by user steer.' });
      this.planWaits.delete(id);
    }
  }

  /**
   * The user's retry after a turn that failed (a key fixed, another model picked, a service back up): the work goes on
   * from where the failure left it, with a note. Their message is already in the history, so it is not sent again.
   */
  retry(): Promise<void> | undefined {
    if (this.running) return undefined;
    this.jobsAtStop = new WeakSet();
    return this.startTurn('The last request failed before an answer came. Carry on from where you stopped.', [], 'harness');
  }

  private startTurn(text: string, images: ImagePart[], origin: 'user' | 'harness' = 'user', read?: PendingInput[]): Promise<void> {
    this.running = this.runTurn(text, images, origin, read)
      .finally(() => {
        this.running = null;
      })
      .then((reason) => this.afterTurn(reason));
    return this.running;
  }

  /** After a turn: a compaction asked for during it that its steps did not reach, then what waits and wakes. */
  protected afterTurn(reason: TurnEndReason): Promise<void> | undefined {
    const asked = this.compactAsked;
    if (this.disposed) return;
    if (!asked) return this.switchHeld(reason) ?? this.carryOver(reason) ?? this.wake();
    this.compactAsked = null;
    const run = this.compactNow('manual');
    run.then((ok) => asked.resolve(ok), () => asked.resolve(false));
    this.running = run
      .then(
        () => undefined,
        () => undefined,
      )
      .finally(() => {
        this.running = null;
      })
      .then(() => this.switchHeld(reason) ?? this.carryOver(reason) ?? this.wake());
    return this.running;
  }

  /**
   * Where the words of a request sit in the code, found before the first request. The opening steps of a task are
   * mostly these searches, with words from the task itself, so this saves requests instead of adding one.
   */
  private async lookAhead(text: string, signal: AbortSignal): Promise<string | null> {
    return (await warmLookAhead(this.meta.cwd, text, signal, this.files.recent(8)))?.value ?? null;
  }

  warmupDraft(text: string) {
    return warmDraft(this.deps.catalog, this.meta.cwd, this.model.ref, text, this.files.recent(8));
  }

  private taskHost(): SessionTaskHost {
    return this as unknown as SessionTaskHost;
  }

  async settled(): Promise<void> {
    return awaitSessionSettled(this.taskHost());
  }

  waitForJobs(until: number): void {
    this.jobWaitUntil = until;
    this.jobEndSignal?.();
  }

  private get wakesOnJobs(): boolean {
    return this.interactive || this.jobWaitUntil > Date.now();
  }

  private get canWakeFromJob(): boolean {
    return this.wakesOnJobs && ((this.role === 'main' && !this.parent) || this.jobWaitUntil > Date.now());
  }

  private dropSeenJobs(): void {
    this.backgroundDone = this.backgroundDone.filter((d) => !d.job || !this.jobs.get(d.job)?.seenEnd);
  }

  private takeBackgroundReports(): string {
    this.dropSeenJobs();
    const still = [...this.background.values(), ...this.tasks.values()].map((b) => b.description);
    return takeSessionBackgroundReports(this.backgroundDone, still);
  }

  private wake(): Promise<void> | undefined {
    this.dropSeenJobs();
    if (this.running || this.background.size || this.tasks.size || this.disposed || !this.backgroundDone.some((d) => d.wakes)) return undefined;
    const text = `${this.takeBackgroundReports()}\n\nCarry on with the work this was part of. If nothing is left to do, tell the user in a few lines what came of it.`;
    return this.startTurn(text, [], 'harness');
  }

  private reportBackground(callId: string, description: string, r: SubagentResult): void {
    const wakes = this.background.get(callId)?.wakes === true;
    this.background.delete(callId);
    if (this.disposed) return;
    this.backgroundDone.push({ callId, description, text: formatSubagentReportText(r), stopped: !!r.stopped, wakes: wakes && !r.stopped });
    this.emitBackground();
    if (!r.stopped) this.emit({ type: 'notice', level: 'info', text: `The background sub-agent "${description}" is done.`, key: 'The background sub-agent "{n}" is done.', arg: description });
    void this.wake();
  }

  private jobEnded(job: BackgroundJob): void {
    try {
      this.reportJobEnd(job);
    } finally {
      this.jobEndSignal?.();
    }
  }

  private reportJobEnd(job: BackgroundJob): void {
    if (this.disposed || job.killed || job.seenEnd || !this.canWakeFromJob) return;
    this.backgroundDone.push({ callId: job.id, description: job.id, text: formatJobEndWakeReport(job), stopped: false, wakes: !this.jobsAtStop.has(job), job: job.id });
    this.emit({ type: 'notice', level: 'info', text: `Background job ${job.id} ended.`, key: 'Background job {n} ended.', arg: job.id });
    void this.wake();
  }

  private startTask(call: ToolCallPart, o: { description: string; resume?: string; work: (bg: BackgroundWork) => Promise<ToolOutput> }): ToolOutput {
    return startSessionBackgroundTask(this.taskHost(), call, o);
  }

  private relay(callId: string): (e: AgentEvent) => void {
    return relaySubagentEvent((body) => this.emit(body), callId);
  }

  get queued(): QueuedInput[] {
    return listQueuedInputs(this.pending);
  }

  withdraw(id: string): { text: string; images: ImagePart[] } | undefined {
    return withdrawQueuedInput(this.pending, id, () => this.emitQueue());
  }

  private showPreparing(text: string, images: ImagePart[]): void {
    if (this.preparing) return;
    this.preparing = { text, images: images.length, ...(images.length && { attachments: images.map((img) => packQueuedImage(this.deps.store, () => this.allocImageId(), img)) }) };
    this.emit({ type: 'preparing', ...this.preparing });
  }

  private donePreparing(): void {
    if (!this.preparing) return;
    this.preparing = null;
    this.emit({ type: 'preparing', text: null });
  }

  private emitQueue(returned?: PendingInput[]): void {
    if (returned?.length) this.unread.push(...returned);
    try {
      this.saveQueue(this.unread);
    } catch (e) {
      debug('store', 'queued input not written', String(e));
    }
    this.emit({ type: 'queue', items: this.queued, ...(returned?.length ? { returned: returned.map(({ id, text, images }) => ({ id, text, images })) } : {}) });
  }

  private saveQueue(unread: readonly PendingInput[]): void {
    this.meta = saveSessionQueue(this.meta, this.deps.store, unread, this.pending, () => this.allocImageId());
  }

  unreadInputs(): ReturnedInput[] {
    return listUnreadInputs(this.unread);
  }

  acknowledgeInputs(ids: readonly string[]): void {
    const unread = this.unread.filter((p) => !ids.includes(p.id));
    if (unread.length === this.unread.length) return;
    this.saveQueue(unread);
    this.unread = unread;
  }

  takeUnread(): ReturnedInput[] {
    return takeSessionUnreadInputs(this.unread, (ids) => this.acknowledgeInputs(ids));
  }

  /**
   * Messages that came after the agent's last step: after a turn that ended on its own they start the next one;
   * after an interruption or an error they go back to the composer, to send again or drop.
   */
  private carryOver(reason: TurnEndReason): Promise<void> | undefined {
    const steering = this.steerInterrupt;
    this.steerInterrupt = false;
    if (!this.pending.length) return undefined;
    if ((reason === 'aborted' && !steering) || reason === 'error') {
      this.emitQueue(this.pending.splice(0));
      return undefined;
    }
    const left = this.pending.slice();
    for (const input of left) input.carried = true;
    this.jobsAtStop = new WeakSet();
    return this.startTurn(left.map((p) => p.text).join('\n\n'), left.flatMap((p) => p.images), 'user', left);
  }

  /**
   * The user's stop: the turn, every sub-agent (the ones in the background too) and every wait on the user end at
   * once. Nothing that was running starts a turn afterwards; what it reported comes with the next message.
   */
  abort(): void {
    this.steerInterrupt = false;
    if (this.parent) this.waitForJobs(0);
    for (const { callId } of this.childCalls.values()) this.stoppedCalls.add(callId);
    for (const d of this.backgroundDone) d.wakes = false;
    for (const b of this.background.values()) b.wakes = false;
    for (const job of this.jobs.list()) this.jobsAtStop.add(job);
    this.compactAsked?.resolve(false);
    this.compactAsked = null;
    if (this.compactionController && !this.controller) this.carryOver('aborted');
    // A stop reaches the shadow tester too, between turns as well: nothing it finds wakes the session after it.
    if (this.shadowRun && !this.shadowRun.placed.length) {
      this.shadowRun.stop();
      this.shadowRun = null;
    }
    this.controller?.abort();
    this.compactionController?.abort();
    // A summary still being written stops with the rest; a finished one is kept, so the mark does not hold the next
    // turn while it is written again.
    if (this.draft && this.draft.body === undefined) this.dropDraft();
    for (const c of this.children) c.abort();
    for (const t of this.tasks.values()) t.controller.abort();
    for (const [id, d] of this.permissionWaits) {
      d.resolve('deny');
      this.permissionWaits.delete(id);
    }
    for (const [id, d] of this.questionWaits) {
      d.resolve(null);
      this.questionWaits.delete(id);
    }
    for (const [id, d] of this.planWaits) {
      d.resolve({ approved: false, feedback: 'Interrupted.' });
      this.planWaits.delete(id);
    }
  }

  /** A front end has this session open: however it was loaded first, someone is there to answer and approve. */
  attend(): void {
    if (this.role === 'main' && !this.parent && !this.autonomous) this.interactive = true;
  }

  /**
   * Stops one sub-agent, at any depth, and leaves the rest running: the agent that started it hears that the user
   * stopped it and goes on. True when it was found.
   */
  stopChild(sessionId: string): boolean {
    for (const [c, { callId }] of this.childCalls) {
      if (c.id === sessionId) {
        this.stoppedCalls.add(callId);
        c.abort();
        return true;
      }
      if (c.stopChild(sessionId)) return true;
    }
    return false;
  }

  private takeNotes(): TextPart[] {
    const parts = this.notes.map((text) => ({ type: 'text' as const, text: `<harness-note>${text}</harness-note>`, synthetic: true }));
    this.notes = [];
    return parts;
  }

  private async runTurn(text: string, images: ImagePart[], origin: 'user' | 'harness', read: readonly PendingInput[] = []): Promise<TurnEndReason> {
    const turn = newId('t');
    this.turn = turn;
    this.controller = new AbortController();
    this.sidecarFactsAbort?.abort();
    this.sidecarFactsAbort = null;
    const signal = this.controller.signal;
    this.setStatus('running');
    this.emit({ type: 'turn.start', turn });
    this.turnStartedAt = Date.now();
    for (const text of this.startNotes.splice(0)) this.emit({ type: 'notice', level: 'warn', text });
    let reason: TurnEndReason = 'done';
    let error: string | undefined;
    let errorKind: string | undefined;
    let joiningFacts = false;
    let inputSaved = false;
    try {
      this.ensureHydrated();
      this.restoreAnchor?.();
      const hub = this.deps.mcp;
      const mcpWaiting = Boolean(this.pendingMcp && hub?.status().some((s) => s.state === 'connecting'));
      if (origin === 'user' && (text || images.length) && (mcpWaiting || !this.factsShown() || images.length > 0)) this.showPreparing(text, images);
      if (this.pendingMcp && hub) {
        const oldPrefix = this.estimatePrefix();
        if (hub.status().some(s => s.state === 'connecting')) await hub.ready();
        signal.throwIfAborted();
        this.rebuildTools(true);
        this.sinceAnchor += this.estimatePrefix() - oldPrefix;
      }
      if (this.exclusiveMcp && !this.bindings.length) throw new Error('Exclusive MCP server supplied no tools.');
      this.maybePrune();
      // A compaction before the message joins the conversation can take minutes: the message shows at once, and a
      // stop meanwhile hands it back (it used to be lost: in no history, no composer, no queue).
      const rawTextTokens =
        origin === 'user' || origin === 'harness'
          ? Math.max(this.calibrator.adjust(estimateTokens(text)), estimateInboundTokens(text))
          : 0;
      const incomingTokens =
        origin === 'user' || origin === 'harness'
          ? this.incomingEstimate(text, images, origin !== 'harness', rawTextTokens)
          : 0;
      const compacting = this.shouldCompact(incomingTokens);
      if (compacting && origin === 'user') this.showPreparing(text, images);
      if (compacting && !(await this.useDraft(incomingTokens))) await this.compactNow('auto', incomingTokens);
      signal.throwIfAborted();
      const untouchedBranchTitle = Boolean(
        this.meta.branchOf &&
          !this.meta.replaces?.length &&
          this.meta.title === this.meta.branchOf.title &&
          (this.inheritedBranchTitle || (this.meta.base !== undefined && this.messages.length <= this.meta.base.messages)),
      );
      if ((!this.meta.title || untouchedBranchTitle) && !this.meta.titleCustom && this.role === 'main' && origin === 'user') {
        const named = sessionTitle(text);
        if (named.title) this.setTitle(named.title, true);
        if (named.vague) this.vagueTitle = { title: named.title || this.meta.title, turn, hadGoal: Boolean(this.meta.goal?.objective) };
      }
      // The request is the user's own: an email or a page made from it should not repeat it word for word.
      if (this.role === 'main' && origin === 'user') keepPrivate(this.checkpoints, { asked: text });
      const lookingAhead =
        this.role === 'main' &&
        origin === 'user' &&
        process.env.FAVILLA_PREFETCH !== '0' &&
        (namesCode(text) || (isCodeProject(this.meta.cwd) && wantsCodeLocate(text)));
      if (lookingAhead) this.showPreparing(text, images);
      if (!this.factsShown()) void this.folderFacts().catch(() => {});
      const prefetched = lookingAhead ? await this.lookAhead(text, signal) : null;
      if (lookingAhead) signal.throwIfAborted();
      // Held-back tools a request plainly needs come loaded with it, as a note on the message, by what it makes: the
      // browser for something people look at, paint for artwork and for a page that persuades (not for every screen,
      // chart or button), film, watch and music for a film to be made (not for writing about one), music for a piece.
      // Read without what the request rules out ("no … web pages"), and a repair is not a request for a new look.
      // A game, a button or an animation is a look only where there is one or nothing yet: in a module of code without
      // an interface it is what the program models (a curling score, a board game's winner).
      const asked = withoutProhibitions(text);
      const fixing = asksToFix(asked);
      const making = asksToMake(asked);
      const uiRepo = hasInterface(this.meta.cwd);
      const nonCode = !isCodeProject(this.meta.cwd);
      const looked = !fixing && (namesInterface(asked) || (asksForInterface(asked) && (uiRepo || nonCode)));
      const restyle = asksForRedesign(asked);
      const prefetchedUi = prefetchedHasUiLead(prefetched);
      const wantsInterface =
        images.length > 0 ||
        prefetchedUi ||
        restyle ||
        namesInterface(asked) ||
        (asksForInterface(asked) && (uiRepo || nonCode)) ||
        mentionsInterface(asked, uiRepo);
      const videoText = aboutVideoText(asked);
      const moving = asksForFilm(asked) && making && !videoText && !fixing;
      const explicitArt = asksForArt(asked) && !(asksForFilm(asked) && videoText);
      const wantsFilm = moving || (asksForFilm(asked) && !videoText && !fixing && nonCode);
      const pictured = (explicitArt && !fixing) || (looked && asksForPage(asked)) || moving;
      const preloadPaint = (explicitArt && !fixing) || wantsFilm;
      const wantsMusic = moving || asksForMusic(asked);
      const wantsWatch =
        moving ||
        /\.(?:mp4|webm|mov|mkv|avi|m4v)\b/i.test(asked) ||
        /\b(?:watch|check|inspect|review)\b[^.!?\n]{0,30}\b(?:video|render|frames?|clip|film)\b|(?:看|检查|查看)[^，。！？\n]{0,12}(?:视频|短片|成片|掉帧|卡顿)/i.test(asked);
      // What extensions make of a message: tools of theirs to load with it here, and notes that come with it below.
      const extra =
        this.role === 'main' && origin === 'user'
          ? extensionMessage({ text, mode: this.meta.mode, config: this.config, called: (tool) => this.messages.some((m) => m.parts.some((p) => p.type === 'tool_call' && p.name === tool)), once: (key) => !this.noted.has(key) && !!this.noted.add(key) })
          : { load: [], notes: [] };
      if (this.defersTools() && origin === 'user') {
        let unlockedBeforeTurn = false;
        for (const mediaName of [
          ...(wantsFilm ? ['film'] : []),
          ...(wantsWatch ? ['watch'] : []),
          ...(wantsMusic ? ['music'] : []),
        ]) {
          if (this.mediaHidden(mediaName) && this.binding(mediaName)) {
            this.unlockedMedia.add(mediaName);
            unlockedBeforeTurn = true;
          }
        }
        if (unlockedBeforeTurn) this.appendVisibleSpecs();
        const needed = [
          ...new Set([
            ...(wantsInterface || pictured || this.system.includes('# Interfaces') ? ['browser'] : []),
            ...(preloadPaint ? ['paint'] : []),
            ...(wantsFilm ? ['film'] : []),
            ...(wantsWatch && !fixing ? ['watch'] : []),
            ...(wantsMusic && !fixing ? ['music'] : []),
            ...(asksAboutMail(asked) ? ['mail'] : []),
            ...extra.load,
          ]),
        ].filter((n) => !this.loadedTools.has(n) && this.binding(n));
        // Said as loaded: 17 of 38 load_tools calls in the evals loaded again what this note had just given (2026-11-06).
        if (needed.length) this.notes.push(`Loaded ${needed.join(', ')} (already active, do not call load_tools):\n\n${this.loadTools(needed).text}`);
      }
      // Something people will look at, or front-end files and screenshots: the design guide comes once, before Request 1,
      // instead of sitting in the static system prompt of every repository with a UI package. Art directions drawn at
      // random come only when making a new look where none exists or when asked for a redesign, before the plan note.
      if (this.role !== 'explore' && origin === 'user' && (wantsInterface || (looked && asksForPage(asked)))) this.noteInterfaces();
      if (this.role !== 'explore' && origin === 'user' && (preloadPaint || wantsFilm)) this.noteVisualArt();
      if (this.role === 'main' && origin === 'user' && !this.designNoted) {
        const fresh = !uiRepo && !this.system.includes('# Interfaces') && looked;
        if (fresh || restyle) {
          this.designNoted = true;
          // A page that persuades gets art directions; a screen people work in gets styles made for that.
          if ((restyle || asksToMake(text)) && process.env.FAVILLA_DIRECTIONS !== '0') {
            const dealt = asksForWorkScreen(text) ? dealAppStyles(`${this.id}:${text}`) : dealDirections(`${this.id}:${text}`);
            this.notes.push(dealt);
            // What was drawn is named for Favilla and the model: a page that shows the name has leaked it.
            keepPrivate(this.checkpoints, { names: [...dealt.matchAll(/^## (.+?)(?: \([^)]*\))?$/gm)].map((m) => m[1]) });
          }
        }
      }
      // A folder of code has no rules for documents and data in its system prompt: they come once, with a request for
      // a document, a sheet, a chart or a translation, or with the first such file read or written (below).
      if (this.role === 'main' && origin === 'user' && asksForDocuments(asked)) this.noteDocuments();
      if (this.role === 'main' && origin === 'user' && asksForWrittenDoc(asked)) this.noteWritingDocs();
      this.notes.push(...extra.notes);
      // The answer rules' examples are Chinese: under them DeepSeek wrote one English task's final report in ten in
      // Chinese, after notes in English all the way. The last answers of such sessions asked again with the message's
      // language named beside it: 0 of 36 in Chinese, 18 of 33 without (DeepSeek v4.1 flash, 2026-11-05).
      if (this.role === 'main' && origin === 'user') {
        const lang = languageOf(text);
        // Messages only: code and its comments keep the project's own language.
        // Text for other people keeps its readers' language, or a Chinese request for an English reply gets a Chinese one.
        if (lang) this.notes.push(`User language: ${lang}. Reply to the user in ${lang}; write outbound artifacts in their readers' language.`);
      }
      if (this.meta.mode === 'plan' && this.role === 'main' && origin === 'user') this.notes.push(fill(promptAsset('plan'), { ask: this.toolName('ask'), exit_plan: this.toolName('plan') }));
      if (prefetched) this.notes.push(prefetched);
      // Reports that came in while nothing ran and started no turn (what the user stopped): they come with this message.
      if (this.backgroundDone.length) {
        const report = this.takeBackgroundReports();
        if (report) this.notes.push(report);
      }
      // The folder's facts open the session's first message, and the next one whenever the history lacks them.
      if (!this.factsShown()) {
        joiningFacts = true;
        const facts = await this.folderFacts();
        // A session can be closed and its history removed before this first turn writes anything.
        if (this.disposed) signal.throwIfAborted();
        joiningFacts = false;
        this.notes.unshift(facts);
      }
      const registeredImages = images.length ? await this.registerUserImages(images, text) : [];
      if (!compacting && origin === 'user' && this.config.autoCompact !== false && this.active().length >= 2 && rawTextTokens > 0) {
        const pendingExtra = this.calibrator.adjust(
          this.notes.reduce((n, t) => n + estimateTokens(`<harness-note>${t}</harness-note>`), 0) +
            registeredImages.reduce((n, p) => n + estimatePartTokens(p), 0),
        );
        const usedBeforeFit = this.inboundUsedTokens(pendingExtra, rawTextTokens);
        const hardAvail = Math.max(256, this.safeInputCeiling() - usedBeforeFit);
        if (rawTextTokens > hardAvail) {
          const clipCeiling = Math.min(this.safeInputCeiling(), Math.floor(this.budget.compactAt * 0.8));
          const fitsUnclippedAfterCompact = rawTextTokens <= this.unclippedInboundMax();
          const lowClipRoom = clipCeiling - usedBeforeFit < Math.floor(this.budget.compactAt * 0.2);
          if (fitsUnclippedAfterCompact || lowClipRoom) {
            const fitIncoming = this.boundedInboundTokens(rawTextTokens + pendingExtra);
            if (!this.preparing) {
              this.showPreparing(text, registeredImages.filter(p => p.type === 'image'));
            }
            if (!(await this.useDraft(fitIncoming))) await this.compactNow('auto', fitIncoming);
            signal.throwIfAborted();
          }
        }
      }
      const noteParts = this.takeNotes();
      const extraPartTokens = this.calibrator.adjust(
        [...noteParts, ...registeredImages].reduce((n, p) => n + estimatePartTokens(p), 0),
      );
      const userBody: TextPart =
        origin === 'harness'
          ? { type: 'text', text: `<harness-note>${text}</harness-note>`, synthetic: true }
          : (() => {
              const fitted = this.fitInboundText(text, extraPartTokens, this.messages.length, rawTextTokens);
              return { type: 'text', text: fitted.text, ...(fitted.textBlob ? { textBlob: fitted.textBlob } : {}) };
            })();
      const userMsg: Message = {
        id: newId('m'),
        role: 'user',
        origin,
        parts: [...noteParts, userBody, ...registeredImages],
        time: Date.now(),
        turn,
      };
      if (origin === 'user') this.releaseBriefForUserInput(text);
      this.push(userMsg, read);
      inputSaved = true;
      if (origin === 'user') this.scratchDatabases.clear();
      this.donePreparing();
      this.toolsReady = new AbortController();
      this.pointTaken = this.checkpoints.begin(turn, this.toolsReady.signal, () => (this.coldRequest = new Deferred<boolean>()).promise)
        .catch((e) => debug('checkpoints', 'snapshot failed', String(e)));
      this.roundsSinceUser = 0;
      this.consecutiveErrorSteps = 0;
      this.goalAsked = false;
      this.planPresented = false;
      this.docStyleChecks.clear();
      this.turnAgents = 0;
      if (origin === 'user') {
        // A new request makes the last one's tests stale.
        if (this.shadowRun && this.shadowRun.turn !== turn && !this.shadowRun.placed.length) {
          this.shadowRun.stop();
          this.shadowRun = null;
        }
        if (fixing) await this.startShadowTests(text, signal);
      }
      reason = await this.loop(signal);
    } catch (e) {
      if (isAbortError(e) || signal.aborted) reason = 'aborted';
      else {
        reason = 'error';
        error = (e as Error).message;
        errorKind = e instanceof ProviderError ? e.kind : undefined;
        this.emit({ type: 'notice', level: 'error', text: error });
      }
    } finally {
      // Stopped or failed while it was being got ready: the message goes back to the composer, as an unread one does.
      this.donePreparing();
      if (!read.length && !inputSaved && origin === 'user' && !this.disposed) {
        const unsaved = { id: newId('q'), at: Date.now(), text, images };
        if (this.steerInterrupt) this.pending.unshift(unsaved);
        else this.emitQueue([unsaved]);
      }
      for (const input of read) delete input.carried;
      this.controller = null;
      this.lastEnd = reason;
      this.lastError = reason === 'error' ? (error ?? 'the turn ended in an error') : null;
      // Shadow tests leave before the folder's end of turn is taken: they were never the agent's change. A tester
      // still writing them for this turn goes on when they are to run later (deferred), and stops otherwise.
      if (this.shadowRun?.placed.length) {
        removeShadow(this.shadowRun.placed);
        this.shadowRun = null;
      } else if (this.shadowRun?.turn === turn && !this.shadowRun.deferred) {
        this.shadowRun.stop();
        this.shadowRun = null;
      }
      if (!this.disposed || !joiningFacts) {
        try {
          this.deps.store.saveUsage(this.meta, this.usage);
          await this.deps.store.flushIndexAsync();
        } catch (e) {
          debug('store', 'turn usage or index not written', String(e));
        }
      }
      const changed = this.checkpoints.files(turn);
      if (changed.length) this.emit({ type: 'checkpoint', turn, files: changed.map((f) => displayPath(this.meta.cwd, f)) });
      // A vague or image-only opening the user has not renamed gets refined once from signals this turn already produced.
      let shellTitleFallback: { expected: string } | null = null;
      if (this.vagueTitle?.turn === turn) {
        const vt = this.vagueTitle;
        this.vagueTitle = null;
        if (!this.meta.titleCustom && this.meta.title === vt.title) {
          const { readFiles, replyText } = this.turnSignals(turn);
          const objective = !vt.hadGoal ? this.meta.goal?.objective : undefined;
          const next = refineTurnTitle({
            current: vt.title,
            vague: true,
            objective,
            changedFiles: changed,
            readFiles,
            replyText,
          });
          if (next && next !== this.meta.title) this.setTitle(next, true);
          else if (!next) shellTitleFallback = { expected: vt.title };
        }
      }
      if (!this.disposed) this.noteLast(reason, changed.length);
      // The folder as the turn leaves it: what commands changed joins the turn's changes once it is taken.
      const taken = this.pointTaken;
      this.coldRequest?.resolve(false);
      this.coldRequest = undefined;
      this.toolsReady?.abort();
      this.toolsReady = undefined;
      this.pointTaken = null;
      if (taken)
        this.pointEnd = taken
          .then(() => this.checkpoints.end(turn))
          .then((seen) => {
            const all = this.checkpoints.files(turn);
            if (seen.length && all.length > changed.length) {
              this.emit({ type: 'checkpoint', turn, files: all.map((f) => displayPath(this.meta.cwd, f)) });
              if (!this.disposed && this.turn === turn && this.meta.last) this.noteLast(this.meta.last.end, all.length);
              if (shellTitleFallback && !this.disposed && !this.meta.titleCustom && this.meta.title === shellTitleFallback.expected) {
                const next = refineTurnTitle({ current: shellTitleFallback.expected, vague: true, changedFiles: all });
                if (next && next !== this.meta.title) this.setTitle(next, true);
              }
            }
          })
          .catch((e) => debug('checkpoints', 'snapshot failed', String(e)));
      this.turnStartedAt = null;
      this.runningTools.clear();
      this.clearSpeculation();
      this.setStatus('idle');
      this.closeBrowserWhenIdle();
      this.emit({ type: 'turn.end', turn, reason, error, errorKind });
      if (!this.disposed && origin === 'user' && reason === 'done') {
        this.recordTurnFactsWhenIdle(turn, text, changed.map((f) => displayPath(this.meta.cwd, f)));
      }
    }
    return reason;
  }

  private recordTurnFactsWhenIdle(turn: string, userText: string, changedFiles: string[]): void {
    const hardAnchors = extractTurnHardAnchors(userText);
    if (hardAnchors.length) this.sidecarFacts = mergeFactAnchors(this.sidecarFacts, hardAnchors);
    // Only borrow an idle local sidecar on interactive cloud sessions when no next turn is queued.
    if (!this.interactive || this.config.confine || this.busy || this.pending.length || this.role !== 'main') return;
    const sidecar = this.deps.catalog.localSidecarModel(this.model.provider);
    if (!sidecar) return;
    const provider = this.deps.catalog.provider(sidecar.provider);
    const lastAssistant = [...this.messages]
      .reverse()
      .find((m) => m.turn === turn && m.role === 'assistant' && m.parts.some((p) => p.type === 'text'));
    const assistantText = lastAssistant
      ? lastAssistant.parts.filter((p): p is TextPart => p.type === 'text').map((p) => p.text).join('\n')
      : '';
    if (!changedFiles.length && assistantText.length < 160) return;
    this.sidecarFactsAbort?.abort();
    const ac = new AbortController();
    this.sidecarFactsAbort = ac;
    void extractSidecarTurnFacts({
      model: sidecar,
      provider,
      sessionId: this.id,
      userText,
      assistantText,
      changedFiles,
      signal: ac.signal,
    })
      .then((items) => {
        if (!ac.signal.aborted && !this.disposed && items.length) {
          this.sidecarFacts = mergeFactAnchors(this.sidecarFacts, items);
        }
      })
      .catch(() => {})
      .finally(() => {
        if (this.sidecarFactsAbort === ac) this.sidecarFactsAbort = null;
      });
  }



  private async loop(signal: AbortSignal): Promise<TurnEndReason> {
    const maxSteps = this.maxStepsCap ?? (this.role === 'explore' ? 80 : (this.config.maxSteps ?? DEFAULTS.maxSteps));
    const webBudget = new WebBudget();
    let continuations = 0;
    // Replies kept after a dropped connection and asked to go on, in this turn (a relay that keeps dropping).
    let cutContinuations = 0;
    let repeats = 0;
    let textToolNudged = false;
    let emptyNudged = false;
    let stallNudged = false;
    let urlGroundNudged = false;
    let goalNudges = 0;
    let shadowChecked = false;
    let exportProbed = false;
    let htmlAssetsNudges = 0;
    let untestedDiffChecked = false;
    // The turn's latest answer, and whether the note Favilla added after it asked only for bookkeeping (marking the
    // criteria): then a reply that does just that needs no new answer.
    let answer: string | undefined;
    let bookkeepingNote = false;
    let planCarded = false;
    const note = (text: string, bookkeeping = false) => {
      this.push(this.harnessMessage(text));
      bookkeepingNote = bookkeeping;
    };
    /** What an answer goes through before the turn may end; true when it sent the model back to work. */
    const endChecks = async (text: string, canRetry: boolean): Promise<boolean> => {
      // Reports of background sub-agents that came in during the last step: read before the turn ends.
      if (this.backgroundDone.length && (this.role === 'main' || this.canWakeFromJob)) {
        const report = this.takeBackgroundReports();
        if (report) {
          note(`${report}\nTake it into account before you finish.`);
          return true;
        }
      }
      // Sub-agents, background tool tasks, or finite waking shell jobs still at work: this answer is a pause, and the
      // checks made for finished work wait for the turn their completion reports start.
      const wakingJobs = this.canWakeFromJob && this.jobs.list().some((j) => !j.persisted && !this.jobsAtStop.has(j) && !isLongLivedCommand(j.command));
      if ((this.background.size || this.tasks.size || wakingJobs) && !this.pending.length) return false;
      // Plan mode ends in something the user can approve. A plan written out as an answer gets the same card, with no
      // request to the model. With nobody to ask it is the answer: a plan run on its own ends with its plan.
      if (!planCarded && !this.planPresented && this.meta.mode === 'plan' && this.role === 'main' && !this.pending.length && looksLikePlan(text)) {
        planCarded = true;
        const verdict = await this.requestPlanApproval(text);
        // Stopped while the card waited: the user gave no verdict, so none goes into the history ("Their feedback:
        // Interrupted." read as the user's words).
        if (signal.aborted) return false;
        if (verdict?.approved) {
          this.setMode('build');
          note(`The user approved the plan in your last message. Plan mode is off: you can now edit files and run commands. Work through the plan.${verdict.feedback ? `\nUser notes: ${verdict.feedback}` : ''}`);
          return true;
        }
        if (verdict?.feedback) {
          note(`The user did not approve the plan yet. Stay in plan mode and revise it.\nTheir feedback: ${verdict.feedback}`);
          return true;
        }
      }
      // Shadow tests, once a turn: what another model wrote from the request alone runs on the change, and a failing
      // test sends the work back with what it printed. Nobody waits for the tester: when it is not done, its tests run
      // when it is, and a failure wakes the session (waiting cost a live run from 2 minutes to 17).
      if (this.shadowRun?.turn === this.turn && !shadowChecked && this.role === 'main' && !this.pending.length && this.checkpoints.files(this.turn).length) {
        shadowChecked = true;
        if (!this.shadowRun.done) {
          this.shadowRun.deferred = true;
          this.emit({ type: 'notice', level: 'info', text: 'The shadow tests are still being written: they run on the change when they are ready.', key: 'The shadow tests are still being written: they run on the change when they are ready.' });
        } else {
          const found = await this.checkShadowTests(signal);
          if (found) {
            note(found);
            return true;
          }
        }
      }
      if (!exportProbed && canRetry && this.role === 'main' && !this.pending.length && this.meta.mode !== 'plan') {
        const turnChanged = this.checkpoints.files(this.turn);
        if (turnChanged.length) {
          exportProbed = true;
          const confinedTmp = this.config.confine ? ensureDir(path.join(scratchDir(this.meta.cwd), 'tmp')) : undefined;
          const probeFinding = await runAdversarialExportProbe({
            cwd: this.meta.cwd,
            changedFiles: turnChanged,
            scratchPath: scratchDir(this.meta.cwd),
            childEnv: confinedTmp ? { TEMP: confinedTmp, TMP: confinedTmp, TMPDIR: confinedTmp } : undefined,
            signal,
          });
          if (probeFinding && !signal.aborted) {
            note(probeFinding);
            return true;
          }
        }
      }
      if (htmlAssetsNudges < 2 && canRetry && this.role === 'main' && !this.pending.length && this.meta.mode !== 'plan') {
        const brokenHtml = await findBrokenHtmlAssets(this.meta.cwd, this.checkpoints.files(this.turn));
        if (brokenHtml.length) {
          htmlAssetsNudges++;
          const detail = brokenHtml.map((b) => `${b.htmlFile} -> ${b.missing.join(', ')}`).join('; ');
          note(`Unresolved local HTML asset references (${detail}). Write the missing file(s) or fix the paths before finishing.`);
          return true;
        }
      }
      if (!untestedDiffChecked && canRetry && this.role === 'main' && !this.pending.length && this.meta.mode !== 'plan') {
        const gap = findUntestedTurnModules({ cwd: this.meta.cwd, turn: this.turn, turnFiles: this.checkpoints.files(this.turn), messages: this.messages, scratchPath: scratchDir(this.meta.cwd) });
        if (gap) {
          untestedDiffChecked = true;
          const names = gap.untestedFiles.slice(0, 4).map(f => displayPath(this.meta.cwd, f)).join(', ');
          note(`The latest changes to ${names} are not covered by the passing checks (last: ${oneLine(gap.lastVerifyCmd, 120)}). Run a check covering those changes before finishing.`);
          return true;
        }
      }
      // The maker's claims become verdicts only when a fresh reviewer judges the result itself.
      const g = this.meta.goal;
      const brief = this.brief;
      if (g?.by === 'brief' && brief && this.role === 'main' && !this.pending.length && !this.tasks.size && brief.reviews < BRIEF_REVIEWS) {
        const n = ++brief.reviews;
        const last = n === BRIEF_REVIEWS;
        // Paths only: the files' contents before and after are not needed to name them.
        const changed = [...new Set(this.checkpoints.turns().flatMap((t) => this.checkpoints.files(t).map((f) => displayPath(this.meta.cwd, f))))];
        this.emit({ type: 'notice', level: 'info', text: `A reviewer checks the result against the brief (${n} of ${BRIEF_REVIEWS}).`, key: 'A reviewer checks the result against the brief ({n} of 2).', arg: String(n) });
        try {
          const r = await this.runSubagent({ description: `Review the result (${n} of ${BRIEF_REVIEWS})`, prompt: reviewPrompt(brief.request, brief.text, g, changed, scratchDir(this.meta.cwd)), agent: 'explore', purpose: 'brief-review' }, `brief-review-${Date.now()}`, signal);
          // The user can replace the goal in settings while the reviewer is at work.
          if (!r.error && !signal.aborted && this.meta.goal === g) {
            const { verdicts, gaps } = parseReview(r.text);
            const judged = structuredClone(g);
            judged.criteria.forEach((c, i) => {
              const v = verdicts.get(i + 1);
              if (!v) return;
              c.done = v.pass;
              c.proved = v.pass;
              c.claimed = false;
              c.evidence = v.why;
            });
            const failing = judged.criteria.map((c, i) => ({ c, n: i + 1 })).filter(({ c }) => !c.done);
            if (!failing.length || last) judged.by = 'model';
            judged.updated = Date.now();
            this.setGoal(judged);
            if (failing.length) {
              note(`A reviewer who has not seen your work checked it on the result itself (review ${n} of ${BRIEF_REVIEWS}). Not met:\n${failing.map(({ c, n }) => `${n}. ${c.text} | ${c.evidence ?? 'no verdict'}`).join('\n')}${gaps ? `\n\nThe biggest gaps:\n${gaps}` : ''}\n\n${last ? 'That was the last review. Close what you can, then report and say plainly what is still not met.' : 'Close them, then finish: the review runs again.'}`);
              return true;
            }
          }
        } finally {
          // Even a last review that could not give a verdict ends the brief's hold on the goal.
          if (last && this.meta.goal === g) this.releaseBriefGoal();
        }
      }
      // A turn of work that ends asking leave to go on, or announcing its next step: one word to go on, so the user is not
      // left to send "继续". A question that is the user's to answer comes back as one line and ends the turn.
      const tail = text.slice(-400);
      const yieldingForJob =
        this.wakesOnJobs &&
        this.jobs.list().some((j) => !this.jobsAtStop.has(j)) &&
        !ASKS_TO_GO_ON.test(tail) &&
        /\bjob_\d+\b|后台|唤醒|\bbackground\b|\bwak(?:e|ing|en)\b/i.test(tail);
      const open = openCriteria(this.meta.goal);
      const hasCompletedGoal = !!this.meta.goal && this.meta.goal.criteria.length > 0 && open.length === 0;
      const mutatedInTurn = (this.checkpoints?.files(this.turn)?.length ?? 0) > 0;
      if (
        !stallNudged &&
        canRetry &&
        !yieldingForJob &&
        this.role === 'main' &&
        !this.pending.length &&
        this.meta.mode !== 'plan' &&
        this.turnWorked() &&
        shouldNudgeToContinue({
          tail,
          userPrompt: this.turnUserText(),
          mutatedInTurn,
          hasOpenCriteria: open.length > 0,
          hasCompletedGoal,
          hasPreset: !!this.preset,
        })
      ) {
        stallNudged = true;
        note(
          'Do the next step yourself now instead of announcing or asking to continue. Stop only for user-only choices (taste, money, irreversible actions, missing user facts) and name them in one line.',
        );
        return true;
      }
      // On a run of its own, the agent's own open criteria still get a word. A brief's goal
      // has its reviews instead.
      if (open.length && canRetry && this.meta.goal?.by !== 'brief' && this.role === 'main' && !this.pending.length && this.autonomous && goalNudges < 2) {
        goalNudges++;
        note(
          `Open criteria:\n${open.map((c) => `${c.n}. ${c.text}`).join('\n')}\nFinish and mark met via ${this.toolName('goal')}, or explain in one line if unmeetable or superseded.`,
          true,
        );
        return true;
      }
      if (!urlGroundNudged && canRetry && this.role === 'main' && !this.pending.length && webBudget.webOnly()) {
        const unseen = unverifiedCitedUrls(text, this.messages, this.deps.store.blobs);
        if (unseen.length) {
          urlGroundNudged = true;
          note(`Your draft cites URL(s) that did not appear in any page or search result read in this session: ${unseen.join(', ')}. Replace them with URLs you actually read, or remove unverified links.`);
          return true;
        }
      }
      if (this.pending.length) {
        const p = this.pending.slice();
        for (const input of p) this.releaseBriefForUserInput(input.text);
        const qNotes = this.takeNotes();
        let runningExtra = this.calibrator.adjust(qNotes.reduce((n, part) => n + estimatePartTokens(part), 0));
        const queuedParts: Part[] = [...qNotes];
        const msgIndex = this.messages.length;
        for (const x of p) {
          const reg = x.images.length ? await this.registerUserImages(x.images, x.text, msgIndex, x.id) : [];
          runningExtra += this.calibrator.adjust(reg.reduce((n, part) => n + estimatePartTokens(part), 0));
          const fitted = this.fitInboundText(x.text, runningExtra, msgIndex);
          const textPart: TextPart = { type: 'text', queueId: x.id, text: fitted.text, ...(fitted.textBlob ? { textBlob: fitted.textBlob } : {}) };
          runningExtra += this.calibrator.adjust(estimatePartTokens(textPart));
          queuedParts.push(textPart, ...reg);
        }
        signal.throwIfAborted();
        this.push({
          id: newId('m'),
          role: 'user',
          origin: 'user',
          parts: queuedParts,
          time: Date.now(),
          turn: this.turn,
        }, p);
        this.roundsSinceUser = 0;
        this.consecutiveErrorSteps = 0;
        bookkeepingNote = false;
        return true;
      }
      return false;
    };
    for (let step = 0; ; step++) {
      if (signal.aborted) return 'aborted';
      if (step >= maxSteps) {
        this.emit({ type: 'notice', level: 'warn', text: `Stopped after ${maxSteps} steps.` });
        return 'max_steps';
      }
      this.maybePrune();
      this.maybeDraft();
      // A compaction asked for by hand during the turn runs here, between steps, where every call has its result.
      // On the first step of a user turn (`roundsSinceUser === 0`), let the model read the new message once before
      // mid-turn auto-compaction unless the prompt already crosses `hardLimit`.
      const asked = this.compactAsked;
      const hardLimit = this.budget.window - this.budget.outputReserve;
      if (asked) {
        this.compactAsked = null;
        asked.resolve(await this.compactNow('manual'));
      } else if ((this.roundsSinceUser > 0 || this.contextTokens > hardLimit) && this.shouldCompact() && !(await this.useDraft())) await this.compactNow('auto');

      const askedBookkeeping = bookkeepingNote;
      if (step > 0) this.maybeNoteSoftDeadline();
      bookkeepingNote = false;
      const synthesis = !this.pending.length && webBudget.final(maxSteps - step);
      if (synthesis) note(finalWebNote);
      let res: Awaited<ReturnType<Session['callModel']>>;
      this.awaitingModel = true;
      try { res = await this.callModel(signal, synthesis); }
      finally {
        this.awaitingModel = false;
        if (this.pointUndo) await this.pointUndo;
      }
      this.steps++;
      if (res.repeating !== undefined) {
        // The looping reply was dropped whole: none of it reaches the history, and the model hears why.
        if (++repeats > 2) {
          this.emit({ type: 'notice', level: 'warn', text: 'Stopped: the model kept falling into repeating the same text.', key: 'Stopped: the model kept falling into repeating the same text.' });
          return 'error';
        }
        this.emit({ type: 'notice', level: 'warn', text: 'The model began repeating the same text over and over; that reply was stopped and dropped.', key: 'The model began repeating the same text over and over; that reply was stopped and dropped.' });
        this.push(this.harnessMessage(`Stopped and dropped repeating text (${JSON.stringify(oneLine(res.repeating, 80))}). Redo without repetition; use a short script for repetitive data.`));
        continue;
      }
      const calls = res.parts.filter((p): p is ToolCallPart => p.type === 'tool_call');
      this.reserveCallIds(calls);
      const assistant: Message = {
        id: res.messageId,
        role: 'assistant',
        parts: res.parts,
        time: Date.now(),
        provider: this.model.provider,
        model: this.model.id,
        usage: res.usage,
        stop: res.stop,
        ...(res.wait ? { wait: res.wait } : {}),
        refusal: res.refusal,
        turn: this.turn,
      };
      if (res.parts.length || res.stop === 'refusal') this.push(assistant);
      this.refreshUsage();

      if (res.stop === 'aborted') {
        if (calls.length) this.push(this.resultsMessage(calls.map((c) => this.cancelled(c, 'Interrupted by the user before it ran.')), []));
        return 'aborted';
      }
      if (res.stop === 'refusal') {
        this.emit({ type: 'notice', level: 'warn', text: `The model declined: ${res.refusal ?? 'no reason given'}` });
        return 'refusal';
      }
      if (res.stop === 'pause') continue;

      if (!calls.length) {
        const text = res.parts.filter((p) => p.type === 'text').map((p) => (p as TextPart).text).join('');
        if (res.stop === 'cut') {
          // A reply the connection cut is never the answer: it goes on, or the turn ends saying it was cut.
          if (cutContinuations < 4) {
            cutContinuations++;
            this.push(this.harnessMessage('The connection dropped while your reply was being written; what arrived is kept above. Continue exactly where it stopped, without repeating anything.' + relayPacingNote(this.meta.provider)));
            continue;
          }
          this.emit({ type: 'notice', level: 'error', text: 'The connection kept dropping in the middle of the reply; what arrived is kept above. Send a message to go on.', key: 'The connection kept dropping in the middle of the reply; what arrived is kept above. Send a message to go on.' });
          return 'error';
        }
        if (res.stop === 'max_tokens' && continuations < 2) {
          continuations++;
          this.push(this.harnessMessage('Your reply hit the output limit. Continue exactly where it stopped, without repeating anything.'));
          continue;
        }
        const frontier = ['claude', 'gpt', 'gemini'].includes(this.model.family);
        if (!textToolNudged && !frontier && /<tool_call>|<function=|"(name|tool)"\s*:\s*"[A-Za-z_]+"\s*,\s*"(arguments|parameters|input)"/.test(text)) {
          textToolNudged = true;
          this.push(this.harnessMessage('Your last message contains a tool call written as text, so it did not run. Call tools through the tool-calling interface.'));
          continue;
        }
        if (!text.trim() && !emptyNudged) {
          emptyNudged = true;
          this.push(this.harnessMessage('Your last response was empty. Continue the task: call a tool, or give your final answer.'));
          continue;
        }
        answer = text;
        if (await endChecks(text, step + 1 < maxSteps)) continue;
        return 'done';
      }

      if (synthesis) {
        this.push(this.resultsMessage(calls.map(c => this.cancelled(c, finalWebNote)), []));
        return 'max_steps';
      }
      const results = await this.executeTools(calls, signal, res.stop === 'max_tokens' ? 'limit' : res.stop === 'cut' ? 'connection' : false);
      const incoming = this.resultsMessage([], []);
      const history = [...this.messages, incoming];
      for (const result of results) {
        shapeIncomingResult(result, history, this.activeStart, this.deps.store.blobs);
        incoming.parts.push(result);
      }
      if (res.stop === 'cut') {
        const pacing = relayPacingNote(this.meta.provider).trim();
        if (pacing && !this.notes.includes(pacing)) this.notes.push(pacing);
      }
      const extras: Part[] = [...this.takeNotes()];
      if (this.backgroundDone.length) {
        const report = this.takeBackgroundReports();
        if (report) extras.push({ type: 'text', text: report, synthetic: true });
      }
      // Interrupted: the model will not see this step's results, so waiting messages go back to the user instead.
      const read = signal.aborted ? [] : this.pending.slice();
      let midExtra = this.calibrator.adjust(
        [...results, ...extras].reduce((n, part) => n + estimatePartTokens(part), 0),
      );
      const midMsgIndex = this.messages.length;
      const beforeQueue = extras.length;
      for (const p of read) {
        this.releaseBriefForUserInput(p.text);
        // Read as the user means it: a question on the way is answered and the work goes on, but "tell me first" waits,
        // since the user wants the plan before the change, and a stop keeps what is done (measured: told only to go on,
        // the agent explained and carried on editing; told "先别改代码", it undid its edits).
        const reg = p.images.length ? await this.registerUserImages(p.images, p.text, midMsgIndex, p.id) : [];
        midExtra += this.calibrator.adjust(reg.reduce((n, part) => n + estimatePartTokens(part), 0)) + 90;
        const fitted = this.fitInboundText(p.text, midExtra, midMsgIndex);
        const notePart: TextPart = {
          type: 'text',
          text: `User message sent mid-turn (answer quick questions and continue; follow plan changes; if asked to stop/wait/explain first, pause without reverting completed edits and report status):\n${fitted.text}`,
          synthetic: true,
          said: fitted.text,
          queueId: p.id,
          ...(fitted.textBlob ? { saidBlob: fitted.textBlob } : {}),
        };
        midExtra += this.calibrator.adjust(estimatePartTokens(notePart));
        extras.push(notePart, ...reg);
      }
      // Normalizing a large attachment can yield to Stop after the tools have finished.
      if (signal.aborted && read.length) {
        this.push(this.resultsMessage(results, extras.slice(0, beforeQueue)));
        return 'aborted';
      }
      const budgetNote = webBudget.observe(!read.length && this.search === 'client' && calls.every(c => this.bindings.find(b => b.spec.name === c.name)?.def.kind === 'web'), results, maxSteps - step - 1);
      if (budgetNote) extras.push(...this.harnessMessage(budgetNote).parts);
      extras.push(...this.reminders(results, calls));
      this.push(this.resultsMessage(results, extras), read);
      if (read.length) {
        this.roundsSinceUser = 0;
        this.consecutiveErrorSteps = 0;
      }
      if (signal.aborted) return 'aborted';
      if (this.looping()) {
        this.emit({ type: 'notice', level: 'warn', text: 'Stopped: the agent kept repeating the same action.' });
        return 'error';
      }
      // Asked at the end of the turn only to mark criteria or save a lesson, and the model did just that without a
      // word: its answer from before the note stands, so the remaining checks run on it instead of asking again.
      const said = res.parts.some((p) => p.type === 'text' && p.text.trim());
      if (askedBookkeeping && answer !== undefined && !said && !read.length && calls.every((c) => this.bookkeeping(c)) && results.every((r) => !r.isError)) {
        if (await endChecks(answer, step + 1 < maxSteps)) continue;
        return 'done';
      }
    }
  }

  /** Whether the agent called any tool in the current turn. */
  private turnWorked(): boolean {
    if (this.turn) {
      return this.messages.some((m) => m.turn === this.turn && m.role === 'assistant' && m.parts.some((p) => p.type === 'tool_call'));
    }
    let from = this.messages.length - 1;
    while (from > 0 && !(this.messages[from].role === 'user' && this.messages[from].origin === 'user')) from--;
    return this.messages.slice(from).some((m) => m.role === 'assistant' && m.parts.some((p) => p.type === 'tool_call'));
  }

  /** What the user wrote in this turn. */
  private turnUserText(): string {
    const users = this.messages.filter((m) => m.origin === 'user' && m.role === 'user');
    const turn = this.turn && users.some((m) => m.turn === this.turn) ? this.turn : users.at(-1)?.turn;
    const scope = turn
      ? this.messages.filter((m) => m.turn === turn && m.role === 'user')
      : users.length
        ? this.messages.slice(this.messages.lastIndexOf(users.at(-1)!)).filter((m) => m.role === 'user')
        : [];
    return scope
      .flatMap((m) =>
        m.parts.flatMap((p) =>
          p.type !== 'text'
            ? []
            : m.origin === 'user' && !p.synthetic
              ? [fullText(p, this.deps.store.blobs)]
              : m.origin === 'tool' && p.queueId && p.said
                ? [p.said]
                : [],
        ),
      )
      .join('\n');
  }

  private languageServers(): LanguageServers | null {
    if (this.config.languageServers === false) return null;
    return (this.lsp ??= new LanguageServers(this.meta.cwd));
  }

  private postcheckHost(): SessionPostcheckHost {
    return this as unknown as SessionPostcheckHost;
  }

  private filesOf(input: any): string[] {
    return extractToolFiles(this.meta.cwd, input);
  }

  private typeCheck(kind: string, input: any, content: string, preErrors?: Map<string, Set<string>>): Promise<string> {
    return collectPostEditTypeDiagnostics(this.postcheckHost(), kind, input, content, preErrors);
  }


  /** Headless tools (including paint) cannot inherit a window or attach to an interactive browser profile. */
  private get browserSettings(): NonNullable<FavillaConfig['browser']> {
    return this.interactive && !this.config.confine ? this.config.browser ?? {} : {};
  }

  /** The session's browser, started on first use and closed with the session. */
  private browser(): BrowserSession | null {
    const b = this.browserSettings;
    // Settings changed since this session's browser started (keep logins turned on, a window asked for, another
    // browser or proxy): the next browser call starts one the new way instead of keeping the old.
    const mode = JSON.stringify([!!b.visible, !!b.keepLogins, b.use ?? 'favilla', this.config.browserPath ?? '', this.config.proxy ?? '']);
    this.browserUsedAt = Date.now();
    if (this.browserSession && this.browserMode === mode) return this.browserSession;
    this.browserSession?.close();
    this.browserSession = null;
    this.browserMode = mode;
    // The user's own Edge or Chrome, as they have it open: attached to, never started.
    const attachDir = b.use === 'edge' || b.use === 'chrome' ? userBrowserDir(b.use) : undefined;
    const exe = findBrowser(this.config.browserPath);
    if (!exe && !attachDir) return null;
    return (this.browserSession = new BrowserSession(exe ?? '', this.config.proxy ?? envProxy() ?? false, {
      visible: !!b.visible,
      // Favilla's own profile, never the user's: signing in there once is remembered for later sessions.
      profileDir: b.keepLogins || b.visible ? appPath('browser-profile') : undefined,
      downloadDir: path.join(this.dataDir, 'downloads'),
      attachDir,
    }));
  }

  /**
   * Close the agent's own headless browser once it has gone unused for a while between turns. A window on screen
   * (the user may be looking at it) and the user's own Edge or Chrome (only tabs of ours are in it) are left alone.
   */
  private closeBrowserWhenIdle(): void {
    clearTimeout(this.browserIdle);
    const b = this.browserSettings;
    if (!this.browserSession || b.visible || b.use === 'edge' || b.use === 'chrome') return;
    const wait = Math.max(1000, this.browserUsedAt + BROWSER_IDLE_MS - Date.now());
    this.browserIdle = setTimeout(() => {
      if (this.status !== 'idle' || !this.browserSession) return;
      if (Date.now() - this.browserUsedAt < BROWSER_IDLE_MS) return this.closeBrowserWhenIdle();
      this.browserSession.close();
      this.browserSession = null;
      debug('browser', 'closed an idle headless browser', this.id);
    }, wait);
    this.browserIdle.unref?.();
  }


  private harnessMessage(text: string): Message {
    return { id: newId('m'), role: 'user', origin: 'harness', parts: [{ type: 'text', text: `<harness-note>${text}</harness-note>`, synthetic: true }], time: Date.now(), turn: this.turn };
  }

  private resultsMessage(results: ToolResultPart[], extras: Part[]): Message {
    return { id: newId('m'), role: 'user', origin: 'tool', parts: [...results, ...extras], time: Date.now(), turn: this.turn };
  }

  /** A provider may reuse an id, even within one reply. Keep the first and give every other call its own result key. */
  private reserveCallIds(calls: ToolCallPart[]): void {
    if (!calls.length) return;
    const used = this.callIds ??= new Set(this.messages.flatMap((m) => m.parts.flatMap((p) => p.type === 'tool_call' ? [p.id] : [])));
    const incoming = new Set(calls.map((c) => c.id));
    for (const call of calls) {
      if (used.has(call.id)) {
        do { call.id = newId('call_'); } while (used.has(call.id) || incoming.has(call.id));
        // The provider's item still names the original call id. A rewritten call must be sent as a fresh item.
        if (call.meta?.itemId) delete call.meta.itemId;
      }
      used.add(call.id);
    }
  }

  private cancelled(call: Pick<ToolCallPart, 'id' | 'name'>, why: string): ToolResultPart {
    return { type: 'tool_result', callId: call.id, name: call.name, content: why, isError: true };
  }

  // ── model calls ──────────────────────────────────────────────────────────

  protected providerCall(messages: Message[], signal: AbortSignal, overrides: Partial<ProviderCall> = {}): ProviderCall {
    const provider = this.deps.catalog.provider(this.model.provider);
    // Every call answered and every result beside its call, in what is sent (see pairToolCalls).
    const paired = pairToolCalls(messages);
    const outgoing = paired.messages.map(sendable);
    const configured = provider.settings.models?.[this.model.id]?.maxOutput;
    const msgTok = outgoing.reduce((n, m) => n + estimateMessageTokens(m), 0);
    const baseEst =
      overrides.system !== undefined
        ? estimateTokens(overrides.system) + this.calibrator.adjust(msgTok)
        : this.estimatePrefix() + this.calibrator.adjust(msgTok);
    const liveEst =
      overrides.system === undefined && messages.length >= this.active().length
        ? this.contextTokens + (messages.length > this.active().length ? this.calibrator.adjust(estimateMessageTokens(outgoing.at(-1)!)) : 0)
        : 0;
    const last = outgoing.at(-1);
    // A newly pasted table has no provider usage yet. Count its punctuation and digits the
    // same way as the inbound fitter before offering the rest of the window for the reply.
    const pasteMargin = last?.origin === 'user' ? last.parts.reduce((n, p) => n + (p.type === 'text'
      ? Math.max(0, estimateInboundTokens(p.text) - this.calibrator.adjust(estimatePartTokens(p))) : 0), 0) : 0;
    const estInput = Math.max(baseEst, liveEst) + pasteMargin;
    const unanchoredMargin = overrides.system === undefined ? Math.ceil(this.calibrator.adjust(this.sinceAnchor) * 0.25) : 0;
    const safety = Math.max(1024, Math.floor(this.budget.window * 0.02)) + unanchoredMargin;
    const remaining = this.budget.window - estInput;
    if (remaining < 1) throw new ProviderError('context_overflow', 'The estimated input fills the context window.');
    const room = Math.max(1, Math.floor(remaining - safety));
    const maxOutputTokens = overrides.maxOutputTokens !== undefined || configured !== undefined || room < this.model.maxOutput
      ? Math.min(overrides.maxOutputTokens ?? Infinity, configured ?? Infinity, this.model.maxOutput, room)
      : undefined;
    const baseCall: ProviderCall = {
      model: this.model,
      provider,
      system: this.system,
      tools: this.callToolSpecs(),
      hostedSearch: this.search === 'hosted',
      // Copy sites left out of the hosted search too, until the provider says it does not take the filter.
      ...(this.search === 'hosted' && !this.searchFilterRefused ? { hostedSearchBlocked: COPY_SITES } : {}),
      messages: outgoing,
      // The level the user set, on every request: a level changed mid-turn costs the whole prompt cache, and the
      // user sets it by hand when a job needs more.
      effort: this.meta.effort,
      sessionId: this.id,
      cacheKey: this.cacheGroup,
      turnId: this.turn || this.id,
      signal,
      ...overrides,
      maxOutputTokens,
      turnStart: paired.at(overrides.turnStart ?? this.turnStartIndex()),
    };
    const maxAllowed = Math.min(this.model.maxOutput, room);
    const ext = extensionPrepareCall({
      role: this.role,
      sessionId: this.id,
      model: this.model,
      providerApi: provider.api,
      providerBaseUrl: provider.baseUrl,
      hasPersonaOrPreset: Boolean(this.meta.persona || this.meta.userPersona || this.preset),
      userName: this.meta.userPersona?.name,
      charName: this.meta.persona?.name,
      config: this.config,
      system: baseCall.system,
      messages: baseCall.messages,
      maxOutputTokens: baseCall.maxOutputTokens,
      maxAllowedOutputTokens: maxAllowed,
      options: baseCall.options,
    });
    if (ext.system !== undefined) baseCall.system = ext.system;
    if (ext.messages !== undefined) baseCall.messages = ext.messages;
    if (ext.turnStartDelta) {
      baseCall.turnStart = Math.max(0, Math.min(baseCall.messages.length, baseCall.turnStart + ext.turnStartDelta));
    }
    if (ext.options !== undefined) baseCall.options = ext.options;
    if (ext.maxOutputTokens !== undefined && Number.isFinite(ext.maxOutputTokens) && ext.maxOutputTokens > 0) {
      baseCall.maxOutputTokens = Math.min(Math.floor(ext.maxOutputTokens), maxAllowed);
    }
    return baseCall;
  }

  /** One model request with streaming, retries, stall detection and overflow recovery. */
  fileSaved(file: string, at: number): void {
    this.checkpoints.editorWrite(file);
    this.meta = { ...this.meta, savedFiles: { ...this.meta.savedFiles, [file]: at } };
    this.deps.store.saveMeta(this.meta);
  }

  private async callModel(signal: AbortSignal, synthesis: boolean): Promise<StreamCallResult> {
    return streamModelCall(this as unknown as SessionStreamHost, signal, synthesis);
  }

  // ── tools ────────────────────────────────────────────────────────────────


  private isClosedToolPart(p: Part): p is ToolCallPart {
    return p.type === 'tool_call' && !p.cut && !p.parseError && typeof p.raw === 'string' && isCompleteJsonObject(p.raw);
  }

  private isClosedReadOnlyToolPart(p: Part): p is ToolCallPart {
    return this.isClosedToolPart(p) && !!this.binding(p.name)?.def.readOnly;
  }

  readonly speculativeStats = { started: 0, hits: 0, savedMs: 0 };
  private speculation?: SpeculativeBatch;
  private earlyToolErrors = new WeakMap<ToolCallPart, string>();
  private clearSpeculation() {
    this.speculation?.dispose();
    this.speculation = undefined;
  }

  private prefetchTool(spec: SpeculativeBatch, id: string, name: string, raw: string) {
    const b = this.binding(name);
    if (!b || !speculativeBinding(b)) return;
    try {
      const parsed = parseToolArgs(raw);
      if (parsed.error || parsed.cut) return;
      const input = b.normalize(parsed.value);
      if (!isObject(input)) return;
      const cwd = this.meta.cwd;
      if (outsideArgs(input, cwd, cwd, [], false, b.def.kind) || localPathVerdicts(b.def.kind, input, { cwd, workspace: cwd }).length) return;
      const ctx = this.toolContext({ type: 'tool_call', id, name, input: parsed.value }, spec.signal);
      if (b.def.kind === 'read') ctx.outputChars = this.budget.readChars;
      spec.start(id, name, b, input, ctx);
    } catch (e) {
      debug('prefetch', 'skipped tool', String(e));
    }
  }

  private async executeTools(calls: ToolCallPart[], signal: AbortSignal, truncated: 'limit' | 'connection' | false): Promise<ToolResultPart[]> {
    const release = calls.length > 1 && calls.some(c => this.changesFiles(c)) ? this.files.deferDeltaRetries() : undefined;
    try { return await this.executeToolGroups(calls, signal, truncated); }
    finally { release?.(); this.clearSpeculation(); }
  }

  private async executeToolGroups(calls: ToolCallPart[], signal: AbortSignal, truncated: 'limit' | 'connection' | false): Promise<ToolResultPart[]> {
    // A still-cold folder uses file-tool captures for this turn. Never attach its late tree to an earlier point.
    this.toolsReady?.abort();
    this.coldRequest?.resolve(true);
    if (this.pointTaken) await this.pointTaken;
    const results: ToolResultPart[] = new Array(calls.length);
    let i = 0;
    while (i < calls.length) {
      if (signal.aborted) {
        for (let k = i; k < calls.length; k++) results[k] = this.cancelled(calls[k], 'Interrupted by the user before it ran.');
        break;
      }
      if (i > 0 && this.pending.length > 0 && calls.slice(i).some((c) => !this.binding(c.name)?.def.readOnly && !this.bookkeeping(c))) {
        for (let k = i; k < calls.length; k++) {
          results[k] = {
            type: 'tool_result',
            callId: calls[k].id,
            name: calls[k].name,
            content: 'Deferred so you can read the user’s new mid-turn message before running further changes or commands.',
          };
        }
        break;
      }
      if (this.parallelSafe(calls[i])) {
        let j = i;
        // One check to a batch: two test runs at once would compete for the same ports, caches and cores. Four
        // sub-agents, like the background limit: past that they queue on the provider and only cost more.
        let checks = 0;
        let agents = 0;
        const full = (c: ToolCallPart) => {
          const kind = this.binding(c.name)?.def.kind;
          return (kind === 'check' && checks++ > 0) || (kind === 'task' && agents++ >= 4);
        };
        while (j < calls.length && this.parallelSafe(calls[j]) && !full(calls[j])) j++;
        const batch = calls.slice(i, j);
        if (batch.some(c => !this.binding(c.name)?.def.readOnly || this.binding(c.name)?.def.kind === 'check')) this.clearSpeculation();
        const out = await Promise.all(batch.map((c) => this.runTool(c, signal, truncated)));
        out.forEach((r, k) => (results[i + k] = r));
        i = j;
      } else {
        this.clearSpeculation();
        // Several changes in one reply: type errors are read once, after the last, when the files are as meant.
        results[i] = await this.runTool(calls[i], signal, truncated, this.changesFiles(calls[i]) && i + 1 < calls.length && this.changesFiles(calls[i + 1]));
        i++;
      }
    }
    return results;
  }

  /**
   * Calls that keep track of the work without doing any: ticking the goal's criteria, the plan, saved notes. A goal
   * call that sets a new objective or new criteria plans more work, so it is not one of them.
   */
  private bookkeeping(call: ToolCallPart): boolean {
    const kind = this.binding(call.name)?.def.kind;
    if (kind === 'todo') return true;
    if (kind !== 'goal') return false;
    const input = (call.input ?? {}) as { objective?: unknown; criteria?: unknown; clear?: unknown };
    return !input.objective && !(Array.isArray(input.criteria) && input.criteria.length) && !input.clear;
  }

  private changesFiles(call: ToolCallPart): boolean {
    return ['write', 'edit', 'patch'].includes(this.binding(call.name)?.def.kind ?? '');
  }

  /** Reads, searches, fetches and research sub-agents run concurrently; anything that changes state runs alone, in order. */
  private parallelSafe(call: ToolCallPart): boolean {
    const b = this.binding(call.name);
    if (!b || b.def.kind === 'ask' || b.def.kind === 'plan') return false;
    // The project's checks run its tests without touching the sources, so the final check and the review of the
    // change can run at the same time instead of one after the other.
    if (b.def.kind === 'check' || b.def === reviewTool) return true;
    if (b.def.kind === 'task') {
      // A general sub-agent beside others needs its files named: its claim keeps them off those. Without a list it
      // claims everything, and attempts merge into the working tree, so those run alone.
      try {
        const task = b.normalize((call.input ?? {}) as Record<string, unknown>) as { agent?: string; files?: string[] };
        return task.agent === 'explore' || (task.agent === 'general' && !!task.files?.length);
      } catch {
        return false;
      }
    }
    // A web tool may control the shared browser page; its explicit mutability wins over the kind.
    return b.def.readOnly;
  }

  private async runTool(call: ToolCallPart, signal: AbortSignal, truncated: 'limit' | 'connection' | false, moreChanges = false): Promise<ToolResultPart> {
    const started = Date.now();
    const b = this.binding(call.name);
    // A held-back tool called before it was loaded runs all the same; its full instructions come with its first result.
    const firstUse = !!b && this.defersTools() && deferred(b.spec.name) && !this.loadedTools.has(b.spec.name);
    if (firstUse) this.loadedTools.add(b.spec.name);
    let inputs: FileVersion[] = [];
    let input: any;
    // A new file whose writing the connection cut off: its complete lines, written (keptLines).
    let kept: { input: Record<string, unknown>; lines: number } | null = null;
    let ran = false;
    const finish = (r: Omit<ToolResultPart, 'type' | 'callId' | 'name'>, seen?: ToolEvidence, progress?: boolean): ToolResultPart => {
      const result: ToolResultPart = { type: 'tool_result', callId: call.id, name: call.name, durationMs: Date.now() - started, ...r };
      if (kept && !result.isError) result.content += `\nThe connection dropped while you were writing this file: its first ${kept.lines} complete lines are written, and nothing after them. Add the rest from line ${kept.lines + 1} with edits, about 150 lines per call.`;
      result.evidence = seen ?? observeOutcome(b?.def.kind ?? 'unknown', input ?? call.input ?? {}, result, this.meta.cwd, inputs);
      if (b?.def.kind === 'job' && !signal.aborted && result.evidence.failure?.kind === 'interrupted' && result.display?.kind === 'terminal' && result.display.exitCode === null) {
        delete result.evidence.failure;
      }
      const reads = this.files.shownBy(call.id);
      if (reads.length) result.evidence.reads = reads;
      if (b) this.trackOutcome(call, b, input ?? {}, result, progress);
      if (result.images?.length && !this.model.vision) {
        result.images = undefined;
        result.content += '\n(Images were omitted because this model cannot view them.)';
      }
      // Each picture gets a short name an answer can show it by (![the page on a phone](pic:3f9a2c1b7d4e)): the app
      // draws it there. The name is the start of its id in the blob store, where it goes now so the answer finds it.
      const names = (result.images ?? []).flatMap((img) => {
        if (!img.blob && img.data) img.blob = this.deps.store.blobs.put(Buffer.from(img.data, 'base64'), false);
        return img.blob ? [`pic:${img.blob.slice(0, 12)}`] : [];
      });
      if (names.length) result.content += `\n(${names.length > 1 ? 'Pictures' : 'Picture'} ${names.join(', ')})`;
      if (firstUse && b) {
        result.content += `\n\nThe full instructions of ${b.spec.name}, for your next calls:\n\n${this.toolInstructions([b.spec.name])}`;
        if (b.spec.name === 'paint' || b.spec.name === 'film') this.noteVisualArt();
      }
      if (ran) this.ranTools.add(result);
      this.runningTools.delete(call.id);
      this.emit({ type: 'tool.end', callId: call.id, result });
      return result;
    };
    let title = call.name;
    const earlyError = this.earlyToolErrors.get(call);
    if (earlyError !== undefined) this.earlyToolErrors.delete(call);
    try {
      if (!b && /^(?:agent|Task)$/i.test(call.name) && subagentPolicyOf(this.config) === 'off') {
        throw new ToolInputError('Sub-agents are turned off in Settings > Models. Finish this task directly.');
      }
      if (!b) throw new ToolInputError(`Unknown tool "${call.name}". Available tools: ${this.specs.map((s) => s.name).join(', ')}.`);
      if (earlyError !== undefined) {
        try {
          input = b.normalize(call.input ?? {});
          title = b.def.title(input, this.meta.cwd);
        } catch {}
        this.emit({ type: 'tool.start', callId: call.id, name: call.name, title, input: call.input ?? {} });
        return finish({ content: earlyError, isError: true });
      }
      const cutBy = truncated === 'connection' ? 'the connection dropping mid-reply' : 'the output limit';
      const lastMsg = this.messages.at(-1);
      const preambleChars =
        lastMsg?.role === 'assistant'
          ? lastMsg.parts.reduce((n, p) => n + (p.type === 'reasoning' || p.type === 'text' ? p.text.length : 0), 0)
          : 0;
      const partialPath = call.input?.path ?? call.input?.file_path;
      const existingTarget =
        typeof partialPath === 'string' &&
        !outsideArgs({ path: partialPath }, this.meta.cwd, this.meta.cwd) &&
        !sensitivePathReason(partialPath, this.meta.cwd) &&
        fs.existsSync(resolvePath(this.meta.cwd, partialPath));
      const longPreambleCut = truncated === 'limit' && preambleChars >= 8_000 && (call.raw?.length ?? 0) < 6_000;
      const cutRetryHint =
        b.def.kind === 'write' && existingTarget
          ? `${partialPath} already exists on disk — do not rewrite the whole file in one ${call.name} call. Apply your changes incrementally with ${this.toolName('edit')} or ${this.toolName('patch')} (~80–150 lines per call); your reasoning above is already in context, so emit the first focused edit directly.`
          : (b.def.kind === 'edit' || b.def.kind === 'patch') && (call.raw?.length ?? 0) >= 3_500
            ? `Split this ${Math.max(1, Math.round((call.raw?.length ?? 0) / 1024))} KB ${call.name} into 2–3 smaller ${call.name} calls (~80–120 lines per hunk), starting directly with the first hunk.`
            : longPreambleCut
              ? 'Your design above is already worked out — emit the complete tool call directly now without re-deriving from scratch.'
              : 'Send it again with less content per call (for new large files, create the first ~120–150 lines and add the rest with edits; for existing files, use focused edits).';
      if (call.parseError) {
        throw new ToolInputError(
          truncated
            ? `This tool call was cut off by ${cutBy}, so its arguments are incomplete. ${cutRetryHint}`
            : `${call.parseError}. Send the call again with valid JSON arguments.`,
        );
      }
      // A new file cut off while it was being written keeps its complete lines: the rest is added after them, where
      // the whole file was asked for again (and a relay that drops long replies dropped it again at the same length).
      kept = truncated && call.cut === 'string' && typeof partialPath === 'string' &&
        !outsideArgs({ path: partialPath }, this.meta.cwd, this.meta.cwd) && !sensitivePathReason(partialPath, this.meta.cwd)
        ? keptLines(b.def.kind, call, this.meta.cwd) : null;
      if (kept) call = { ...call, input: kept.input, cut: undefined };
      // Repair closed what arrived before the reply was cut. A read can use that; a write would store half a file.
      if (call.cut && !b.def.readOnly && (call.cut === 'string' || truncated)) {
        throw new ToolInputError(
          truncated
            ? `This tool call was cut off by ${cutBy}, so it did not run. ${cutRetryHint}`
            : 'This tool call ended in the middle of a value, so it did not run. Send it again in full.',
        );
      }
      input = b.normalize(call.input ?? {});
      title = b.def.title(input, this.meta.cwd);
    } catch (e) {
      this.emit({ type: 'tool.start', callId: call.id, name: call.name, title, input: call.input ?? {} });
      return finish({ content: e instanceof ToolInputError ? e.message : `Invalid arguments: ${(e as Error).message}`, isError: true });
    }
    this.emit({ type: 'tool.start', callId: call.id, name: call.name, title, input: call.input ?? {} });
    this.runningTools.set(call.id, { callId: call.id, name: call.name, title, input: call.input ?? {}, started });

    // Non-read tools touching a registered `.favilla/images/img-NN.*` (where no real file exists on disk) get a
    // crisp 1-line pointer to the session's read tool instead of failing with ENOENT or writing temp files.
    if (b.def.kind !== 'read' && b.spec.name !== 'recall') {
      const virtualRefs = findVirtualImageRefs(call.input ?? input, this.meta.cwd, (id) => !!this.lookupSessionImage(id, false));
      if (virtualRefs.length) {
        const hit = virtualRefs[0];
        return finish({
          content: `${hit.virtualPath} is a virtual session image snapshot, not a file on disk. Open it with ${this.readImageCallHint(hit.virtualPath, true)} instead of ${call.name}.`,
          isError: true,
        });
      }
    }

    const planning = this.meta.mode === 'plan' || this.parent?.meta.mode === 'plan';
    const exploring = this.role === 'explore';
    const refusal = 'Explore is read-only, so this change was blocked.';
    const inspectingPoint = b.spec.name === 'checkpoint' && (input.action === 'list' || input.action === 'diff');
    if ((planning || exploring) && !inspectingPoint && (['write', 'edit', 'patch'].includes(b.def.kind) || (b.def.kind === 'mcp' && !b.def.readOnly))) {
      if (exploring) return finish({ content: refusal, isError: true });
      return finish({ content: 'Plan mode is on, so files cannot be changed yet. Finish the plan and present it for approval first.', isError: true });
    }
    if ((planning || exploring) && b.def.kind === 'shell' && typeof input.command === 'string') {
      const change = changesProject(input.command);
      if (change && exploring) return finish({ content: refusal, isError: true });
      if (change) return finish({ content: `Plan mode is on, so this was not run: it ${change}. Tests, builds and commands that only look are fine; the rest waits for an approved plan.`, isError: true });
    }
    const policy = this.checkLocalPaths(b, input, call.name, title);
    const denied = policy instanceof Promise ? await policy : policy;
    if (denied) return finish({ content: denied, isError: true });
    const catastropheContext = {
      shell: guardShell(this.shell.kind),
      cwd: input.workdir ? resolvePath(this.meta.cwd, input.workdir) : this.meta.cwd,
      workspace: this.meta.cwd,
    };
    const effects = b.def.kind === 'shell' && typeof input.command === 'string' ? checkCatastrophe(input.command, catastropheContext) : null;
    const catastrophes = (effects?.risks ?? checkFileCatastrophe(b.def.kind, input, catastropheContext)).filter((r) => !(r.databaseKey && this.scratchDatabases.has(r.databaseKey)));
    let answered = false;
    if (catastrophes.length) {
      const decided = await this.decideCatastrophe(catastrophes, { tool: call.name, title, detail: input.command ?? input.patch ?? input.path });
      if (decided.refusal) return finish({ content: decided.refusal, isError: true });
      answered = decided.asked;
    }
    // The user has just answered for this exact action on the backstop's card: an ordinary approval would ask twice.
    // When their own words let it through instead, the approvals decide as they always do: the backstop never widens them.
    if (!answered && b.def.kind === 'shell' && typeof input.command === 'string') {
      const verdict = commandEffects(input.command, {
        cwd: input.workdir ? path.resolve(this.meta.cwd, input.workdir) : this.meta.cwd,
        workspace: this.meta.cwd,
        allow: this.config.guard?.allow,
        deny: this.config.guard?.deny,
        own: [scratchDir(this.meta.cwd), ...['jobs', 'outputs', 'downloads'].map((dir) => path.join(this.dataDir, dir))],
        shell: catastropheContext.shell,
      });
      if (verdict.action === 'confirm') {
        const decision = await this.requestPermission({ tool: call.name, title, detail: input.command, reason: verdict.reason ?? '', rule: verdict.rule ?? 'guard' });
        if (decision === 'deny') {
          return finish({ content: `The user did not allow this command (${verdict.reason}). Don't run it; find another way or ask the user.`, isError: true });
        }
      }
    }

    const ctx = this.toolContext(call, signal);
    // Source text is the densest context there is: reads get a larger share than logs and listings.
    if (b.def.kind === 'read') ctx.outputChars = this.budget.readChars;
    if (b.def.kind === 'check' || (b.def.kind === 'shell' && runsSomething(String(input.command ?? '')))) {
      inputs = snapshotVersions([...this.files.recent(24), ...this.checkpoints.originals().keys()]);
    }
    try {
      signal.throwIfAborted();
      ran = true;
      const preLspErrors = new Map<string, Set<string>>();
      if (b.def.kind === 'write' || b.def.kind === 'edit' || b.def.kind === 'patch') {
        const srv = this.languageServers();
        if (srv) {
          for (const f of [...this.changedInReply, ...this.filesOf(input)].slice(0, 4)) {
            const peeked = srv.peekErrors(f);
            if (peeked?.length) {
              preLspErrors.set(normalizeForCompare(f), new Set(peeked.map((d) => `${d.code ?? ''}:${d.message}`)));
            }
          }
        }
      }
      if (b.def.kind === 'write' || b.def.kind === 'edit' || b.def.kind === 'patch' || (b.def.kind === 'shell' && changesProject(String(input.command ?? '')) !== null)) {
        abortSpeculativeCheck(this.files);
      }
      const prefetched = this.speculation ? await this.speculation.take(call.id, call.name, input) : undefined;
      signal.throwIfAborted();
      const out = prefetched ?? await b.def.execute(input, ctx);
      const imgNote = out.images?.length && this.model.vision ? await this.registerToolImages(call, out.images, out.content) : '';
      if (effects && !out.isError && out.display?.kind === 'terminal' && out.display.exitCode === 0 && !out.display.background) {
        for (const key of effects.created) this.scratchDatabases.add(key);
        for (const key of effects.dropped) this.scratchDatabases.delete(key);
      }
      const partialPatchFiles = out.isError && b.def.kind === 'patch' && out.display?.kind === 'diff'
        ? out.display.files.map((f) => resolvePath(this.meta.cwd, f.path))
        : [];
      const shellWrittenFiles =
        !out.isError && b.def.kind === 'shell' && out.display?.kind === 'terminal' && out.display.written?.length
          ? out.display.written.map((p) => resolvePath(this.meta.cwd, p))
          : [];
      const explicitChangedFiles = partialPatchFiles.length ? partialPatchFiles : shellWrittenFiles;
      if (moreChanges && (!out.isError || partialPatchFiles.length)) {
        this.changedInReply.push(...(explicitChangedFiles.length ? explicitChangedFiles : this.filesOf(input)));
      }
      const typed = (out.isError && !partialPatchFiles.length) || moreChanges || (b.def.kind === 'shell' && !shellWrittenFiles.length)
        ? ''
        : await this.typeCheck(b.def.kind, explicitChangedFiles.length ? { paths: explicitChangedFiles } : input, out.content, preLspErrors);
      // One reading of what happened, for the goal, the record and every front end.
      const seen = observeOutcome(b.def.kind, input ?? {}, out, this.meta.cwd, inputs);
      if (!this.disposed) {
        if (seen.run?.outcome === 'failed' && !seen.run.before) {
          const anchor = this.codeCycles.recordFailedRun(
            this.meta.cwd,
            this.checkpoints.originals().keys(),
            this.roundsSinceUser + 1,
            seen.run.command,
            seen.failure ? seen.failure.diagnostic : '',
          );
          if (anchor) this.sidecarFacts = mergeFactAnchors(this.sidecarFacts, [anchor]);
        } else if (!moreChanges && !out.isError && seen.writes?.length) {
          const trackedModified = [...new Set([...this.checkpoints.originals().keys(), ...seen.writes])];
          const cycleNote = this.codeCycles.checkAfterEdit(this.meta.cwd, trackedModified);
          if (cycleNote) this.notes.push(cycleNote);
          if (!out.content.includes('Syntax error') && !out.content.includes('[typecheck:')) {
            warmSpeculativeCheck({
              files: this.files,
              cwd: this.meta.cwd,
              changedFiles: seen.writes,
              trackedFiles: trackedModified,
              shell: this.shell,
              childEnv: ctx.childEnv,
              memoryGuard: this.config.memoryGuard !== false,
            });
          }
        }
      }
      const met = this.markMet(call, b, out, seen);
      const regSuffix = imgNote ? `\n${imgNote}` : '';
      return finish({ content: out.content + regSuffix + typed + met, images: out.images, isError: out.isError, display: out.display, ...(out.restore && { restore: out.restore }) }, seen, out.progress);
    } catch (e) {
      if (signal.aborted) return finish({ content: 'Interrupted by the user.', isError: true });
      debug('tool', `${call.name} threw`, String((e as Error).stack ?? e));
      return finish({ content: `Tool error: ${(e as Error).message}`, isError: true });
    }
  }

  /**
   * The goal criteria a run names in meets: marked met, with the run as evidence, only when it passed. Marking
   * them in the same call saves the model a request after every check just to tick its list.
   */
  private markMet(call: ToolCallPart, b: ToolBinding, out: { isError?: boolean; display?: ToolResultPart['display'] }, seen: ToolEvidence): string {
    return markSessionCriteriaMet(this.postcheckHost(), call, b, out, seen);
  }

  private toolContext(call: ToolCallPart, signal: AbortSignal): ToolContext {
    const config = this.config;
    const cwd = this.meta.cwd;
    return {
      cwd: this.meta.cwd,
      sessionId: this.id,
      callId: call.id,
      get childEnv() {
        if (!config.confine) return undefined;
        const tmp = ensureDir(path.join(scratchDir(cwd), 'tmp'));
        return { TEMP: tmp, TMP: tmp, TMPDIR: tmp };
      },
      remainingWallMs: this.wallDeadlineMs === undefined ? undefined : () => this.remainingWallBudgetMs(),
      turn: this.parent ? this.parent.turn : this.turn,
      signal,
      model: this.model,
      config,
      shell: this.shell,
      mode: this.meta.mode,
      outputChars: this.budget.toolOutputChars,
      outputDir: path.join(this.dataDir, 'outputs'),
      files: this.files,
      checkpoints: this.checkpoints,
      jobs: this.jobs,
      interactive: this.interactive && this.role === 'main' && !this.parent,
      wakes: this.canWakeFromJob,
      // Long work goes on in the background only where someone is there to be woken by its result.
      inBackground: this.interactive && this.role === 'main' && !this.parent ? (o) => this.startTask(call, o) : undefined,
      proxy: config.proxy ?? envProxy() ?? false,
      progress: (chunk) => this.emit({ type: 'tool.progress', callId: call.id, chunk }),
      // Kept with the running call too, so a front end that opens the session mid-call sees the card as it stands.
      show: (display) => {
        const r = this.runningTools.get(call.id);
        if (r) r.display = display;
        this.emit({ type: 'tool.progress', callId: call.id, chunk: '', display });
      },
      confirm: (r) => this.requestPermission({ ...r, tool: call.name }, { always: true }),
      setTodos: (todos) => {
        this.todos = todos;
        this.deps.store.saveTodos(this.meta, todos);
        this.emit({ type: 'todos', todos });
      },
      browser: () => this.browser(),
      desktop: () => (this.computerOn ? (this.desktopSession ??= new DesktopSession()) : null),
      languageServers: () => this.languageServers(),
      history: () => this.messages,
      activeMessages: () => this.active(),
      // A sub-agent changes only its files; the agent that sent sub-agents to the background leaves theirs alone.
      mayChange: abs => (call.name.toLowerCase() === 'checkpoint' ? null : this.files.restoreGuard(abs))
        ?? (this.role === 'general' && this.claim ? this.claims.check(this.claim, abs) : this.background.size ? this.claims.heldElsewhere(abs, new Set(this.background.keys())) : null),
      inContext: (id) =>
        this.active().some(
          (m) =>
            (m.origin === 'compaction' && m.id === id) ||
            m.parts.some((p) => p.type === 'tool_result' && p.callId === id && !p.pruned && !p.isError),
        ),
      blobs: this.deps.store.blobs,
      sessionImage: (id, markReopened) => this.lookupSessionImage(id, markReopened),
      sessionImages: () => this.allSessionImages(),
      readImageCallHint: (vpath) => this.readImageCallHint(vpath, true),
      goal: () => this.meta.goal,
      setGoal: (goal) => this.setGoal(goal),
      makeBrief: (request) => this.makeBrief(request, call.id, signal),
      loadTools: (names) => this.loadTools(names),
      ask: (questions) => this.askUser(questions),
      approvePlan: (plan) => {
        this.planPresented = true;
        return this.requestPlanApproval(plan);
      },
      setMode: (mode) => this.setMode(mode),
      // Only the agent tool hands work out at the agent's own choice; a review's reader is the review itself.
      runSubagent: (o) => (this.binding(call.name)?.def === taskTool ? this.delegate(o, call.id, signal) : this.runSubagent(o, call.id, signal)),
      agents: this.role === 'main' ? this.toolAgents(call.id, signal) : undefined,
      runAttempts: this.role === 'main' ? (o) => this.runAttempts(o, call.id, signal) : undefined,
      extract: this.extractor(),
    };
  }

  /**
   * A tool's own sub-agents, under its call: they share one prompt cache key, the call's id, so the text that opens
   * every brief is paid for once. An effort a job asks for is a floor: a session set higher keeps its own.
   */
  private toolAgents(callId: string, signal: AbortSignal): ToolAgents {
    const until = (stop?: AbortSignal) => (stop ? AbortSignal.any([signal, stop]) : signal);
    return {
      run: (job, key, stop) =>
        this.runSubagent({ description: job.description, prompt: job.prompt, agent: job.agent, files: job.files, cacheGroup: callId, prelude: job.prelude, effort: job.effort && EFFORT_ORDER.indexOf(this.meta.effort) > EFFORT_ORDER.indexOf(job.effort as Effort) ? this.meta.effort : job.effort, noShell: job.noShell, maxSteps: job.maxSteps }, `${callId}#${key}`, until(stop)),
      inCopy: (job, dir, key, stop) => this.runInCopy({ description: job.description, prompt: job.prompt, prelude: job.prelude, effort: job.effort }, dir, `${callId}#${key}`, until(stop)),
    };
  }

  private trackOutcome(call: ToolCallPart, b: ToolBinding, input: any, result: ToolResultPart, progress = false): void {
    trackSessionToolOutcome(this.postcheckHost(), call, b, input, result, progress);
  }

  private docSourceCorpus(docAbsPath: string): string {
    return buildDocSourceCorpus(this.postcheckHost(), docAbsPath);
  }

  private checkWrittenDocument(docAbsPath: string): void {
    validateSessionWrittenDocument(this.postcheckHost(), docAbsPath);
  }

  private repeats(): number {
    return countRepeatedToolCalls(this.callHistory);
  }

  private looping(): boolean {
    return this.repeats() >= 6;
  }

  private reminders(results: ToolResultPart[], calls: ToolCallPart[] = []): TextPart[] {
    return buildStepReminders(this.postcheckHost(), results, calls);
  }

  // ── people in the loop ───────────────────────────────────────────────────

  commonWorktree?: Promise<string | undefined>;

  private guardHost(): SessionGuardHost {
    return this as unknown as SessionGuardHost;
  }

  private subagentHost(): SessionSubagentHost {
    return this as unknown as SessionSubagentHost;
  }

  startChild(opts: StartOptions): Promise<Session> {
    return Session.start(this.deps, opts);
  }

  private checkLocalPaths(b: ToolBinding, input: Record<string, unknown>, tool: string, title: string): Promise<string | null> | string | null {
    return checkSessionLocalPaths(this.guardHost(), b, input, tool, title);
  }

  /** `always`: asked even when the user turned command approvals off (an email about to be sent). */
  async requestPermission(r: Omit<PermissionRequest, 'id'>, opts: { always?: boolean } = {}, asker: Session = this): Promise<PermissionDecision> {
    if (r.once && opts.always && (!this.present || this.parent)) return 'deny';
    if (this.config.guard?.mode === 'off' && !opts.always) return 'allow';
    if (!r.once && this.sessionAllows.has(r.rule)) return 'allow';
    if (this.parent) return this.parent.requestPermission(r, opts, asker);
    if (!this.interactive) return 'deny';
    const decision = await showSessionPermission(this.guardHost(), r, asker.guardHost());
    if (!r.once && decision === 'allow_session') this.sessionAllows.add(r.rule);
    return decision;
  }

  /** This decision never reads or writes approval settings, including remembered answers. */
  async decideCatastrophe(risks: Catastrophe[], card: Pick<PermissionRequest, 'tool' | 'title' | 'detail'>): Promise<{ refusal?: string; asked: boolean }> {
    return decideSessionCatastrophe(this.guardHost(), risks, card, (r) => this.confirmCatastrophe(r));
  }

  private async confirmCatastrophe(r: Omit<PermissionRequest, 'id'>, asker: Session = this): Promise<PermissionDecision> {
    if (this.parent) return this.parent.confirmCatastrophe(r, asker);
    if (!this.interactive) return 'deny';
    return showSessionPermission(this.guardHost(), r, asker.guardHost());
  }

  /** Something needs this session to stay loaded: a turn, a request waiting for the user, a background job or sub-agent. */
  inUse(): boolean {
    const p = this.pendingRequests();
    return this.busy || this.jobs.list().length > 0 || this.background.size > 0 || this.tasks.size > 0 || this.backgroundDone.some((d) => d.wakes) || p.permissions.length + p.questions.length + p.plans.length > 0;
  }

  /** Requests still waiting for the user, so a reconnecting front end can show them again. */
  pendingRequests(): { permissions: PermissionRequest[]; questions: QuestionRequest[]; plans: { id: string; plan: string }[] } {
    return { permissions: [...this.open.permissions.values()], questions: [...this.open.questions.values()], plans: [...this.open.plans.values()] };
  }

  respondPermission(id: string, decision: PermissionDecision): boolean {
    const d = this.permissionWaits.get(id);
    if (!d) return [...this.children].some((c) => c.respondPermission(id, decision));
    this.permissionWaits.delete(id);
    d.resolve(decision);
    return true;
  }

  private makeBrief(request: string, callId: string, signal: AbortSignal): Promise<ToolOutput> {
    return makeSessionBrief(this.subagentHost(), request, callId, signal);
  }

  private askUser(questions: Question[]): Promise<Record<string, string> | null> {
    return askSessionUser(this.guardHost(), questions);
  }

  answerQuestion(id: string, answers: Record<string, string> | null): boolean {
    const d = this.questionWaits.get(id);
    if (!d) return false;
    this.questionWaits.delete(id);
    d.resolve(answers);
    return true;
  }

  private requestPlanApproval(plan: string): Promise<{ approved: boolean; feedback?: string } | null> {
    return requestSessionPlanApproval(this.guardHost(), plan);
  }

  respondPlan(id: string, approved: boolean, feedback?: string): boolean {
    const d = this.planWaits.get(id);
    if (!d) return false;
    this.planWaits.delete(id);
    d.resolve({ approved, feedback });
    return true;
  }

  // ── sub-agents and side requests ─────────────────────────────────────────

  private callToolSpecs(): ToolSpec[] {
    return callToolSpecsForSession(this.subagentHost());
  }

  private delegate(o: SubagentInput, callId: string, signal: AbortSignal): Promise<SubagentResult> {
    return delegateSubagent(this.subagentHost(), o, callId, signal);
  }

  private runSubagent(o: SubagentInput, callId: string, signal: AbortSignal, cardCallId?: string): Promise<SubagentResult> {
    return runSessionSubagent(this.subagentHost(), o, callId, signal, cardCallId);
  }

  private runInCopy(o: { description: string; prompt: string; prelude?: string; effort?: string }, cwd: string, callId: string, signal: AbortSignal): Promise<SubagentResult> {
    return runSessionInCopy(this.subagentHost(), o, cwd, callId, signal);
  }

  private startShadowTests(text: string, signal: AbortSignal): Promise<void> {
    return startSessionShadowTests(this.subagentHost(), text, signal);
  }

  private checkShadowTests(signal: AbortSignal): Promise<string | null> {
    return checkSessionShadowTests(this.subagentHost(), signal);
  }

  private runAttempts(o: { task: string; count: number; check?: string }, callId: string, signal: AbortSignal): Promise<{ content: string; isError?: boolean; display?: ToolDisplay }> {
    return runSessionAttempts(this.subagentHost(), o, callId, signal);
  }

  private extractor(): ToolContext['extract'] {
    return buildSessionExtractor(this.subagentHost());
  }

  // ── compaction ───────────────────────────────────────────────────────────




  // ── undo ─────────────────────────────────────────────────────────────────

  private undoHost(): SessionUndoHost {
    return this as unknown as SessionUndoHost;
  }

  async undoModelRestore(point: string) {
    this.ensureHydrated();
    return runUndoModelRestore(this.undoHost(), point);
  }

  async undoFiles(turn: string): Promise<string[]> {
    this.ensureHydrated();
    return runUndoSessionFiles(this.undoHost(), turn);
  }

  async turnChangesAsync(turn: string) {
    return shownTurnChanges(this.meta.cwd, await this.checkpoints.changesAsync(turn));
  }

  /**
   * Before the process ends: the running turn stops and ends cleanly (its calls answered, waiting messages kept) and
   * background jobs are ended, within `ms`. Closing without this left a call with no result, and every later request
   * of the session failed.
   */
  async wind(ms = 3000): Promise<void> {
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<void>((r) => (timer = setTimeout(r, ms)));
    await Promise.race([Promise.all([this.stop(), this.jobs.disposeAll({ keepPersisted: true })]), late]);
    clearTimeout(timer);
  }

  dispose(): void {
    this.disposed = true;
    this.cancelHydration();
    abortSpeculativeCheck(this.files);
    this.sidecarFactsAbort?.abort();
    this.sidecarFactsAbort = null;
    this.deps.store.locks.release(this.id);
    clearTimeout(this.browserIdle);
    this.dropDraft();
    this.abort();
    void this.jobs.disposeAll({ keepPersisted: true });
    this.browserSession?.close();
    this.browserSession = null;
    this.desktopSession?.close();
    this.desktopSession = null;
    this.lsp?.close();
    this.lsp = null;
    this.listeners.clear();
  }
}
