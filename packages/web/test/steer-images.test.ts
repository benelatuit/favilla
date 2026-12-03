import { describe, expect, it } from 'vitest';
import { buildFullTimeline, type Item, type Said } from '../src/lib/timeline';
import type { Message } from '../src/lib/types';

const NOTE = 'User message sent mid-turn (answer quick questions and continue; follow plan changes):\n';

function steers(parts: Message['parts']): Said[][] {
  const messages: Message[] = [
    { id: 'u', role: 'user', origin: 'user', time: 1, turn: 't', parts: [{ type: 'text', text: 'Fix the chart.' }] },
    { id: 'a', role: 'assistant', time: 2, turn: 't', stop: 'tool_use', parts: [{ type: 'tool_call', id: 'c1', name: 'read', input: { path: 'chart.ts' } }] },
    { id: 'r', role: 'user', origin: 'tool', time: 3, turn: 't', parts: [{ type: 'tool_result', callId: 'c1', name: 'read', content: 'export {}' }, ...parts] },
  ];
  const items: Item[] = buildFullTimeline({ messages, results: new Map(), running: new Map(), drafts: new Map(), live: true, embedded: true });
  return items.flatMap((x) => (x.kind === 'steer' ? [x.said] : []));
}

const image = (n: number, queueId?: string) => ({ type: 'image' as const, ...(queueId && { queueId }), id: `img-0${n}`, mediaType: 'image/png', data: '', blob: `b${n}`, url: `/api/blob/b${n}`, name: `shot-${n}.png` });
const header = (queueId: string) => ({ type: 'text' as const, synthetic: true, queueId, text: 'Attached session images (virtual paths, read tool only): img-01 shot-1.png; img-02 shot-2.png' });

describe('what the user sent while the agent worked', () => {
  it('keeps each message with its own pictures, by the queue id they share, and leaves out the line naming them for the model', () => {
    expect(steers([
      { type: 'text', synthetic: true, text: `${NOTE}Use these colours`, said: 'Use these colours', queueId: 'q1' },
      header('q1'),
      image(1, 'q1'),
      image(2, 'q1'),
      { type: 'text', synthetic: true, text: `${NOTE}And this one`, said: 'And this one', queueId: 'q2' },
      header('q2'),
      image(3, 'q2'),
      { type: 'text', synthetic: true, text: '<harness-note>Criteria (3 steps): chart</harness-note>' },
    ])).toEqual([[
      { text: 'Use these colours', images: [{ src: '/api/blob/b1', name: 'shot-1.png' }, { src: '/api/blob/b2', name: 'shot-2.png' }] },
      { text: 'And this one', images: [{ src: '/api/blob/b3', name: 'shot-3.png' }] },
    ]]);
  });

  it('shows a message of pictures only, and one whose picture lost its bytes keeps the picture by name', () => {
    expect(steers([
      { type: 'text', synthetic: true, text: NOTE, said: '', queueId: 'q1' },
      header('q1'),
      image(1, 'q1'),
      { type: 'text', synthetic: true, text: `${NOTE}See above`, said: 'See above', queueId: 'q2' },
      { type: 'image', queueId: 'q2', mediaType: 'image/png', data: '', name: 'gone.png' },
    ])).toEqual([[
      { text: '', images: [{ src: '/api/blob/b1', name: 'shot-1.png' }] },
      { text: 'See above', images: [{ src: '', name: 'gone.png' }] },
    ]]);
  });

  it('gives a picture of an older session, with no queue ids, to the words before it', () => {
    expect(steers([
      { type: 'text', synthetic: true, text: 'The user sent this message while you were working:\nLike this', said: undefined },
      { type: 'text', synthetic: true, text: 'Attached session image: img-01 shot-1.png' },
      image(1),
    ])).toEqual([[{ text: 'Like this', images: [{ src: '/api/blob/b1', name: 'shot-1.png' }] }]]);
  });

  it('draws no message for a step that read none', () => {
    expect(steers([{ type: 'text', synthetic: true, text: '<harness-note>Narrow later reads.</harness-note>' }])).toEqual([]);
  });
});
