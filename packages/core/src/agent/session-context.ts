import { gitRoot } from './attempts-sync';
import { inferCachedShare } from './session-prune';
import { deferred, briefOf, PRUNE_AT, stubSpec } from './turn-policy';
import { factsIn, summaryBody, summaryImageNotes } from './session-compaction';
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import type { AgentEventBody, ContextReport, ImagePart, Message, Part, SessionMeta, SessionUsage, TextPart, Todo, ToolCallPart, Usage } from '../types';
import { fitEffort, type ModelInfo } from '../catalog/catalog';
import type { FavillaConfig } from '../config/config';
import { DEFAULTS } from '../config/config';
import { thinksAt } from '../providers/anthropic';
import type { ToolSpec } from '../providers/types';
import { buildTools, loadToolsBinding } from '../tools/profiles';
import type { SessionImageSnapshot, ToolBinding } from '../tools/types';
import { FileTracker, withDigests } from '../tools/filestate';
import { evidenceSummary, restoreActiveFiles, restoreReads } from './evidence';
import { detectShell, type ShellInfo } from '../tools/shell';
import { mailAccounts } from '../mail/accounts';
import { personaText, userPersonaText, type Persona } from '../prompt/persona';
import { macroContext, placePreset, presetBulk, presetEmbedsPersonaSlots, presetSystem, type ActivePreset } from '../prompt/preset';
import { buildSystemPrompt, designGuide, promptAsset, scratchDir } from '../prompt/system';
import { confinedSkills, discoverSkills, type Skill } from '../prompt/skills';
import { cachedDocumentToolchains, FACTS_START, inGitRepo, isCodeProject, projectFacts } from '../prompt/env';
import { timedSync } from '../util/slow';
import { hasNotebooks } from '../tools/notebook';
import { computeBudget, type Budget } from '../context/budget';
import { logTokens, tokens, type TokenEntry } from '../store/token-log';
import { speedOf } from '../store/token-stats';
import { Deferred } from '../util/async';
import { Calibrator, estimateImageTokens, estimateInboundTokens, estimateMessageTokens, estimatePartTokens, estimateTokens } from '../util/tokens';
import { displayPath, resolvePath } from '../util/paths';
import { oneLine } from '../util/text';
import { sendable, userWords } from '../context/prune';
import { fitPictures, formatReadImageCall, pictureBudget, pictureCount, providerMaxImages, virtualImagePath } from '../context/images';
import { imageSize, normalizeImagePart } from '../tools/image';
import { findBrowser } from '../tools/browser';
import type { Session, SessionDeps, StartOptions } from './session';

// Respect explicit Git discovery boundaries for sessions nested under another workspace.
function sessionGitRoot(cwd: string): boolean {
  return process.env.GIT_CEILING_DIRECTORIES || process.env.GIT_DIR || process.env.GIT_WORK_TREE ? gitRoot(cwd) !== null : inGitRepo(cwd);
}

/** The durable conversation, its prompt surface, images, and calibrated input budget. */
export abstract class SessionContext {
  readonly id: string;
  meta: SessionMeta;
  messages: Message[] = [];
  activeStart = 0;
  todos: Todo[] = [];
  usage: SessionUsage;
  status: 'idle' | 'running' | 'compacting' | 'waiting' = 'idle';

  readonly files = new FileTracker();
  readonly shell: ShellInfo;

  protected model!: ModelInfo;
  protected budget!: Budget;
  protected   system = '';
  /** Updated system prompt held for the next compaction/model switch when mid-session reload preserves a warm prefix cache. */
  deferredSystem?: string;
  protected bindings: ToolBinding[] = [];
  protected specs: ToolSpec[] = [];
  /** Held-back tools whose full instructions the session has had (load_tools, a direct call, or a request that needs them). */
  protected loadedTools = new Set<string>();
  /** Web search for this session: the provider's own, Favilla's, or none. Fixed with the tools. */
  protected search: 'hosted' | 'client' | 'off' = 'off';

  protected notes: string[] = [];
  /** The session's own copy of its preset; only the main agent of a session has one. */
  protected preset: ActivePreset | null = null;
  protected presetTokens = 0;
  protected prefillRefused = false;
  protected systemRefused = false;

  protected calibrator = new Calibrator();
  protected anchorTokens = 0;
  protected restoreAnchor?: () => void;
  protected pendingMcp = false;
  protected sinceAnchor = 0;
  protected prefixTokenCache: {
    system: string;
    specs: ToolSpec[];
    presetTokens: number;
    base: number;
    inbound: number;
  } | null = null;
  protected callHistory: string[] = [];

  // Keep one document's prefix. Switching documents or rewriting history releases it.
  protected docSources?: {
    path: string;
    end: number;
    firstWrite: number;
    touches: Set<string>;
    includedAfterWrite: Set<string>;
    selectors: Map<string, string>;
    text: string;
    hasChunks: boolean;
  };

  /** The design guide (# Interfaces) was added to a message (the system prompt lacked it). */
  protected interfacesNoted = false;
  protected visualArtNoted = false;
  protected engineeringNoted = false;
  protected relayPacingNoted = false;

  protected mainRequests = 0;
  protected documentsNoted = false;
  protected writingDocsNoted = false;
  protected planEnabled = false;
  protected folderFlags?: { code: boolean; git: boolean; notebooks: boolean };
  protected skillSnapshot?: { config: FavillaConfig; skills: Skill[] };

  protected readonly unlockedMedia = new Set<string>();
  /** The folder's facts as gathered when the session started (env.ts projectFacts), for its first message. */
  protected facts?: string;
  protected factsJob?: Promise<string>;

  protected interactive: boolean;
  protected get present(): boolean { return this.interactive && !this.autonomous && this.role === 'main'; }

  protected readonly autonomous: boolean;
  protected readonly exclusiveMcp: boolean;
  protected readonly role: 'main' | 'explore' | 'general';
  protected readonly noShell?: boolean;
  protected readonly maxStepsCap?: number;

  /** Stable per-session registry of every image (`img-01`, `img-02`, …) and its `BlobStore` snapshot. */
  protected readonly imageRegistry = new Map<string, SessionImageSnapshot>();
  /** Message index and 1-line tool/user context hint recorded at registration, used before or as fallback at compaction. */
  protected readonly imageHints = new Map<string, { at: number; hint: string }>();
  /** Message index at which each `img-NN` was most recently reopened via `read` / `recall`. */
  protected readonly imageReopenedAt = new Map<string, number>();
  protected nextImageNum = 1;
  protected hydrated = true;
  private hydrationTimer?: NodeJS.Immediate;
  protected readonly parent?: Session;
  protected abstract emit(body: AgentEventBody): void;

  protected constructor(protected readonly deps: SessionDeps, meta: SessionMeta, opts: StartOptions) {
    this.id = meta.id;
    this.meta = meta;
    this.interactive = !!opts.interactive;
    this.autonomous = !!opts.autonomous;
    this.exclusiveMcp = !!opts.exclusiveMcp;
    this.planEnabled = meta.mode === 'plan' || Boolean(meta.planEnabled);
    this.role = opts.role ?? 'main';
    this.noShell = opts.noShell;
    this.maxStepsCap = opts.maxSteps;

    for (const name of meta.appendedTools ?? []) if (this.defaultHeldMedia(name)) this.unlockedMedia.add(name);
    this.parent = opts.parent;

    this.shell = detectShell(deps.config.shell);

    this.usage = { contextTokens: 0, contextWindow: 0, compactAt: 0, totalInput: 0, totalOutput: 0, cacheRead: 0, cacheWrite: 0, cost: 0, requests: 0 };
  }

