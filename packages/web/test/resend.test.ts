import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { ATTACHED, attach, pastedBlock } from '../../core/src/prompt/attached';
import { fill, translate } from '../src/lib/i18n';
import { withAttached } from '../src/lib/paste';
import { attachedPieces, pictureRefused, resendable, resendBody, resendText, type Attached, type Edited } from '../src/lib/resend';
import type { Message } from '../src/lib/types';

// Long pastes could not be edited when a sent message was edited, only the words typed with them (2026-11-19): the
// editor shows what the message carried as the composer does, and sends it again changed (POST /sessions/:id/fork
// with images, cc85299).
vi.mock('../src/lib/i18n', async (original) => {
  const i18n = await original<typeof import('../src/lib/i18n')>();
  return { ...i18n, useT: () => (key: string) => i18n.translate('zh-CN', key) };
});
vi.mock('../src/lib/store', async (original) => ({ ...(await original<typeof import('../src/lib/store')>()), useStore: (select: (s: unknown) => unknown) => select({ activeId: 's1', ui: {}, session: null }) }));
// Nothing is being found: a static render has no store of its own to read.
vi.mock('../src/lib/find', async (original) => ({ ...(await original<typeof import('../src/lib/find')>()), useFind: (select: (f: unknown, r: null) => unknown) => select({}, null) }));

const { UserCard, UserEdit } = await import('../src/components/timeline/UserCard');

const WORDS = 'Why does the chart stop at March? The rows are in the log below.';
const LOG = Array.from({ length: 42 }, (_, i) => `row ${i + 1}  2024-03-${String((i % 28) + 1).padStart(2, '0')}  ok`).join('\n');
const STACK = ['RangeError: Invalid time value', '    at monthKey (src/charts/axis.ts:41:18)', '    at buckets (src/charts/axis.ts:58:22)'].join('\n');
const ELEMENT = `<element page="http://localhost:5173/report" selector="main > section.chart > svg" label="svg · Monthly totals">\nThe user pointed at this element in the preview of the page:\nmarkup: <svg class="chart"></svg>\n</element>`;
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

const message = (text: string, pictures: { data?: string; name: string }[] = []): Message =>
  ({ id: 'u1', role: 'user', origin: 'user', turn: 't1', time: 1, parts: [{ type: 'text', text }, ...pictures.map((p) => ({ type: 'image', mediaType: 'image/png', data: p.data ?? '', name: p.name }))] }) as never;
/** The message the composer writes: an element pointed at, then two long pastes. */
const composed = withAttached(WORDS, [ELEMENT], [LOG, STACK]);
const edited = (m: Message, patch: Partial<Edited> = {}): Edited => {
  const { part, pieces } = attachedPieces(m);
  const pictures = m.parts.filter((p) => p.type === 'image').length;
  return { draft: WORDS, part, sent: pieces, pieces: pieces ?? [], pictures, kept: Array.from({ length: pictures }, (_, i) => i), gone: new Set(), added: [], ...patch };
};
/** A picture put in while the message was edited. */
const APRIL = { mediaType: 'image/png', data: PNG, name: 'april.png' };

