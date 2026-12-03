import { ATTACHED, attachedPart, pastedBlock } from '@favilla/core/prompt/attached';
import type { Picture } from './attach';
import type { Message } from './types';

/**
 * One thing a sent message carried after its words: a long paste, an element pointed at in a preview (with the block it
 * was written as), or everything from the first piece that is neither, kept as written (the files the terminal
 * attaches for an @ name, what was run there with !).
 */
export type Attached =
  | { kind: 'paste'; text: string }
  | { kind: 'element'; block: string; name: string; meta?: string; selector: string }
  | { kind: 'rest'; block: string };

const PASTED = /^<pasted name="Pasted text \d+" lines="(\d+)">$/;
const ELEMENT = /^<element page="[^"]*" selector="([^"]*)" label="([^"]*)">$/;
const unattr = (s: string) => s.replace(/&lt;/g, '<').replace(/&quot;/g, '"').replace(/&amp;/g, '&');

/** A pointed element's label (lib/point.ts pointedLabel), as its chip shows it: the start of its words over its tag. */
export function labelParts(label: string): { name: string; meta?: string } {
  const cut = label.indexOf(' · ');
  return cut < 0 ? { name: label } : { name: label.slice(cut + 3), meta: label.slice(0, cut) };
}

/**
 * What a sent message carried after its words, piece by piece, to be changed and sent again: the part the server
 * attaches again when the message goes unchanged (runtime.branch reads the first text the user wrote), and its
 * pieces, each parted from the next by an empty line as the composer and the terminal write them. `pieces` is
 * undefined when they do not join back into the part byte for byte: then none of it is offered to change.
 */
export function attachedPieces(m: Message): { part: string; pieces: Attached[] | undefined } {
  const said = m.parts.find((p) => p.type === 'text' && !p.synthetic) as { text: string } | undefined;
  const part = said ? attachedPart(said.text) : '';
  if (!part) return { part, pieces: [] };
  const lines = part.split('\n');
  const pieces: Attached[] = [];
  const written: string[] = [];
  for (let i = 0; i < lines.length; ) {
    // A paste ends where its tag's line count says, so a closing tag or a block inside it stays inside it.
    const n = Number(PASTED.exec(lines[i])?.[1] ?? 0);
    const el = n ? null : ELEMENT.exec(lines[i]);
    const end = n ? (lines[i + n + 1] === '</pasted>' ? i + n + 1 : -1) : el ? lines.indexOf('</element>', i + 1) : -1;
    if (end < 0) {
      const block = lines.slice(i).join('\n');
      pieces.push({ kind: 'rest', block });
      written.push(block);
      break;
    }
    const block = lines.slice(i, end + 1).join('\n');
    if (n) pieces.push({ kind: 'paste', text: lines.slice(i + 1, end).join('\n') });
    else pieces.push({ kind: 'element', block, selector: unattr(el![1]), ...labelParts(unattr(el![2])) });
    written.push(block);
    i = end + 2;
    // The next piece comes after one empty line; anything else is not a part these pieces write again.
    if (end + 1 < lines.length && (lines[end + 1] !== '' || i === lines.length)) return { part, pieces: undefined };
  }
  return { part, pieces: written.join('\n\n') === part ? pieces : undefined };
}

/**
 * The message as it goes again: the words, then the pieces in their order, the pastes numbered again from 1. For a
 * message the composer wrote, elements before pastes, it is what the composer writes (lib/paste.ts withAttached).
 */
export function resendText(words: string, pieces: Attached[]): string {
  let n = 0;
  const blocks = pieces.map((p) => (p.kind === 'paste' ? pastedBlock(p.text, ++n) : p.block));
  return blocks.length ? `${words}${ATTACHED}${blocks.join('\n\n')}` : words;
}

/** What the editor holds of a sent message: its words, what it carried, and its pictures, those that stay and those added. */
export type Edited = {
  draft: string;
  /** From attachedPieces: as sent. */
  part: string;
  sent: Attached[] | undefined;
  /** As the editor has them now; none when the pieces sent could not be told apart. */
  pieces: Attached[];
  /** How many pictures the message had, the places among them of those that stay, and those the page could not load. */
  pictures: number;
  kept: number[];
  gone: ReadonlySet<number>;
  /** Pictures put in while it was edited, to go after those that stay. */
  added: Picture[];
};

/** A picture of the fork request: one the message had, by its place among its pictures, or a new one with its data. */
export type ForkPicture = { keep: number } | Picture;

/** Whether the edited message has anything to send. */
export const resendable = (e: Edited) => !!e.draft.trim() || e.kept.length > 0 || e.added.length > 0 || (e.sent ? e.pieces.length > 0 : !!e.part);

/**
 * The fork request's message for an edited message sent again. With what it carried as sent and no picture added, its
 * words alone: the server attaches it again as it was. Otherwise the whole message, the pictures that stay by their
 * places among the message's pictures, then those added with their data; a picture the page could not load goes by
 * its place too, for the server to say whether it has it.
 */
export function resendBody(e: Edited): { text: string; images?: ForkPicture[] } {
  const words = e.draft.trim();
  const same = !e.added.length && e.kept.length === e.pictures && !e.kept.some((i) => e.gone.has(i)) && (!e.sent || (e.pieces.length === e.sent.length && e.pieces.every((p, i) => p === e.sent![i])));
  if (same && words) return { text: e.draft };
  const text = e.sent ? resendText(words, e.pieces) : e.part ? `${words}${ATTACHED}${e.part}` : words;
  return { text, images: [...e.kept.map((keep) => ({ keep })), ...e.added.map(({ mediaType, data, name }) => ({ mediaType, data, name }))] };
}

/** The server's refusal of a picture of the message it no longer has (POST /sessions/:id/fork with images). */
export const pictureRefused = (e: unknown) => e instanceof Error && (e as Error & { status?: number }).status === 400 && /^(?:Invalid image index|No such original image)\.$/.test(e.message);

/**
 * A sent message as the editor holds it opened and not changed: what Send again under its card sends, the words alone
 * when there are any (the server attaches what it carried as before), every picture by its place otherwise.
 */
export function asSent(m: Message, words: string): Edited {
  const { part, pieces } = attachedPieces(m);
  const pictures = m.parts.filter((p) => p.type === 'image').length;
  return { draft: words, part, sent: pieces, pieces: pieces ?? [], pictures, kept: Array.from({ length: pictures }, (_, i) => i), gone: new Set(), added: [] };
}