  protected get config(): FavillaConfig {
    return this.deps.config;
  }

  protected get dataDir(): string {
    return this.deps.store.dataDir(this.meta);
  }

  protected restoreEvidence(): void {
    // Each file is digested once for the whole restore: per read, per write and per tracker call, a reopen of 400 reads
    // and 200 edits over 40 files had taken 1,800 digests.
    withDigests(() => {
      const stale = restoreReads(this.files, this.messages, { activeStart: this.activeStart, cwd: this.meta.cwd });
      if (stale.length) this.notes.push(`Stored reads are stale: ${stale.slice(-12).map((p) => displayPath(this.meta.cwd, p)).join(', ')}. Read the current source before relying on those lines.`);
      restoreActiveFiles(this.files, this.messages, this.activeStart, this.meta.cwd);
    });
    const activeMsgs = this.active();
    const hasPostCompactionTools =
      this.activeStart === 0 ||
      activeMsgs
        .slice(activeMsgs[0]?.origin === 'compaction' ? 1 : 0)
        .some((m) => m.parts.some((p) => p.type === 'tool_result'));
    if (hasPostCompactionTools) {
      const runs = evidenceSummary(this.activeStart > 0 ? activeMsgs : this.messages, this.meta.cwd, true);
      if (runs) this.notes.push(runs);
    }
  }

  /** Deterministically rebuild the session's `ImageRegistry` from saved non-replay messages on reload. */
  protected restoreImages(): void {
    this.imageRegistry.clear();
    this.imageHints.clear();
    this.imageReopenedAt.clear();
    this.nextImageNum = 1;
    for (let i = 0; i < this.messages.length; i++) {
      const m = this.messages[i];
      if (m.replay) continue;
      if (m.origin === 'compaction') {
        const compText = m.parts.find((p): p is TextPart => p.type === 'text')?.text ?? '';
        const sumMatch = /<summary>\n?([\s\S]*?)\n?<\/summary>/.exec(compText);
        if (sumMatch) this.recordImageDigestsFromSummary(sumMatch[1], i);
      }
      let userHint: string | undefined;
      let queuedText: TextPart | undefined;
      for (const p of m.parts) {
        if (p.type === 'text' && p.queueId && (p.said !== undefined || !p.synthetic)) queuedText = p;
        if (p.type !== 'image' && !(p.type === 'tool_result' && p.images?.length)) continue;
        const toolRaw =
          p.type === 'tool_result'
            ? p.contentBlob && (p.pruned || !p.content)
              ? (this.deps.store.blobs.text(p.contentBlob) ?? p.content)
              : p.content
            : '';
        const hint = p.type === 'tool_result' ? SessionContext.imageContextHint(toolRaw) : p.queueId && queuedText?.queueId === p.queueId ? SessionContext.imageContextHint(queuedText.said ?? queuedText.text) : (userHint ??= SessionContext.imageContextHint(
          m.parts.filter((part): part is TextPart => part.type === 'text' && !part.synthetic).map((part) => part.text).join(' '),
        ));
        const list: { img: ImagePart; origin: 'user' | 'tool'; toolName?: string; callId?: string }[] =
          p.type === 'image'
            ? [{ img: p, origin: 'user' }]
            : p.type === 'tool_result'
              ? (p.images ?? []).map((img) => ({ img, origin: 'tool' as const, toolName: p.name, callId: p.callId }))
              : [];
        for (const { img, origin, toolName, callId } of list) {
          if (img.id) {
            const parsed = /^img-(\d+)$/i.exec(img.id);
            if (parsed) this.nextImageNum = Math.max(this.nextImageNum, Number(parsed[1]) + 1);
          } else if (img.blob) {
            img.id = this.allocImageId();
          }
          if (!img.id || !img.blob) continue;
          const id = img.id.toLowerCase();
          if (hint && !this.imageHints.has(id)) this.imageHints.set(id, { at: i, hint });
          if (this.imageRegistry.has(id)) {
            if (origin === 'tool') this.imageReopenedAt.set(id, i);
            const cur = this.imageRegistry.get(id)!;
            if (img.digest && !cur.digest) cur.digest = img.digest;
            continue;
          }
          let bytes: number | undefined;
          let width = img.width;
          let height = img.height;
          if (!width || !height) {
            const raw = this.deps.store.blobs.get(img.blob);
            if (raw) {
              bytes = raw.length;
              const sz = imageSize(raw);
              if (sz) {
                width = sz.width;
                height = sz.height;
                img.width = width;
                img.height = height;
              }
            }
          }
          this.imageRegistry.set(id, {
            id,
            blob: img.blob,
            mediaType: img.mediaType,
            name: img.name,
            width,
            height,
            bytes,
            origin,
            toolName,
            callId,
            sourcePath: img.sourcePath,
            sourceSha256: img.sourceSha256,
            digest: img.digest,
            virtualPath: virtualImagePath(id, img.mediaType),
          });
        }
      }
    }
  }

  /** Mark image & file-evidence restoration deferred on cold view open while preserving historical img-NN numbering. */
  deferHydration(): void {
    this.hydrated = false;
    for (const m of this.messages) {
      for (const p of m.parts) {
        if (p.type === 'image' && p.id) {
          const parsed = /^img-0*(\d+)$/i.exec(p.id);
          if (parsed) this.nextImageNum = Math.max(this.nextImageNum, Number(parsed[1]) + 1);
        } else if (p.type === 'tool_result' && p.images) {
          for (const img of p.images) {
            const parsed = img.id ? /^img-0*(\d+)$/i.exec(img.id) : null;
            if (parsed) this.nextImageNum = Math.max(this.nextImageNum, Number(parsed[1]) + 1);
          }
        }
      }
    }
    this.scheduleHydration();
  }

  /** Complete deferred image & file-evidence restoration before any turn, fork, compaction, or image lookup. */
  ensureHydrated(): void {
    if (this.hydrated) return;
    this.cancelHydration();
    this.hydrated = true;
    this.restoreImages();
    timedSync('reads restored', () => this.restoreEvidence());
  }

  protected scheduleHydration(): void {
    if (this.hydrated || this.hydrationTimer) return;
    this.hydrationTimer = setImmediate(() => {
      this.hydrationTimer = undefined;
      this.ensureHydrated();
    });
    this.hydrationTimer.unref?.();
  }

  protected cancelHydration(): void {
    if (!this.hydrationTimer) return;
    clearImmediate(this.hydrationTimer);
    this.hydrationTimer = undefined;
  }

  protected allocImageId(): string {
    this.ensureHydrated();
    return `img-${String(this.nextImageNum++).padStart(2, '0')}`;
  }

  protected readImageCallHint(virtualPath: string, withRegionHint = false): string {
    return formatReadImageCall(this.specs.map((s) => s.name), virtualPath, withRegionHint);
  }

