/**
 * Messages being written: pieces of a stream joined into their drafts, and pieces that came ahead of the text before
 * them held as tails until it arrives.
 */

import type { Draft, DraftPart, StreamDraft } from '../types';
import type { DraftTails, HeldPart, Live, StreamPiece } from './types';

export function replaceTails(tails: DraftTails, id: string, held?: Map<number, HeldPart>): DraftTails {
  if (!held?.size && !tails.has(id)) return tails;
  const next = new Map(tails);
  if (held?.size) next.set(id, held);
  else next.delete(id);
  return next;
}

function holdPart(before: HeldPart | undefined, piece: HeldPart): HeldPart {
  if (!before) return piece;
  const [first, last] = before.at <= piece.at ? [before, piece] : [piece, before];
  const end = first.at + first.text.length;
  // With two holes, keep the later run: the next view must reach it before recovery is complete.
  if (end < last.at) return last;
  return { ...last, at: first.at, text: first.text + last.text.slice(end - last.at), name: last.name ?? first.name };
}

function appendTail(shown: DraftPart, tail: HeldPart): DraftPart {
  const rest = tail.text.slice(shown.text.length - tail.at);
  return { ...shown, text: shown.text + rest, name: rest ? tail.name ?? shown.name : shown.name ?? tail.name };
}

export function mergeDraftParts(draft: Draft, snapshot: StreamDraft['parts'], tails?: Map<number, HeldPart>) {
  const parts = new Map(draft.parts);
  for (const p of snapshot) {
    const shown = parts.get(p.index);
    if (!shown || p.text.length > shown.text.length) parts.set(p.index, { kind: p.kind, text: p.text, name: p.kind === 'tool' ? p.name : undefined });
  }
  const held = new Map(tails);
  for (const [index, tail] of held) {
    const shown = parts.get(index) ?? { kind: tail.kind, text: '' };
    if (tail.at > shown.text.length) continue;
    parts.set(index, appendTail(shown, tail));
    held.delete(index);
  }
  return { draft: { ...draft, parts }, held };
}

export function applyStreamPiece(l: Live, e: StreamPiece): Live {
  const { messageId, index, at } = e;
  const draft = l.drafts.get(messageId);
  const kind = e.type === 'stream.text' ? 'text' : e.type === 'stream.reasoning' ? 'reasoning' : 'tool';
  const shown = draft?.parts.get(index) ?? { kind, text: '' };
  const name = e.type === 'stream.tool' ? e.name ?? shown.name : shown.name;
  const tails = l.draftTails.get(messageId);
  if (at !== undefined && (!draft || at > shown.text.length)) {
    const held = new Map(tails);
    held.set(index, holdPart(held.get(index), { at, kind, text: e.delta, name }));
    return { ...l, draftTails: replaceTails(l.draftTails, messageId, held) };
  }
  if (!draft) return l;

  let part: DraftPart = { ...shown, text: shown.text + (at === undefined ? e.delta : e.delta.slice(shown.text.length - at)), name };
  let draftTails = l.draftTails;
  const tail = tails?.get(index);
  if (at !== undefined && tail && tail.at <= part.text.length) {
    part = appendTail(part, tail);
    const held = new Map(tails);
    held.delete(index);
    draftTails = replaceTails(draftTails, messageId, held);
  }
  const parts = new Map(draft.parts);
  parts.set(index, part);
  const drafts = new Map(l.drafts);
  drafts.set(messageId, { ...draft, parts });
  return { ...l, drafts, draftTails };
}

export function removeDraft(l: Live, id: string): Live {
  const drafts = new Map(l.drafts);
  drafts.delete(id);
  return { ...l, drafts, draftTails: replaceTails(l.draftTails, id) };
}

export function mergeServerDraft(live: Live, view: StreamDraft | null, latest?: string): Pick<Live, 'drafts' | 'draftTails'> {
  const id = latest ?? view?.messageId;
  if (!id) return { drafts: new Map(), draftTails: new Map() };
  let draft = live.drafts.get(id);
  let held = live.draftTails.get(id);
  if (view?.messageId === id) {
    ({ draft, held } = mergeDraftParts(draft ?? { id, parts: new Map() }, view.parts, held));
  }
  return { drafts: new Map(draft ? [[id, draft]] : []), draftTails: new Map(held?.size ? [[id, held]] : []) };
}