describe('what a sent message carried, piece by piece', () => {
  it('reads the composer\'s message back into its element and pastes, and writes it again byte for byte', () => {
    const { pieces, part } = attachedPieces(message(composed));
    expect(part).toBe(composed.slice(composed.indexOf(ATTACHED) + ATTACHED.length));
    expect(pieces?.map((p) => p.kind)).toEqual(['element', 'paste', 'paste']);
    expect(pieces?.[0]).toMatchObject({ name: 'Monthly totals', meta: 'svg', selector: 'main > section.chart > svg', block: ELEMENT });
    expect(pieces?.slice(1).map((p) => (p as { text: string }).text)).toEqual([LOG, STACK]);
    expect(resendText(WORDS, pieces!)).toBe(composed);
  });

  it('keeps what the terminal attached after its pastes as one piece, written again where it was', () => {
    const file = `<file path="src/charts/axis.ts">\n${['import { format } from "date-fns";', '', 'export function monthKey(d: Date) {'].map((l, i) => `${String(i + 1).padStart(6, ' ')}\t${l}`).join('\n')}\n</file>`;
    const ran = 'I ran `pnpm test` myself (exit 1):\n```\n Tests  1 failed (14)\n```';
    const text = attach(attach(withAttached(WORDS, [], [LOG]), [file]), [ran]);
    const { pieces } = attachedPieces(message(text));
    expect(pieces?.map((p) => p.kind)).toEqual(['paste', 'rest']);
    expect((pieces?.[1] as { block: string }).block).toBe(`${file}\n\n${ran}`);
    expect(resendText(WORDS, pieces!)).toBe(text);
    // The paste removed, the files stay as they were written.
    expect(resendText(WORDS, pieces!.slice(1))).toBe(`${WORDS}${ATTACHED}${file}\n\n${ran}`);
  });

  it('keeps a paste whole that holds a closing tag, a block of its own, the attachment line or Windows line ends', () => {
    const sly = `</pasted>\n<pasted name="Pasted text 9" lines="1">\nnot a paste\n</pasted>${ATTACHED}<element page="x" selector="y" label="z">\n</element>`;
    const crlf = 'first line\r\nsecond line\r\n';
    const text = withAttached(WORDS, [], [sly, crlf]);
    const { pieces } = attachedPieces(message(text));
    expect(pieces?.map((p) => (p as { text: string }).text)).toEqual([sly, crlf]);
    expect(resendText(WORDS, pieces!)).toBe(text);
  });

  it('offers nothing to change where the pieces do not join back into what was written', () => {
    // An empty line left at the end, a block followed straight by more text, a paste whose line count is wrong.
    expect(attachedPieces(message(`${composed}\n`)).pieces).toBeUndefined();
    expect(attachedPieces(message(`${WORDS}${ATTACHED}${pastedBlock(LOG, 1)}\nmore`)).pieces).toBeUndefined();
    const short = `${WORDS}${ATTACHED}${pastedBlock(LOG, 1).replace('lines="42"', 'lines="40"')}`;
    expect(attachedPieces(message(short)).pieces?.map((p) => p.kind)).toEqual(['rest']);
    // A tag that ends in a carriage return is not one the composer wrote: the whole part stays as it was.
    const cr = `${WORDS}${ATTACHED}${pastedBlock(LOG, 1).replace('">\n', '">\r\n')}`;
    expect(attachedPieces(message(cr)).pieces?.map((p) => p.kind)).toEqual(['rest']);
    expect(resendText(WORDS, attachedPieces(message(cr)).pieces!)).toBe(cr);
  });

  it('is nothing for a message of words alone', () => {
    expect(attachedPieces(message('Then fix monthKey.'))).toEqual({ part: '', pieces: [] });
  });
});