  protected lookupSessionImage(id: string, markReopened = false): SessionImageSnapshot | null {
    this.ensureHydrated();
    const key = id.toLowerCase();
    const hit = this.imageRegistry.get(key) ?? this.parent?.lookupSessionImage(key, false) ?? null;
    if (hit && markReopened) this.imageReopenedAt.set(hit.id, this.messages.length);
    return hit;
  }

  protected allSessionImages(): SessionImageSnapshot[] {
    this.ensureHydrated();
    const merged = new Map<string, SessionImageSnapshot>();
    if (this.parent) {
      for (const s of this.parent.allSessionImages()) merged.set(s.id, s);
    }
    for (const [k, v] of this.imageRegistry) merged.set(k, v);
    return [...merged.values()];
  }

  /** Normalize, store in `BlobStore`, assign `img-NN`, and prepend a synthetic 1-line reopen header for user images. */
  protected async registerUserImages(imgs: ImagePart[], userText = '', messageIndex = this.messages.length, queueId?: string): Promise<Part[]> {
    if (!imgs.length) return [];
    this.ensureHydrated();
    const hint = SessionContext.imageContextHint(userText);
    const normalized: ImagePart[] = [];
    const labels: string[] = [];
    for (const rawImg of imgs) {
      const img = await normalizeImagePart(rawImg, { browserPath: this.config.browserPath });
      const rawBytes = img.data ? Buffer.from(img.data, 'base64') : null;
      if (rawBytes && !img.blob) img.blob = this.deps.store.blobs.put(rawBytes, false);
      const id = (img.id ?? this.allocImageId()).toLowerCase();
      img.id = id;
      if (queueId) img.queueId = queueId;
      const vpath = virtualImagePath(id, img.mediaType);
      if (hint && !this.imageHints.has(id)) this.imageHints.set(id, { at: messageIndex, hint });
      if (img.blob) {
        this.imageRegistry.set(id, {
          id,
          blob: img.blob,
          mediaType: img.mediaType,
          name: img.name,
          width: img.width,
          height: img.height,
          bytes: rawBytes?.length,
          origin: 'user',
          sourcePath: img.sourcePath,
          sourceSha256: img.sourceSha256,
          digest: img.digest,
          virtualPath: vpath,
        });
      }
      const dims = img.width && img.height ? `${img.width}×${img.height}` : img.mediaType;
      labels.push(`[${id}${img.name ? ` "${img.name}"` : ''} (${dims}) | reopen: ${this.readImageCallHint(vpath, imgs.length === 1)}]`);
      normalized.push(img);
    }
    const readName = this.toolName('read');
    const zoomHint = normalized.length > 1 ? '; pass region=[x,y,w,h] to zoom' : '';
    return [
      {
        type: 'text',
        text: `Attached session image${normalized.length === 1 ? '' : 's'} (virtual path${normalized.length === 1 ? '' : 's'} — ${readName} tool only, not on disk or in shell${zoomHint}): ${labels.join('; ')}`,
        synthetic: true,
        ...(queueId ? { queueId } : {}),
      },
      ...normalized,
    ];
  }

  /** Normalize, store in `BlobStore`, and register tool-produced images (preserving `img-NN` when reopening a snapshot). */
  protected async registerToolImages(call: ToolCallPart, imgs: ImagePart[], toolContent = ''): Promise<string> {
    const hint = SessionContext.imageContextHint(toolContent);
    const entries: { id: string; vpath: string }[] = [];
    for (let i = 0; i < imgs.length; i++) {
      const norm = await normalizeImagePart(imgs[i], { browserPath: this.config.browserPath });
      const rawBytes = norm.data ? Buffer.from(norm.data, 'base64') : null;
      if (rawBytes && !norm.blob) norm.blob = this.deps.store.blobs.put(rawBytes, false);
      const existingId = norm.id?.toLowerCase();
      if (existingId && this.lookupSessionImage(existingId, false)) {
        norm.id = existingId;
        this.imageReopenedAt.set(existingId, this.messages.length);
        imgs[i] = norm;
        continue;
      }
      const id = (existingId ?? this.allocImageId()).toLowerCase();
      norm.id = id;
      const vpath = virtualImagePath(id, norm.mediaType);
      if (hint && !this.imageHints.has(id)) this.imageHints.set(id, { at: this.messages.length, hint });
      if (norm.blob) {
        this.imageRegistry.set(id, {
          id,
          blob: norm.blob,
          mediaType: norm.mediaType,
          name: norm.name,
          width: norm.width,
          height: norm.height,
          bytes: rawBytes?.length,
          origin: 'tool',
          toolName: call.name,
          callId: call.id,
          sourcePath: norm.sourcePath,
          sourceSha256: norm.sourceSha256,
          digest: norm.digest,
          virtualPath: vpath,
        });
      }
      entries.push({ id, vpath });
      imgs[i] = norm;
    }
    if (!entries.length) return '';
    const readName = this.toolName('read');
    if (entries.length === 1) {
      const { id, vpath } = entries[0];
      return `[Session image ${id} — virtual path (${readName} tool only, not a file on disk or in shell): ${this.readImageCallHint(vpath, true)}]`;
    }
    const items = entries.map(({ id, vpath }) => `${id}: ${this.readImageCallHint(vpath, false)}`).join('; ');
    return `[Session images — virtual paths (${readName} tool only, not files on disk or in shell; pass region=[x,y,w,h] to zoom): ${items}]`;
  }

  /** Fit outbound messages to the provider's learned byte limit, image count cap, and Anthropic's >20-image 2000px rule. */
  protected fitOutboundPictures(messages: Message[]): Message[] | Promise<Message[]> {
    const api = this.deps.catalog.provider(this.model.provider).api;
    const fitted = fitPictures(messages, pictureBudget(this.model.provider), {
      maxImages: providerMaxImages(api),
      readCallHint: (v) => this.readImageCallHint(v),
    });
    const needsAnthropicScale =
      api === 'anthropic' &&
      pictureCount(fitted) > 20 &&
      fitted.some((m) =>
        m.parts.some(
          (p) =>
            (p.type === 'image' && p.data && Math.max(p.width ?? 0, p.height ?? 0) > 2000) ||
            (p.type === 'tool_result' && p.images?.some((img) => img.data && Math.max(img.width ?? 0, img.height ?? 0) > 2000)),
        ),
      );
    if (!needsAnthropicScale) return fitted;
    return (async () => {
      const scaled: Message[] = [];
      for (const m of fitted) {
        let changed = false;
        const parts: Part[] = [];
        for (const p of m.parts) {
          if (p.type === 'image' && p.data && Math.max(p.width ?? 0, p.height ?? 0) > 2000) {
            parts.push(await normalizeImagePart(p, { maxSide: 2000, browserPath: this.config.browserPath }));
            changed = true;
          } else if (p.type === 'tool_result' && p.images?.some((img) => img.data && Math.max(img.width ?? 0, img.height ?? 0) > 2000)) {
            const imgs: ImagePart[] = [];
            for (const img of p.images) {
              imgs.push(img.data && Math.max(img.width ?? 0, img.height ?? 0) > 2000 ? await normalizeImagePart(img, { maxSide: 2000, browserPath: this.config.browserPath }) : img);
            }
            parts.push({ ...p, images: imgs });
            changed = true;
          } else {
            parts.push(p);
          }
        }
        scaled.push(changed ? { ...m, parts } : m);
      }
      return scaled;
    })();
  }

