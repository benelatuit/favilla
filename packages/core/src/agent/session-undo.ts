import type { FavillaConfig } from '../config/config';
import type { Message, SessionMeta, ToolCallPart, TurnEndReason } from '../types';
import type { ToolContext } from '../tools/types';
import type { FileTracker } from '../tools/filestate';
import { useCheckpoint } from '../tools/profiles';
import { type Change, type Checkpoints } from './checkpoints';
import { sameContent } from '../util/file-content';
import { newId } from '../util/id';
import { displayPath } from '../util/paths';

export class PointUndoError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

export interface SessionUndoHost {
  readonly config: FavillaConfig;
  readonly role: string;
  readonly meta: SessionMeta;
  readonly checkpoints: Checkpoints;
  readonly messages: readonly Message[];
  readonly files: FileTracker;
  readonly notes: string[];
  readonly busy: boolean;
  readonly awaitingModel: boolean;
  readonly status: string;
  readonly coldRequest: boolean;
  readonly turn: string;
  readonly controller: AbortController | null;
  readonly toolsReady?: AbortController;
  readonly pointTaken?: Promise<unknown>;
  readonly pointEnd: Promise<unknown>;
  readonly background: ReadonlyMap<string, unknown>;
  readonly tasks: ReadonlyMap<string, unknown>;
  readonly shadowWork: ReadonlySet<Promise<void>>;
  running: Promise<void> | null;
  pointUndo?: Promise<void>;
  toolContext(call: ToolCallPart, signal: AbortSignal): ToolContext;
  harnessMessage(text: string): Message;
  push(m: Message): void;
  afterTurn(reason: TurnEndReason): Promise<void> | undefined;
}

export async function runUndoModelRestore(host: SessionUndoHost, point: string) {
  if (!host.checkpoints.canRestore || host.config.guard?.mode === 'block' || host.role !== 'main' || host.meta.mode === 'plan') {
    throw new PointUndoError(403, 'File restores are disabled in this session.');
  }
  if (host.pointUndo || ((host.running || host.busy) && (!host.awaitingModel || host.status !== 'running' || host.coldRequest))) {
    throw new PointUndoError(409, 'Wait for the current operation to finish before undoing a restore.');
  }
  let source: { paths: string[]; turn: string } | undefined;
  for (const m of host.messages) {
    if (m.undonePoint === point) throw new PointUndoError(409, 'This restore has already been undone.');
    for (const p of m.parts) {
      if (p.type === 'tool_result' && p.restore && !p.isError) {
        if (source && p.restore.point === point) throw new PointUndoError(409, 'This restore point has already been used.');
        if (p.restore.undoPoint === point && m.turn) source = { paths: p.restore.restored, turn: m.turn };
      }
    }
  }
  if (!source) throw new PointUndoError(404, 'No model restore returned this undo point in this session.');
  const { paths, turn } = source;
  const idle = !host.running;
  const work = (async () => {
    host.toolsReady?.abort();
    await (host.pointTaken ?? host.pointEnd);
    const ctx = host.toolContext({ type: 'tool_call', id: newId('undo'), name: 'checkpoint', input: {} }, host.controller?.signal ?? new AbortController().signal);
    ctx.turn = host.turn || turn;
    const result = await useCheckpoint({ action: 'restore', point, paths }, ctx);
    const restored = result.restored!;
    const skipped = result.skipped!;
    host.push({
      ...host.harnessMessage(
        `The user undid the model restore using point ${point}. Restored: ${JSON.stringify(restored)}. Skipped: ${JSON.stringify(skipped)}. Read restored files again before editing them.`,
      ),
      turn: ctx.turn,
      undonePoint: point,
    });
    return { restored, skipped };
  })();
  host.pointUndo = work
    .then(() => {}, () => {})
    .finally(() => {
      host.pointUndo = undefined;
    });
  if (idle) {
    host.running = host.pointUndo
      .finally(() => {
        host.running = null;
      })
      .then(() => host.afterTurn('done'));
  }
  return work;
}

export async function runUndoSessionFiles(host: SessionUndoHost, turn: string): Promise<string[]> {
  const checkIdle = () => {
    if (host.busy || host.running) throw new Error('Wait for the current turn to finish.');
    if (host.background.size || host.tasks.size || host.shadowWork.size) {
      throw new Error('Wait for background work to finish or stop it before undoing file changes.');
    }
  };
  checkIdle();
  await host.pointEnd;
  checkIdle();
  const work = host.checkpoints
    .revertFrom(turn)
    .then((restored) => {
      for (const f of restored) host.files.forget(f);
      if (restored.length) {
        host.notes.push(`The user reverted file changes: ${restored.map((f) => displayPath(host.meta.cwd, f)).join(', ')}. Read files again before relying on earlier content.`);
      }
      return restored;
    })
    .finally(() => {
      host.running = null;
    });
  host.running = work.then(
    () => host.afterTurn('done'),
    () => host.afterTurn('error'),
  );
  return work;
}

export function shownTurnChanges(cwd: string, changes: Change[]) {
  return changes.filter((c) => !sameContent(c.before, c.after)).map((c) => ({ ...c, path: displayPath(cwd, c.path) }));
}
