import assert from 'node:assert/strict';
import { it } from 'vitest';
import { renderFullStreaming, renderMarkdown, renderStreamingParts } from '../src/lib/markdown';

function renderStreaming(text: string, session: string): string {
  const { prefix, tail } = renderStreamingParts(text, session);
  return prefix + tail;
}

const fixtures = {
  'prose, blank lines and headings without fences': [
    '# First heading', '', 'First paragraph with *emphasis*.', 'A continued line.', '  ',
    'Second paragraph with `src/index.ts` and 试验.', '', 'Heading by underline', '===', '',
    'Third paragraph.', '', 'Fourth paragraph.', '', '---', '', 'One last paragraph.', '',
  ],
  'list, quote and table boundaries without fences': [
    'Intro.', '', 'Paragraph before a list.', '', '- First item', '  - Nested item', '',
    '    Same item after a blank.', 'Lazy continuation.', '', '- Second item', '',
    'Paragraph outside the list.', '', '> Quoted text.', 'Still quoted.', '',
    'Outside again.', '', '| Key | Value |', '| --- | --- |', '| A | 1 |', '', 'Tail.', '',
  ],
  'definitions that arrive after apparently settled paragraphs': [
    '[See the file][source] and [short].', '', 'Next paragraph.', '',
    'Another paragraph with ![plot][picture].', '', '[source]:', '  ./src/index.ts#L9', '',
    '[short]: #target', '[picture]: ./plot.png "small"', '', 'The end.', '',
  ],
  'prose, pictures and file links': [
    '# Review / 审阅', '',
    'File `src/import.ts:12` and [the report](#report). 这里是检查结果。',
    '![图示](./chart.png "small")', '',
    '```ts', 'const complete = true;', '```', '',
    'See [import.ts](./src/import.ts#L12) and ![another figure](./next.png).',
  ],
  'a table while its separator and rows arrive': [
    '```python', 'print("ready")', '```', '',
    '| Case | Outcome |', '| :--- | ---: |', '| One | Pass |',
    '| 二 | ![图](chart.png) |', '| Three | [Result](#result) |', '',
    '```sql', "SELECT 'complete' AS status;", '```', '',
    'End of table.',
  ],
  'loose and tight nested lists with indented code': [
    '```ts', 'const list = [];', '```', '',
    '1. Prepare', '   - Read the header', '     - Preserve case', '',
    '       Extra detail.', '   - Check the rows', '2. Close', '',
    '    not nested here', '',
    '```python', 'for row in rows:', '    print(row)', '```', '',
    '- A new list',
  ],
  'forward references and later definitions': [
    '[The source][doc], [doc], ![a picture][picture] and [the long label][two words].', '',
    '~~~text', 'A hard boundary.', '~~~', '',
    '> [doc]: ./src/report.ts#L8', '',
    '[picture]: ./picture.png "small"', '',
    '[two', 'words]: #the-result', '',
    '[The source][doc] again.',
  ],
  'setext headings and a following indented block': [
    'Early title', '===========', '',
    '```sql', 'SELECT 1;', '```', '',
    'New title', '---', '',
    '    first line', '    second line', '', '    more after a blank', '',
    'A new paragraph.', '',
    '```text', 'another completed fence', '```', '',
    'Last words',
  ],
  'quoted fences and an unclosed fence after a completed one': [
    '> A nested block.', '> ```js', '> const value = 1;', '> ```', '',
    '```mermaid', 'flowchart LR', '  a --> b', '```', '',
    'The next block is still open.', '',
    '```python', 'payload = {"head": "数据", "count": 1}', '  ',
  ],
  'long backtick fences and synthetic fence parity': [
    '````text', '```', 'Literal backticks within the longer fence.', '````', '',
    'The total of backtick-starting lines is odd.', '',
    '```ts', 'const x = `hello`;', '```', '',
    'Trailing prose.',
  ],
  'Windows newlines and trailing spaces on fences': [
    '```ts', 'const x = 0;', '``` ', '', 'Next heading', '---',
    '', '    Indented code', '    and another line.', '',
  ].join('\r\n').split('\n'),
  'Chinese prose lines, inline markup and settled paragraphs': [
    '看过了，能打开！？', '', '第一句写完了。', '下一句也是正文。', '',
    '“看看 (*´▽`*) 和 (๑•̀ㅂ•́)و✧。” 这里有 `1.2.35`、`C:/Users/me/.local/llama-cpp` 与 `src/view.ts:42`。', '',
    '这是一段需要跨过分段阈值的中文正文。'.repeat(10), '', '**改了什么**', '', '- 已经完成。',
  ],
  'long Chinese multi-sentence wall split while streaming': [
    '如果目标是重写底层代理内核，结论很明确：划不来，短期内很难比现在的 Mihomo 或 sing-box 更好。代理内核真正的门槛藏在大量工程细节里，包括 Windows Wintun 虚拟网卡与严格路由防泄露、uTLS 浏览器指纹伪造，以及 `url-test` 1.67 Mbps 节点测速调度。从零自研往往前几个月全在复现社区早已修完的边界 bug，只要一处处理不严就可能泄露 DNS。([example.com](https://example.com))',
    '',
    '下一段正常短句。',
  ],
};