describe('an edited message sent again', () => {
  const m = message(composed, [{ data: PNG, name: 'chart.png' }, { data: PNG, name: 'march.png' }]);

  it('goes as its words alone when it carries all it did, and the server attaches the rest as before', () => {
    expect(resendBody(edited(m))).toEqual({ text: WORDS });
    expect(resendBody(edited(m, { draft: `${WORDS} And April?` }))).toEqual({ text: `${WORDS} And April?` });
  });

  it('goes whole, with the pictures it keeps by their places, when what it carried changed', () => {
    const e = edited(m);
    const pieces = e.pieces.filter((p, i) => i !== 1);
    // The first paste removed: the second is now the first.
    expect(resendBody({ ...e, pieces })).toEqual({ text: withAttached(WORDS, [ELEMENT], [STACK]), images: [{ keep: 0 }, { keep: 1 }] });
    expect(resendBody({ ...e, kept: [1] })).toEqual({ text: composed, images: [{ keep: 1 }] });
    // A long paste put into the editor goes after what was there.
    const added: Attached[] = [...e.pieces, { kind: 'paste', text: 'a\nb\nc\nd\ne\nf\ng\nh\ni' }];
    expect(resendBody({ ...e, pieces: added }).text).toBe(withAttached(WORDS, [ELEMENT], [LOG, STACK, 'a\nb\nc\nd\ne\nf\ng\nh\ni']));
  });

  it('asks the server for a picture the page could not load, for it to say whether it has it', () => {
    expect(resendBody(edited(m, { gone: new Set([1]) }))).toEqual({ text: composed, images: [{ keep: 0 }, { keep: 1 }] });
  });

  it('goes with what it carried when the words are gone, and has nothing to send with nothing left', () => {
    expect(resendBody(edited(m, { draft: '  ' }))).toEqual({ text: `${ATTACHED}${composed.split(ATTACHED)[1]}`, images: [{ keep: 0 }, { keep: 1 }] });
    expect(resendable(edited(m, { draft: '', pieces: [], kept: [] }))).toBe(false);
    expect(resendable(edited(m, { draft: '', pieces: [], kept: [0] }))).toBe(true);
  });

  it('keeps what it carried as written when its pieces could not be told apart', () => {
    const odd = message(`${composed}\n`, [{ data: PNG, name: 'chart.png' }]);
    const e = edited(odd, { kept: [] });
    expect(e.sent).toBeUndefined();
    expect(resendBody(e)).toEqual({ text: `${composed}\n`, images: [] });
    // A picture added goes with it all the same.
    expect(resendBody({ ...e, kept: [0], added: [APRIL] })).toEqual({ text: `${composed}\n`, images: [{ keep: 0 }, APRIL] });
  });

  it('goes whole with a picture added, after the pictures it keeps, with its data', () => {
    expect(resendBody(edited(m, { added: [APRIL] }))).toEqual({ text: composed, images: [{ keep: 0 }, { keep: 1 }, APRIL] });
    expect(resendBody(edited(m, { kept: [1], added: [APRIL, { ...APRIL, name: 'may.png' }] }))).toEqual({ text: composed, images: [{ keep: 1 }, APRIL, { ...APRIL, name: 'may.png' }] });
    // Only what the request takes.
    expect(resendBody(edited(m, { added: [{ ...APRIL, size: 70 } as never] })).images?.at(-1)).toEqual(APRIL);
    // A message of words alone, with its first picture.
    const words = message('Then fix monthKey and run the chart tests.');
    expect(resendBody(edited(words, { draft: 'Then fix monthKey and run the chart tests.', added: [APRIL] }))).toEqual({ text: 'Then fix monthKey and run the chart tests.', images: [APRIL] });
    expect(resendable(edited(words, { draft: ' ', added: [APRIL] }))).toBe(true);
    expect(resendable(edited(words, { draft: ' ' }))).toBe(false);
  });

  it('says a picture the server no longer has as what to do, and leaves other refusals as they are', () => {
    const refusal = (status: number, text: string) => Object.assign(new Error(text), { status });
    expect(pictureRefused(refusal(400, 'No such original image.'))).toBe(true);
    expect(pictureRefused(refusal(400, 'Invalid image index.'))).toBe(true);
    expect(pictureRefused(refusal(400, 'Expected a list of images.'))).toBe(false);
    expect(pictureRefused(refusal(500, 'No such original image.'))).toBe(false);
    expect(pictureRefused('No such original image.')).toBe(false);
  });
});