  /** Concise 1-line context note extracted from the accompanying tool output or user message without a model call. */
  protected static imageContextHint(raw: string): string {
    if (!raw) return '';
    const lines = raw
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l && !l.startsWith('[Session image') && !l.startsWith('(Picture') && !/^==> .* <==$/.test(l));
    if (!lines.length) return '';
    const head = lines[0].replace(/\s*\((?:the (?:whole )?page[^)]*|screenshot attached[^)]*|checked at [^)]*)\)/i, '');
    const measured = lines.find((l) => l.startsWith('Measured: '));
    return oneLine(measured ? `${head}; ${measured}` : head, 220);
  }

  /**
   * Extract per-`[img-NN]` factual notes written by the cached compaction `<summary>` into `imageRegistry` (and onto
   * matching `ImagePart`s) without any uncached side call, falling back to registration context hints if omitted.
   */
  protected recordImageDigestsFromSummary(summaryBody: string, upToMessageIndex = this.messages.length): void {
    const exact = summaryImageNotes(summaryBody, { exactOnly: true });
    const allParsed = summaryImageNotes(summaryBody);
    const apply = (id: string, digest: string) => {
      const reg = this.imageRegistry.get(id);
      if (reg) reg.digest = digest;
      for (let i = 0; i < Math.min(upToMessageIndex, this.messages.length); i++) {
        for (const p of this.messages[i].parts) {
          if (p.type === 'image' && p.id?.toLowerCase() === id) p.digest = digest;
          else if (p.type === 'tool_result') {
            for (const img of p.images ?? []) if (img.id?.toLowerCase() === id) img.digest = digest;
          }
        }
      }
    };
    for (const [id, note] of exact) apply(id, note);
    for (const [id, note] of allParsed) {
      if (exact.has(id)) continue;
      if (!this.imageRegistry.get(id)?.digest) apply(id, note);
    }
    for (const [id, reg] of this.imageRegistry) {
      if (reg.digest) continue;
      const fb = this.imageHints.get(id);
      if (fb && fb.at < upToMessageIndex && fb.hint) apply(id, fb.hint);
    }
  }

  get modelInfo(): ModelInfo {
    return this.model;
  }

  get toolSpecs(): ToolSpec[] {
    return this.specs;
  }

  get systemPrompt(): string {
    return this.system;
  }

  protected searchMode(model: ModelInfo): 'hosted' | 'client' | 'off' {
    const choice = this.config.webSearch;
    if (choice === false) return 'off';
    if (choice === 'builtin') return 'client';
    if (process.env.FAVILLA_WEB_FETCH === 'off') return 'off';
    const api = this.deps.catalog.provider(model.provider).api;
    // OpenAI's Responses API always offers web_search; Anthropic's needs an organisation setting, so it is opt-in.
    if (api === 'openai-responses' || (choice === 'provider' && api === 'anthropic')) return 'hosted';
    return 'client';
  }

  /** Restore on-demand tool visibility (plan tool or media creation tools) from replayed history on open/fork. */
  protected restoreToolVisibility(): boolean {
    let changed = false;
    for (const m of this.messages) {
      for (const p of m.parts) {
        if (p.type !== 'tool_call') continue;
        if ((p.name === 'present_plan' || p.name === 'ExitPlanMode' || p.name === 'exit_plan_mode') && !this.planEnabled) {
          this.planEnabled = true;
          changed = true;
        }
        if (p.name === 'music' || p.name === 'film' || p.name === 'watch') {
          if (!this.unlockedMedia.has(p.name)) {
            this.unlockedMedia.add(p.name);
            changed = true;
          }
        }
        if (p.name === 'load_tools' && Array.isArray((p.input as { names?: unknown })?.names)) {
          for (const n of (p.input as { names: unknown[] }).names) {
            if (typeof n === 'string' && (n === 'music' || n === 'film' || n === 'watch') && !this.unlockedMedia.has(n)) {
              this.unlockedMedia.add(n);
              changed = true;
            }
          }
        }
      }
    }
    return changed;
  }

  protected defaultHeldMedia(name: string): boolean {
    if (!this.defersTools()) return false;
    return name === 'music' || name === 'film' || name === 'watch';
  }

  protected mediaHidden(name: string): boolean {
    return this.defaultHeldMedia(name) && !this.unlockedMedia.has(name);
  }

  protected rebuildTools(append = false, preloadedSkills?: Skill[]): void {
    this.docSources = undefined;
    this.pendingMcp = this.deps.mcp?.status().some(s => s.state === 'connecting') ?? false;
    if (this.exclusiveMcp) {
      this.search = 'off';
      this.bindings = this.deps.mcp?.bindings(false) ?? [];
      this.specs = this.bindings.map(b => b.spec);
      return;
    }
    this.search = this.searchMode(this.model);
    if (!this.folderFlags) {
      const fromSystem = Boolean(this.system) && this.role === 'main';
      this.folderFlags = {
        code: fromSystem ? this.system.includes('# Engineering standards') : isCodeProject(this.meta.cwd),
        git: fromSystem && this.defersTools() ? /(?:\bIn short now: |^- Deferred tools \([^\n]*?\): )[^.\n]*\battempts\b/m.test(this.system) : sessionGitRoot(this.meta.cwd),
        notebooks: hasNotebooks(this.meta.cwd),
      };
    }
    const { code, git, notebooks } = this.folderFlags;
    const skills = preloadedSkills ?? this.availableSkills();
    this.bindings = buildTools(this.model.toolProfile, {
      shell: this.shell,
      cwd: this.meta.cwd,
      timeoutMs: this.config.bashTimeoutMs ?? DEFAULTS.bashTimeoutMs,
      vision: this.model.vision,
      role: this.role,
      noShell: this.noShell,
      search: this.search,
      screenshot: !!findBrowser(this.config.browserPath),
      skills: skills.length > 0,
      git,
      code,
      notebooks,
      computer: this.computerOn,
      mail: this.role === 'main' ? mailAccounts(this.config).map((a) => a.address) : undefined,
      autonomous: this.autonomous,
      plan: this.planEnabled,
      subagents: this.config.subagents !== 'off',
    });
    // MCP tools of the servers ready now; research sub-agents get only the ones that declare they only read.
    if (this.deps.mcp) this.bindings.push(...this.deps.mcp.bindings(this.role === 'explore'));
    if (this.defersTools()) {
      const media = this.bindings.map((b) => b.spec.name).filter((n) => this.defaultHeldMedia(n));
      this.bindings.push(loadToolsBinding(media));
    }
    if (append) this.appendVisibleSpecs();
    else this.specs = this.visibleSpecs();
  }

  /** The main session lists rarely used tools in short until it loads them (FAVILLA_DEFER_TOOLS=0 sends them whole). */
  protected defersTools(): boolean {
    return this.role === 'main' && process.env.FAVILLA_DEFER_TOOLS !== '0';
  }

  /** The tools every request of the session carries, the held-back ones in short. Loading a stub never changes them. */
  protected visibleSpecs(): ToolSpec[] {
    const defer = this.defersTools();
    const specs = this.bindings
      .filter((b) => !this.mediaHidden(b.spec.name))
      .map((b) => (defer && deferred(b.spec.name) ? stubSpec(b.spec) : b.spec));
    const order = this.meta.appendedTools ?? [];
    return specs.sort((a, b) => order.indexOf(a.name) - order.indexOf(b.name));
  }

  protected appendVisibleSpecs(): void {
    const known = new Set(this.specs.map((s) => s.name));
    const added = this.visibleSpecs().filter((s) => !known.has(s.name));
    if (!added.length) return;
    this.specs = [...this.specs, ...added];
    this.meta = { ...this.meta, appendedTools: [...new Set([...(this.meta.appendedTools ?? []), ...added.map((s) => s.name)])] };
    this.deps.store.saveMeta(this.meta);
  }

  /** Tools' whole definitions, as load_tools gives them: what each does and its parameters, described. */
  protected toolInstructions(names: string[]): string {
    return names
      .map((n) => this.binding(n)?.spec)
      .filter((s): s is ToolSpec => !!s)
      .map((s) => `## ${s.name}\n${s.description}\nParameters (JSON schema): ${JSON.stringify(s.parameters)}`)
      .join('\n\n');
  }

  /** Held-back tools' full instructions, to go at the end of the conversation; on-demand media tools join specs once loaded. */
  protected loadTools(names: string[]): { loaded: string[]; unknown: string[]; text: string } {
    const loaded: string[] = [];
    const unknown: string[] = [];
    let unlockedAny = false;
    for (const name of names) {
      const b = this.binding(name);
      if (!b) unknown.push(name);
      else {
        if (this.mediaHidden(b.spec.name)) {
          this.unlockedMedia.add(b.spec.name);
          unlockedAny = true;
        }
        this.loadedTools.add(b.spec.name);
        loaded.push(b.spec.name);
      }
    }
    if (unlockedAny) this.appendVisibleSpecs();
    return { loaded, unknown, text: this.toolInstructions(loaded) };
  }

  /** Whether a synthetic note in the active history already carries `heading`. */
  protected activeHas(heading: string): boolean {
    return this.active().some((m) => m.parts.some((p) => p.type === 'text' && p.synthetic && p.text.includes(heading)));
  }

  /** How documents, sheets and data are made, once, for a session whose system prompt does not carry it (a folder of code). */
  protected noteDocuments(): void {
    if (this.documentsNoted || this.system.includes('# Documents, data and pictures') || this.activeHas('# Documents, data and pictures')) return;
    this.documentsNoted = true;
    const docTools = this.system.includes('\nPython packages:') ? '' : cachedDocumentToolchains();
    this.notes.push(docTools ? `${promptAsset('documents')}\n\n${docTools}` : promptAsset('documents'));
  }

  /** How standalone prose documents and reports are written, once, when not already in the system prompt. */
  protected noteWritingDocs(): void {
    if (this.writingDocsNoted || this.system.includes('# Standalone documents and reports') || this.activeHas('# Standalone documents and reports')) return;
    this.writingDocsNoted = true;
    this.notes.push(promptAsset('writing-docs'));
  }

  /** How interfaces and pages are built and checked, once, when not already in the system prompt. */
  protected noteInterfaces(): void {
    if (this.role === 'explore' || this.interfacesNoted || this.system.includes('# Interfaces') || this.activeHas('# Interfaces\n')) return;
    this.interfacesNoted = true;
    this.notes.push(designGuide(this.bindings.some((b) => b.spec.name === 'browser') ? 'browser' : undefined, this.model.vision));
  }

  /** Hand-crafted visual art & cinema standards (# Visual Art & Cinema), injected once for illustration and film work. */
  protected noteVisualArt(): void {
    if (this.role === 'explore' || this.visualArtNoted || this.system.includes('# Visual Art & Cinema') || this.activeHas('# Visual Art & Cinema\n')) return;
    this.visualArtNoted = true;
    this.notes.push(promptAsset('visual-art'));
  }

  /**
   * The folder's facts are where the model reads them: in a note or summary of the active history, or in the system
   * prompt of a session begun before they moved out of it.
   */
  protected factsShown(): boolean {
    if (this.system.includes(`\n${FACTS_START}`)) return true;
    return this.active().some((m) => m.role === 'user' && m.parts.some((p) => p.type === 'text' && p.synthetic && factsIn(p.text) !== undefined));
  }

  protected async gatherFacts(): Promise<string> {
    return (this.factsJob ??= projectFacts({ cwd: this.meta.cwd, scratch: this.role === 'main' ? scratchDir(this.meta.cwd) : undefined })
      .then((facts) => (this.facts = facts), (error) => {
        this.factsJob = undefined;
        throw error;
      }));
  }

  /** A server closing its windows also waits for any facts jobs it started. */
  get projectFactsReady(): Promise<string> | undefined {
    return this.factsJob;
  }

  /** The folder's facts as the history gave them, else as gathered at the start, else as the folder is now. */
  protected async folderFacts(): Promise<string> {
    return this.givenFacts() ?? this.gatherFacts();
  }

  /** The facts the history gave, read back for a session opened again. */
  protected givenFacts(): string | undefined {
    for (const m of this.messages) {
      for (const p of m.parts) {
        const facts = p.type === 'text' && p.synthetic ? factsIn(p.text) : undefined;
        if (facts !== undefined) return facts;
      }
    }
    return undefined;
  }

  protected availableSkills() {
    const config = this.config;
    const found = config.skills === false ? [] : discoverSkills(this.meta.cwd, Array.isArray(config.skills) ? config.skills : []);
    const skills = config.confine ? confinedSkills(found, this.meta.cwd) : found;
    this.skillSnapshot = { config, skills };
    return skills;
  }

  /** The held-back tools currently in the session's visible list, each with its brief, for the system prompt. */
  protected deferredList(): { name: string; line: string }[] {
    if (!this.defersTools()) return [];
    return this.bindings
      .filter((b) => !this.mediaHidden(b.spec.name) && deferred(b.spec.name))
      .map((b) => ({ name: b.spec.name, line: briefOf(b.spec) }));
  }

  protected async applyModel(model: ModelInfo, fresh: boolean, restoring = false, inheritedSkills?: Skill[]): Promise<void> {
    this.restoreAnchor?.();
    this.model = model;
    this.budget = computeBudget(model, this.config);
    const skills = inheritedSkills ?? this.availableSkills();
    this.rebuildTools(false, skills);
    this.system = await buildSystemPrompt({
      cwd: this.meta.cwd,
      model,
      shell: this.shell,
      config: this.config,
      role: this.role,
      autonomous: this.autonomous,
      search: this.search,
      screenshot: this.bindings.some((b) => b.spec.name === 'browser'),
      deferred: this.deferredList(),
      tools: this.specs.map((s) => s.name),
      skills,
      persona: this.meta.persona,
      userPersona: this.meta.userPersona,
      preset: this.preset
        ? (() => {
            const slots = presetEmbedsPersonaSlots(this.preset.preset);
            return {
              name: this.preset.preset.name,
              text: presetSystem(
                this.preset.preset,
                macroContext(this.preset.preset, this.id, this.meta.created || Date.now(), model.id, this.messages.slice(0, 1), {
                  persona: this.meta.persona,
                  userPersona: this.meta.userPersona,
                }),
              ),
              embedsCharPersona: slots.char,
              embedsUserPersona: slots.user,
            };
          })()
        : undefined,
    });
    this.deferredSystem = undefined;
    this.meta = { ...this.meta, provider: model.provider, model: model.id, profile: model.toolProfile, effort: fitEffort(model, this.meta.effort) };
    if (!fresh) {
      this.deps.store.saveSystem(this.meta, this.system);
      this.deps.store.saveMeta(this.meta);
    }
    if (restoring) return;
    this.anchorTokens = this.estimatePrefix() + this.active().reduce((n, m) => n + estimateMessageTokens(m), 0);
    this.sinceAnchor = 0;
    this.refreshUsage();
  }

  active(): Message[] {
    return this.messages.slice(this.activeStart);
  }

  protected refreshPrefixCache() {
    if (
      this.prefixTokenCache &&
      this.prefixTokenCache.system === this.system &&
      this.prefixTokenCache.specs === this.specs &&
      this.prefixTokenCache.presetTokens === this.presetTokens
    ) {
      return this.prefixTokenCache;
    }
    const specsJson = JSON.stringify(this.specs);
    const entry = {
      system: this.system,
      specs: this.specs,
      presetTokens: this.presetTokens,
      base: estimateTokens(this.system) + estimateTokens(specsJson) + this.presetTokens,
      inbound: estimateInboundTokens(this.system) + estimateInboundTokens(specsJson) + this.presetTokens,
    };
    this.prefixTokenCache = entry;
    return entry;
  }

  protected estimatePrefix(): number {
    return this.refreshPrefixCache().base;
  }

  /** Who the agent and user play, kept as the words the session starts with. */
  protected usePersona(chosen: Persona | null, userChosen: Persona | null = null): void {
    this.meta = {
      ...this.meta,
      persona: chosen ? { name: chosen.name, text: personaText(chosen, userChosen?.name) } : undefined,
      userPersona: userChosen ? { name: userChosen.name, text: userPersonaText(userChosen, chosen?.name) } : undefined,
    };
  }

  protected usePreset(chosen: ActivePreset | null): void {
    this.preset = chosen;
    this.presetTokens = chosen ? estimateTokens(presetBulk(chosen.preset)) : 0;
    this.meta = { ...this.meta, preset: chosen ? { name: chosen.preset.name, scope: chosen.scope } : undefined };
  }

  /** Whether this model truly goes on from a trailing assistant message, at this effort. */
  protected continuesPrefill(): boolean {
    if (this.prefillRefused) return false;
    const { api } = this.deps.catalog.provider(this.model.provider);
    if (api === 'anthropic') return !thinksAt(this.model, this.meta.effort);
    return api === 'openai-chat' && !!this.model.quirks.prefill;
  }

  /** The messages of a request of the session's own loop: its history with the preset placed in it, and only there. */
  protected placed(messages: Message[]): ReturnType<typeof placePreset> & { turnStart: number } {
    const turnStart = this.turnStartIndex();
    if (!this.preset) return { messages, turnStart };
    const { preset } = this.preset;
    const personas = { persona: this.meta.persona, userPersona: this.meta.userPersona };
    const headMacro = macroContext(preset, this.id, this.meta.created || Date.now(), this.model.id, messages.slice(0, 1), personas);
    presetSystem(preset, headMacro);
    const tailMacro = { ...macroContext(preset, this.id, Date.now(), this.model.id, messages, personas), vars: headMacro.vars };
    const place = placePreset(messages, preset, tailMacro, {
      continues: this.continuesPrefill(),
      flatSystem: this.systemRefused,
      headMacro,
    });
    const idx = place.messages.indexOf(messages[turnStart]);
    return { ...place, turnStart: idx >= 0 ? idx : Math.max(0, place.messages.length - 1) };
  }

  get contextTokens(): number {
    if (!this.anchorTokens) this.restoreAnchor?.();
    return this.anchorTokens + this.calibrator.adjust(this.sinceAnchor);
  }

  estimatedContextTokens(): number { return this.contextTokens; }

  protected refreshUsage(): void {
    this.usage = { ...this.usage, contextTokens: this.contextTokens, contextWindow: this.budget.window, compactAt: this.budget.compactAt };
    this.emit({ type: 'usage', usage: this.usage });
  }

  /**
   * Fold a response's usage into the totals. For main-conversation requests (`estimatedInput` > 0)
   * the reported prompt size becomes the new anchor; what is appended afterwards is estimated.
   * `model` is the one that answered, which a side request can have chosen apart from the session's; every request
   * goes to the token log (Settings > Usage) with it.
   */
  protected recordUsage(u: Usage, estimatedInput: number, model: ModelInfo = this.model, kind: 'main' | 'side' = 'side', timing?: Pick<TokenEntry, 'ms' | 'waitMs' | 'hidden'>): void {
    const p = model.pricing;
    const uncached = Math.max(0, u.input - u.cacheRead - u.cacheWrite);
    const cost = p ? (uncached * p.input + u.cacheRead * (p.cacheRead ?? p.input * 0.1) + u.cacheWrite * (p.cacheWrite ?? p.input * 1.25) + u.output * p.output) / 1e6 : 0;
    const t = tokens(u);
    logTokens({ at: Date.now(), session: this.meta.id, ...(this.meta.parentId ? { parent: this.meta.parentId } : {}), cwd: this.meta.cwd, provider: model.provider, model: model.id, kind, role: this.meta.agentPurpose ?? this.role, ...t, cost, ...(t.input + t.output === 0 ? { unreported: true as const } : {}), ...timing });
    let lastSpeed = this.usage.lastSpeed;
    let streamTokens = this.usage.streamTokens ?? 0;
    let streamMs = this.usage.streamMs ?? 0;
    if (kind === 'main' && timing) {
      const sp = speedOf({ output: t.output, reasoning: t.reasoning, ...timing });
      if (sp) {
        streamTokens += sp.tokens;
        streamMs += sp.ms;
        lastSpeed = (sp.tokens / sp.ms) * 1000;
      } else if (timing.ms && timing.waitMs !== undefined) {
        // Shorter real replies (< 32 tokens or 200-500ms) still report a grounded instantaneous speed for the CLI HUD.
        const vis = timing.hidden ? Math.max(0, t.output - t.reasoning) : t.output;
        const dt = timing.ms - timing.waitMs;
        if (dt >= 200 && vis >= 6) {
          const rate = (vis / dt) * 1000;
          if (rate <= 5000) lastSpeed = rate;
        }
      }
    }
    this.usage = {
      ...this.usage,
      totalInput: this.usage.totalInput + u.input,
      totalOutput: this.usage.totalOutput + u.output,
      cacheRead: this.usage.cacheRead + u.cacheRead,
      cacheWrite: this.usage.cacheWrite + u.cacheWrite,
      cost: this.usage.cost + cost,
      requests: this.usage.requests + 1,
      ...(lastSpeed !== undefined ? { lastSpeed } : {}),
      ...(streamTokens > 0 && streamMs > 0 ? { streamTokens, streamMs } : {}),
    };
    try { this.deps.store.saveUsage(this.meta, this.usage); } catch { /* Retry at the next update. */ }
    if (u.input > 0 && estimatedInput > 0) {
      this.calibrator.observe(estimatedInput, u.input);
      this.anchorTokens = u.input;
      this.sinceAnchor = 0;
      this.mainRequests++;
    }
  }

  /** What a cached input token costs against a fresh one; 1 while nothing has come from a cache, as nothing is lost. */
  protected cachedShare(): number {
    return inferCachedShare(this.model, this.usage);
  }

  protected turnStartIndex(): number {
    const a = this.active();
    for (let i = a.length - 1; i >= 0; i--) if (a[i].role === 'user' && (a[i].origin === 'user' || a[i].origin === 'compaction')) return i;
    return 0;
  }

  /** Computer control: only when the user turned it on, on Windows, and never in a confined run, whose agent is
   *  under test and must not drive the user's desktop (the browser follows the same rule below). */
  protected get computerOn(): boolean {
    return !!this.config.computer && process.platform === 'win32' && !this.config.confine;
  }

  /** The name this session's tool surface gives a kind of tool (the goal tool is "goal" everywhere today). */
  protected toolName(kind: string): string {
    return this.bindings.find((b) => b.def.kind === kind)?.spec.name ?? kind;
  }

  protected binding(name: string): ToolBinding | undefined {
    return this.bindings.find((b) => b.spec.name === name) ?? this.bindings.find((b) => b.spec.name.toLowerCase() === name.toLowerCase());
  }

  protected sessionImageDiskStatus(s: SessionImageSnapshot): string {
    if (!s.sourcePath || !s.sourceSha256) return '';
    const abs = resolvePath(this.meta.cwd, s.sourcePath);
    try {
      if (!fs.existsSync(abs)) return `, deleted from disk since snapshot ("${s.sourcePath}")`;
      const cur = createHash('sha256').update(fs.readFileSync(abs)).digest('hex');
      if (cur !== s.sourceSha256) return `, modified on disk since snapshot (v1 snapshot in ${s.virtualPath}; current disk file at "${s.sourcePath}")`;
    } catch {
      /* ignore stat errors */
    }
    return '';
  }

  protected selectDetailedSessionImages(maxDetailed = 24): { detailed: SessionImageSnapshot[]; omitted: SessionImageSnapshot[] } {
    const list = this.allSessionImages();
    if (list.length <= maxDetailed) return { detailed: list, omitted: [] };
    const keepIds = new Set<string>();
    for (const s of list.filter((img) => img.origin === 'user').slice(-Math.min(10, Math.floor(maxDetailed / 2)))) {
      keepIds.add(s.id);
    }
    const reopened = [...this.imageReopenedAt.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 4)
      .map(([id]) => id);
    for (const id of reopened) if (keepIds.size < maxDetailed) keepIds.add(id);
    for (let i = list.length - 1; i >= 0 && keepIds.size < maxDetailed; i--) {
      keepIds.add(list[i].id);
    }
    return {
      detailed: list.filter((s) => keepIds.has(s.id)),
      omitted: list.filter((s) => !keepIds.has(s.id)),
    };
  }

  protected sessionImagesManifest(): string {
    const { detailed, omitted } = this.selectDetailedSessionImages(24);
    if (!detailed.length) return '';
    const lines: string[] = [];
    if (omitted.length) {
      lines.push(
        `- [Earlier ${omitted.length} tool/file snapshots (${omitted[0].id}..${omitted.at(-1)!.id}) already have stored notes in the session image registry; keep them out of <summary> unless actively referenced.]`,
      );
    }
    for (const s of detailed) {
      const src = s.sourcePath ? `file "${s.sourcePath}"` : s.origin === 'user' ? `user${s.name ? ` "${s.name}"` : ''}` : `tool ${s.toolName ?? 'image'}${s.name ? ` "${s.name}"` : ''}`;
      const dims = s.width && s.height ? `${s.width}×${s.height}` : s.mediaType;
      const kb = s.bytes ? `, ${Math.max(1, Math.round(s.bytes / 1024))} KB` : '';
      const disk = this.sessionImageDiskStatus(s);
      const hint = !s.digest ? this.imageHints.get(s.id)?.hint : undefined;
      const digest = s.digest ? ` | captured notes: ${s.digest}` : hint ? ` | context: ${hint}` : '';
      lines.push(`- [${s.id}] ${src} (${dims}${kb}${disk}) | reopen: ${s.virtualPath}${digest}`);
    }
    return `<session_images>\nEvery active/recent image registered in this session (raw pixels leave context after this summary; preserve key visual facts for new or active [img-NN] entries in an "Images" section inside <summary>, formatted "- [img-NN]: ..."):\n${lines.join('\n')}\n</session_images>`;
  }

  protected sessionImagesDirectory(): string {
    const { detailed, omitted } = this.selectDetailedSessionImages(24);
    if (!detailed.length) return '';
    const readName = this.toolName('read');
    const lines: string[] = [];
    if (omitted.length) {
      lines.push(
        `- Earlier session images (${omitted.length} snapshots, [${omitted[0].id}]–[${omitted.at(-1)!.id}]) remain in the session store — open any with ${this.readImageCallHint('.favilla/images/img-NN.png', true)} or search earlier notes with ${this.toolName('recall')}.`,
      );
    }
    for (const s of detailed) {
      const src = s.sourcePath ? `file "${s.sourcePath}"` : s.origin === 'user' ? `user${s.name ? ` "${s.name}"` : ''}` : `tool ${s.toolName ?? 'image'}${s.name ? ` "${s.name}"` : ''}`;
      const dims = s.width && s.height ? `${s.width}×${s.height}` : s.mediaType;
      const kb = s.bytes ? `, ${Math.max(1, Math.round(s.bytes / 1024))} KB` : '';
      const disk = this.sessionImageDiskStatus(s);
      const digest = s.digest ? ` | notes: ${s.digest}` : '';
      lines.push(`- [${s.id}] ${src} (${dims}${kb}${disk}) — open with ${this.readImageCallHint(s.virtualPath, true)}${digest}`);
    }
    return `Session images (raw pixels removed after summary; user attachments and earlier image reads are kept in the session store, not written to disk or temp folders — virtual paths below exist ONLY in the ${readName} tool, not on disk or in shell):\n${lines.join('\n')}`;
  }

  /** Maximum prompt tokens left for active context + new user turn after reserving output tokens and a 2% tokenizer margin. */
  protected safeInputCeiling(): number {
    const safety = Math.max(512, Math.floor(this.budget.window * 0.02));
    return Math.max(1024, this.budget.window - this.budget.outputReserve - safety);
  }

  /**
   * Upper bound on the prompt tokens an inbound user turn will occupy once `fitInboundText` clips oversized pastes.
   * When `rawTokens` exceeds what can fit unclipped after a compaction (`safeInputCeiling - summaryReserve -
   * minTailReserve - prefix`), `fitInboundText` clips the turn into `clipCeiling` either way; bounding the estimate
   * to half of `clipCeiling` (`0.4 * compactAt`, ~42k on 128k) avoids pre-compacting when active context still has
   * >=20% of `compactAt` free below `clipCeiling` (e.g. 46k or 61k on 128k) while still pre-compacting and keeping
   * recent rounds (`tailBudget > 0`) when active context truly leaves too little room.
   */
  protected unclippedInboundMax(): number {
    const summaryReserve = Math.max(4000, Math.floor(this.budget.window * 0.12));
    const minTailReserve = Math.floor(this.budget.window * 0.06);
    return this.safeInputCeiling() - summaryReserve - minTailReserve - this.calibrator.adjust(this.estimatePrefix());
  }

  protected boundedInboundTokens(rawTokens: number): number {
    if (rawTokens <= this.unclippedInboundMax()) return rawTokens;
    const clipCeiling =
      this.config.autoCompact === false
        ? this.safeInputCeiling()
        : Math.min(this.safeInputCeiling(), Math.floor(this.budget.compactAt * 0.8));
    return Math.floor(clipCeiling * 0.5);
  }

  /** Estimated prompt tokens an incoming turn will add after `fitInboundText` bounds oversized user pastes. */
  protected incomingEstimate(text: string, images: ImagePart[], clippable = true, precomputedTextTokens?: number): number {
    const imgTokens = images.reduce((n, img) => n + estimateImageTokens(img), 0);
    const textTokens =
      precomputedTextTokens ?? Math.max(this.calibrator.adjust(estimateTokens(text)), estimateInboundTokens(text));
    const rawTotal = textTokens + this.calibrator.adjust(imgTokens + 160);
    return clippable ? this.boundedInboundTokens(rawTotal) : rawTotal;
  }

  protected inboundStaticPrefixTokens(): number {
    return this.refreshPrefixCache().inbound;
  }

  protected inboundUsedTokens(extraTokens: number, estRaw: number): number {
    const activeTokens = this.active().reduce((n, m) => n + estimateMessageTokens(sendable(m)), 0);
    const rawActive = this.estimatePrefix() + activeTokens;
    // On Turn 1 (before Calibrator observes a provider response), `estimatePrefix()` (~chars/3.8) undercounts JSON
    // tool schemas by ~4k tokens on DeepSeek/cl100k; include `estimateInboundTokens` on the static prefix whenever the
    // incoming turn is large enough to approach the ceiling so tool-schema growth deducts 1-for-1 from `availTokens`.
    const inboundActive = estRaw > 4_096 ? this.inboundStaticPrefixTokens() + activeTokens : 0;
    return Math.max(this.contextTokens, this.calibrator.adjust(rawActive), inboundActive) + extraTokens + 64;
  }

  /**
   * When a single inbound user message would push the prompt past `safeInputCeiling()` even after pre-compacting prior
   * turns (or on Turn 1 when nothing can be compacted yet), store 100% of the unmodified text in `BlobStore` (`textBlob`)
   * so `recall` and `userWords` keep every character, and clip the in-context text (`75% head + recall marker + 25% tail`).
   */
  protected fitInboundText(rawText: string, extraTokens: number, messageIndex: number, precomputedRawTokens?: number): { text: string; textBlob?: string } {
    if (!rawText) return { text: rawText };
    const estText = (s: string) => Math.max(this.calibrator.adjust(estimateTokens(s)), estimateInboundTokens(s));
    const estRaw = precomputedRawTokens ?? estText(rawText);
    const usedTokens = this.inboundUsedTokens(extraTokens, estRaw);
    const hardAvail = Math.max(256, this.safeInputCeiling() - usedTokens);
    if (estRaw <= hardAvail) return { text: rawText };

    // Leave 20% working runway below `compactAt` (~21k tokens on a 128k window) when clipping an oversized message so
    // a full-size `recall` (~8k dense tokens) plus several read/edit/shell steps reuse the cached prefix without
    // immediately crossing `compactAt`. When active context already sits near `compactAt` (e.g. `autoCompact === false`),
    // fall back to `hardAvail` rather than clamping `clipCeiling - usedTokens` down to 256 tokens.
    const clipCeiling =
      this.config.autoCompact === false
        ? this.safeInputCeiling()
        : Math.min(this.safeInputCeiling(), Math.floor(this.budget.compactAt * 0.8));
    const minClipRoom = Math.min(hardAvail, Math.max(2_048, Math.floor(this.budget.compactAt * 0.15)));
    const targetAvail = clipCeiling - usedTokens >= minClipRoom ? clipCeiling - usedTokens : hardAvail;
    const availTokens = Math.max(256, Math.min(hardAvail, targetAvail));
    const textBlob = this.deps.store.blobs.put(rawText);
    const charsPerToken = rawText.length / Math.max(1, estRaw);
    const recallName = this.toolName('recall');
    const leadingTrim = rawText.length - rawText.trimStart().length;
    const buildClipped = (budgetChars: number): string => {
      const markerReserve = 220;
      const bodyBudget = Math.max(160, budgetChars - markerReserve);
      const headLen = Math.min(rawText.length, Math.max(120, Math.floor(bodyBudget * 0.75)));
      const tailLen = Math.min(rawText.length - headLen, Math.max(40, bodyBudget - headLen));
      const omitted = rawText.length - headLen - tailLen;
      if (omitted <= 0) return rawText;
      const recallFrom = Math.max(0, headLen - leadingTrim);
      const marker = `\n\n[… ${omitted} chars omitted so this message fits the context window; the full ${rawText.length}-char message is saved in session history — call ${recallName} with message=${messageIndex}, from=${recallFrom} (or message=${messageIndex}, query="...") to read any omitted part …]\n\n`;
      return `${rawText.slice(0, headLen)}${marker}${tailLen > 0 ? rawText.slice(rawText.length - tailLen) : ''}`;
    };

    let targetChars = Math.max(320, Math.floor(availTokens * charsPerToken * 0.96));
    let clipped = buildClipped(targetChars);
    for (let pass = 0; pass < 4; pass++) {
      const est = estText(clipped);
      if (est <= availTokens || targetChars <= 320) break;
      targetChars = Math.max(320, Math.floor(targetChars * (availTokens / est) * 0.96));
      clipped = buildClipped(targetChars);
    }
    return clipped.length < rawText.length ? { text: clipped, textBlob } : { text: rawText };
  }

  contextReport(): ContextReport {
    const parts = { system: estimateTokens(this.system), tools: estimateTokens(JSON.stringify(this.specs)), summary: 0, conversation: 0, reasoning: 0, outputs: 0, cut: 0 };
    let outputs = 0;
    let cut = 0;
    for (const m of this.active()) {
      const sent = sendable(m);
      for (const p of sent.parts) {
        const n = estimatePartTokens(p);
        if (p.type === 'tool_result') {
          if (p.pruned) {
            parts.cut += n;
            cut++;
          } else {
            parts.outputs += n;
            outputs++;
          }
        } else if (p.type === 'reasoning') parts.reasoning += n;
        else if (m.origin === 'compaction') parts.summary += n;
        else parts.conversation += n;
      }
    }
    const sum = Object.values(parts).reduce((a, b) => a + b, 0);
    const scale = sum > 0 ? this.contextTokens / sum : 1;
    const scaled = Object.fromEntries(Object.entries(parts).map(([k, v]) => [k, Math.round(v * scale)])) as ContextReport['parts'];
    return {
      tokens: this.contextTokens,
      window: this.budget.window,
      nativeWindow: this.model.windowAssumed ? this.budget.window : this.model.nativeWindow ?? this.budget.window,
      compactAt: this.budget.compactAt,
      pruneAt: Math.round(this.budget.window * PRUNE_AT),
      parts: scaled,
      outputs,
      cut,
      compactions: this.messages.filter((m) => m.origin === 'compaction').length,
    };
  }
}