for (const [name, lines] of Object.entries(fixtures)) {
  it('renders every streaming prefix exactly as a full parse for ' + name, () => {
    const text = lines.join('\n');
    for (let length = 0; length <= text.length; length++) {
      const prefix = text.slice(0, length);
      assert.equal(renderStreaming(prefix, 'fixture'), renderFullStreaming(prefix, 'fixture'), name + ', prefix ' + length);
    }
  });
}

it('keeps flush-left paragraphs consistent when the short fast path and a dense wall settle', () => {
  const text = ['短句', '这是足够长的完整句子。'.repeat(16), '下一段说明。'].join('\n\n') + '\n';
  const { prefix, tail } = renderStreamingParts(text, 'cjk');
  assert.match(prefix, /^<p>短句<\/p>/);
  assert.equal(prefix + tail, renderMarkdown(text, 'cjk'));
  assert.equal(prefix + tail, renderFullStreaming(text, 'cjk'));
});

it('settles prose past a blank and discards it when a reference definition arrives', () => {
  const first = 'First paragraph with [later].\n\n';
  const next = first + 'Another paragraph.';
  assert.equal(renderStreamingParts(next, 'prose').prefix, '');
  assert.equal(renderStreamingParts(next + '\n', 'prose').prefix, renderFullStreaming(first, 'prose'));
  const defined = next + '\n\n[later]: #target';
  assert.deepEqual(renderStreamingParts(defined, 'prose'), { prefix: '', tail: renderFullStreaming(defined, 'prose') });
});

it('uses the correct session for a settled prefix after switching drafts or going back', () => {
  const base = '![Picture](./image.png)\n\n`src/view.ts:12`\n\n```ts\nconst x = 1;\n```\n';
  const extended = base + '\nMore work.';
  for (const [text, session] of [
    [base, 'first'], [extended, 'first'], [extended, 'second'], [base.slice(0, -2), 'first'],
    [base + '\n[link]: ./other.md', 'first'], [extended, 'first'],
  ]) {
    assert.equal(renderStreaming(text, session), renderFullStreaming(text, session));
  }
});

it('shows no empty list item, empty heading or stray backtick while the last line is still being written', () => {
  assert.doesNotMatch(renderFullStreaming('Intro.\n\n- ', 's'), /<li>/);
  assert.equal((renderFullStreaming('1. one\n2.', 's').match(/<li>/g) ?? []).length, 1);
  assert.doesNotMatch(renderFullStreaming('Steps:\n\n## ', 's'), /<h2>/);
  assert.doesNotMatch(renderFullStreaming('Run `', 's'), /`/);
  assert.match(renderFullStreaming('Run `pnpm te', 's'), /<code>pnpm te<\/code>/);
  assert.match(renderFullStreaming('Use ``a `b', 's'), /<code>a `b<\/code>/);
  assert.match(renderFullStreaming('Use ``a `b` c`', 's'), /<code>a `b` c<\/code>/);
  // Closed spans, escaped backticks, indented code and an open fence keep their backticks as written.
  assert.match(renderFullStreaming('Run `a` and `b`', 's'), /<code>a<\/code> and <code>b<\/code>/);
  assert.match(renderFullStreaming('A \\` mark', 's'), /A ` mark/);
  assert.match(renderFullStreaming('Code:\n\n    x = `y', 's'), /x = `y/);
  assert.match(renderFullStreaming('```\nx = `y', 's'), /x = `y/);
});

it('renders every streaming prefix of code spans and list items as a full parse', () => {
  const text = ['Use `pnpm test` and ``a `b` c``.', '', '- one', '- two `x`', '  - nested', '', '1. first', '2. second', '', '## Heading', 'End.'].join('\n');
  for (let length = 0; length <= text.length; length++) {
    const prefix = text.slice(0, length);
    assert.equal(renderStreaming(prefix, 'spans'), renderFullStreaming(prefix, 'spans'), 'prefix ' + length);
  }
});