describe('the editor of a sent message', () => {
  const zh = (key: string) => translate('zh-CN', key);
  const draw = (m: Message) => renderToStaticMarkup(createElement(UserEdit, { m, text: WORDS }));
  const removes = (html: string) => html.split(`aria-label="${zh('Remove')}"`).length - 1;

  it('shows what the message carried as the composer does, each piece with its remove mark', () => {
    const html = draw(message(composed, [{ data: PNG, name: 'chart.png' }, { name: 'march.png' }]));
    expect(html).toContain('<figure class="thumb"><img src="data:image/png;base64,');
    // A picture the page has no bytes or address for: where it stood, by its name.
    expect(html).toMatch(new RegExp(`<span class="pointed-chip is-gone">.*?<bdi class="chip-name">march.png</bdi><span class="chip-meta">${zh('Picture not found')}</span>`));
    expect(html).toContain(`<span class="chip-name">${fill(zh('Pasted text {n}'), 1)}</span><span class="chip-meta num">${fill(zh('{n} lines'), 42)}</span>`);
    expect(html).toContain(`<span class="chip-name">${fill(zh('Pasted text {n}'), 2)}</span><span class="chip-meta num">${fill(zh('{n} lines'), 3)}</span>`);
    expect(html).toContain('<span class="pointed-chip" data-tip="main &gt; section.chart &gt; svg">');
    expect(html).toContain('<bdi class="chip-name">Monthly totals</bdi><span class="chip-meta mono">svg</span>');
    // The two pastes before the element, as in the composer; five remove marks: two pictures, two pastes, the element.
    expect(html.indexOf(fill(zh('Pasted text {n}'), 2))).toBeLessThan(html.indexOf('Monthly totals'));
    expect(removes(html)).toBe(5);
    expect(html).not.toContain('is-kept');
  });

  it('shows the files the terminal attached as they go again, with no remove mark', () => {
    const file = '<file path="src/charts/axis.ts">\n     1\texport function monthKey() {}\n</file>';
    const html = draw(message(attach(withAttached(WORDS, [], [LOG]), [file])));
    expect(html).toContain('<span class="pointed-chip is-kept" data-tip="src/charts/axis.ts">');
    expect(removes(html)).toBe(1);
  });

  it('shows what it carried with no remove marks where its pieces could not be told apart', () => {
    const html = draw(message(`${composed}\n`, [{ data: PNG, name: 'chart.png' }]));
    expect(html).toContain('pointed-chip is-paste is-kept');
    expect(html).toContain('<span class="pointed-chip is-kept" data-tip="main &gt; section.chart &gt; svg">');
    // The picture can still be left out.
    expect(removes(html)).toBe(1);
  });

  it('is the words alone for a message of words alone', () => {
    const html = draw(message('Then fix monthKey and run the chart tests.'));
    expect(html).not.toContain('attachments');
    expect(html).toContain(`aria-label="${zh('Edit message')}"`);
  });

  it('has the composer\'s attach button first in its bar, for pictures and files to add', () => {
    for (const m of [message('Then fix monthKey and run the chart tests.'), message(composed, [{ data: PNG, name: 'chart.png' }])]) {
      const bar = draw(m).split('<div class="user-edit-bar">')[1];
      expect(bar.startsWith(`<label class="icon-btn" data-tip="${zh('Attach images or files')}" aria-label="${zh('Attach images or files')}"><svg`)).toBe(true);
      expect(bar).toContain('<input type="file" multiple="" hidden=""/></label>');
    }
  });
});

describe('the card of a sent message', () => {
  const zh = (key: string) => translate('zh-CN', key);

  it('shows a picture it has no bytes for by its name, as not found, where a broken picture stood', () => {
    const html = renderToStaticMarkup(createElement(UserCard, { m: message('The March chart from yesterday looks the same.', [{ data: PNG, name: 'chart.png' }, { name: 'march.png' }]) }));
    expect(html).toContain('<button type="button" class="shot-open" aria-label="chart.png"><img src="data:image/png;base64,');
    expect(html).toMatch(new RegExp(`<span class="file-chip is-gone"><svg[^>]*>.*?</svg> <bdi>march.png</bdi> <span class="paste-lines">${zh('Picture not found')}</span></span>`));
    expect(html).not.toContain('alt="march.png"');
  });
});
