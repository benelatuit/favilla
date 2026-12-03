import { expect, it } from 'vitest';
import { unverifiedCitedUrls, WebBudget } from '../src/agent/web-budget';
import type { Message, ToolResultPart } from '../src/types';

it('reserves the last request only after web research and keeps mixed turns intact', () => {
  const b = new WebBudget();
  expect(b.webOnly()).toBe(false);
  expect(b.final(1)).toBe(false);
  expect(b.observe(true, [], 7)).toBeUndefined();
  expect(b.webOnly()).toBe(true);
  expect(b.observe(true, [], 6)).toContain('"remainingSteps":6');
  expect(b.final(2)).toBe(false);
  expect(b.final(1)).toBe(true);
  b.observe(false, [], 2);
  expect(b.webOnly()).toBe(false);
  expect(b.final(1)).toBe(false);
});

it('includes only read URLs and recognises fresh passages on the same page', () => {
  const b = new WebBudget(), url = 'https://example.org/book';
  const r = (start: number): ToolResultPart => ({ type: 'tool_result', name: 'fetch', callId: 'c', content: 'text', display: { kind: 'web', url, bytes: 80, status: 200, read: { url, digest: 'a', ranges: [[start, start + 10]] } } });
  b.observe(true, [r(0)], 7);
  expect(b.observe(true, [r(0)], 6)).toBeUndefined();
  expect(b.observe(true, [r(20)], 5)).toBeUndefined();
  expect(b.observe(true, [r(20)], 4)).toBeUndefined();
  expect(b.observe(true, [r(20)], 3)).toContain(url);
  expect(b.observe(true, [r(40)], 2)).toContain(url);
});

it('flags only cited URLs absent from user messages and read tool outputs', () => {
  const messages: Message[] = [
    { id: 'u1', role: 'user', origin: 'user', time: 1, parts: [{ type: 'text', text: 'Check https://user.example/asked' }] },
    {
      id: 't1',
      role: 'user',
      origin: 'tool',
      time: 2,
      parts: [
        {
          type: 'tool_result',
          name: 'web_fetch',
          callId: 'c1',
          content: 'You can use alt.mirror.example instead.\nhttps://raw.githubusercontent.com/org/repo/main/doc.md',
          display: { kind: 'web', url: 'https://docs.example.org/guide', status: 200, bytes: 500 },
        },
      ],
    },
  ];
  const answer = [
    'See ([guide](https://www.docs.example.org/guide#section))[user](https://user.example/asked),',
    'and [repo](https://github.com/org/repo/blob/main/doc.md).',
    'Run `pip install -i https://alt.mirror.example/simple pkg`.',
    '```js\nfetch("https://codeblock.example/ignored")\n```',
    'Hallucinated: https://docs.example.org/invented#anchor',
  ].join('\n');
  expect(unverifiedCitedUrls(answer, messages)).toEqual(['https://docs.example.org/invented#anchor']);
});
