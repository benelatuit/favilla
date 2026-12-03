import { describe, expect, it } from 'vitest';
import { renderFullStreaming, renderMarkdown, renderStreamingParts } from '../src/lib/markdown';

const src = (html: string) => /<img[^>]*src="([^"]*)"/.exec(html)?.[1]?.replace(/&amp;/g, '&');

describe('pictures in answers', () => {
  it('reads a picture on this computer through the server, in the session it belongs to', () => {
    expect(src(renderMarkdown('![icon](design/icon.png)', 's1'))).toBe('/api/image?path=design%2Ficon.png&session=s1');
    expect(src(renderMarkdown('![icon](C:\\Projects\\demo\\design\\图标.png)', 's1'))).toBe(`/api/image?path=${encodeURIComponent('C:\\Projects\\demo\\design\\图标.png')}&session=s1`);
    expect(src(renderMarkdown('![icon](file:///C:/work/app/design/icon.png)', 's1'))).toBe(`/api/image?path=${encodeURIComponent('file:///C:/work/app/design/icon.png')}&session=s1`);
  });

  it('loads a picture again for a later message that shows the same path, and a pic: name once', () => {
    const first = src(renderMarkdown('![hornet](out/hornet.png)', 's1', 'm1'));
    const again = src(renderMarkdown('![hornet](out/hornet.png)', 's1', 'm2'));
    expect(first).toBe('/api/image?path=out%2Fhornet.png&session=s1&of=m1');
    expect(again).toBe('/api/image?path=out%2Fhornet.png&session=s1&of=m2');
    // The same message keeps one address, while it streams and once it is done: no second load.
    expect(src(renderMarkdown('![hornet](out/hornet.png)', 's1', 'm1'))).toBe(first);
    expect(src(renderStreamingParts('![hornet](out/hornet.png)\n\ndone', 's1', 'm1').tail)).toBe(first);
    expect(src(renderMarkdown('![shot](pic:3f9a2c1b7d4e)', 's1', 'm1'))).toBe(src(renderMarkdown('![shot](pic:3f9a2c1b7d4e)', 's1', 'm2')));
    expect(src(renderMarkdown('![a](https://example.com/a.png)', 's1', 'm1'))).toBe('https://example.com/a.png');
  });

  it('leaves pictures on the web and in the blob store as they are', () => {
    expect(src(renderMarkdown('![a](https://example.com/a.png)'))).toBe('https://example.com/a.png');
    expect(src(renderMarkdown('![a](/api/blob/abc.bin)'))).toBe('/api/blob/abc.bin');
  });

  it('keeps links to scripts out', () => {
    expect(renderMarkdown('[x](javascript:alert(1))')).not.toContain('href="javascript');
  });
});

describe('where pictures stand', () => {
  const one = (s: string) => renderMarkdown(s, 's1');
  it('a picture on its own line is a figure with its words under it, two side by side in a row', () => {
    expect(one('看下面。\n\n![手机上的首页](pic:3f9a2c1b7d4e)\n\n就这样。')).toMatch(/<div class="md-figures"><figure class="md-figure"><img [^>]*alt="手机上的首页"[^>]*><figcaption>手机上的首页<\/figcaption><\/figure><\/div>/);
    expect(one('![改前](a.png) ![改后](b.png)')).toMatch(/^<div class="md-figures is-row"><figure class="md-figure"><img[^>]*><figcaption>改前<\/figcaption><\/figure><figure class="md-figure"><img[^>]*><figcaption>改后<\/figcaption><\/figure><\/div>/);
  });

  it('a picture in a paragraph of text goes first in it, beside the text', () => {
    const html = one('按钮现在是这样 ![新按钮](pic:aaaaaaaaaaaa) 点下去会变深。');
    expect(html).toMatch(/^<p><span class="md-figure is-side"><img[^>]*><span class="md-caption">新按钮<\/span><\/span>按钮现在是这样 /);
  });

  it('takes its size from words in the title, which are no tooltip, and keeps other words as one', () => {
    const wide = one('![首页](pic:aaaaaaaaaaaa "wide")');
    expect(wide).toContain('<figure class="md-figure is-wide">');
    expect(wide).not.toContain('title=');
    expect(one('![图标](icon.png "small 新图标")')).toMatch(/<figure class="md-figure is-small"><img [^>]*title="新图标"/);
    expect(one('![图标](icon.png "side")\n')).toContain('<span class="md-figure is-side">');
  });

  it('is a thumbnail in a table cell, and stays as written inside a link', () => {
    expect(one('| 图 | 说明 |\n|---|---|\n| ![a](a.png) | 第一版 |')).toContain('<span class="md-figure is-cell"><img');
    const linked = one('[![a](a.png)](https://example.com)');
    expect(linked).not.toContain('md-figure');
    expect(linked).toContain('<img');
  });
});

describe('lines in answers', () => {
  it.each([
    'Paid in full. Recorded today!', 'Réglé, merci！', '看过了，能打开！？', 'Résumé 2. Fin.',
    'read example.com', 'See src/file.ts', 'x &amp; y', '<em>unsafe</em>', '**Done**',
    '1. item', '  trim me  ', 'first\nsecond', '', 'visit example。com',
  ])('renders a settled answer like the full parser: %s', (source) => {
    expect(renderMarkdown(source)).toBe(renderFullStreaming(source));
  });

  const p = (text: string) => `<p>${text}</p>\n`;

  it('splits complete Chinese prose lines into clean flush-left paragraphs without adding indent classes', () => {
    expect(renderMarkdown('第一行说结论。\n第二行说原因。')).toBe(p('第一行说结论。') + p('第二行说原因。'));
    expect(renderMarkdown('一段。\n\n另一段。')).toBe(p('一段。') + p('另一段。'));
    expect(renderMarkdown('第一行\n继续说。')).toBe(p('第一行<br>\n继续说。'));
    expect(renderMarkdown('第一行。  \n第二行。')).toBe(p('第一行。<br>\n第二行。'));
    expect(renderMarkdown('这是正文。\n2. 不是新段落。')).toBe(p('这是正文。<br>\n2. 不是新段落。'));
    expect(renderMarkdown('第一行*跨行\n继续*。')).toBe(p('第一行<em>跨行<br>\n继续</em>。'));
  });

  it.each(['看过了，能打开！？', '「中文开头」然后继续。', '这是中文正文'.repeat(22)])('renders short and long Chinese paragraphs consistently across full and streaming paths: %s', (text) => {
    expect(renderMarkdown(text)).toBe(p(text));
    expect(renderFullStreaming(text)).toBe(p(text));
    const { prefix, tail } = renderStreamingParts(text);
    expect(prefix + tail).toBe(p(text));
    expect(renderMarkdown(text)).not.toContain('md-cjk');
  });

  it('inserts semantic <wbr> break points in long inline paths, URLs, and identifiers without fragmenting short tokens or ordinary commands', () => {
    const text =
      '路径 `C:/Users/alice/.local/llama-cpp-unsloth`，安装包 `packages/desktop/release/Favilla-Setup-1.2.36.exe`，' +
      '地址 `http://127.0.0.1:1234/v1`，驼峰 `aVeryLongUnbrokenIdentifier`，哈希 `0123456789abcdef0123456789abcdef`，' +
      '命令 `do something with ordinary words`，短值 `1.2.36` 和 `src/main.ts:42`。';
    const html = renderMarkdown(text);
    expect(html).toContain('<code>C:/Users/<wbr>alice/<wbr>.local/<wbr>llama-<wbr>cpp-<wbr>unsloth</code>');
    expect(html).toContain('<span class="file-ref-name">Favilla-<wbr>Setup-<wbr>1.2.36.exe</span>');
    expect(html).toContain('<code>http://<wbr>127.0.0.1:<wbr>1234/v1</code>');
    expect(html).toContain('<code>aVery<wbr>Long<wbr>Unbroken<wbr>Identifier</code>');
    expect(html).toContain('<code class="md-long-token">0123456789abcdef0123456789abcdef</code>');
    expect(html).toContain('<code>do something with ordinary words</code>');
    expect(html).toContain('<code>1.2.36</code>');
    expect(html).toContain('class="file-ref"');
    expect(html).toBe(renderFullStreaming(text));
  });

  it('keeps long file-ref names breakable at structural separators while keeping short names untouched', () => {
    const html = renderMarkdown('见 `docs/very-long-architecture-guide.md:12`、`packages/core/src/tools/export-probe.ts:255` 和 `src/main.ts:4`。', 's1');
    expect(html).toContain('<span class="file-ref-name">very-<wbr>long-<wbr>architecture-<wbr>guide.md</span><span class="file-ref-at"><wbr>:12</span>');
    expect(html).toContain('<span class="file-ref-name">export-<wbr>probe.ts</span><span class="file-ref-at"><wbr>:255</span>');
    expect(html).toContain('<span class="file-ref-name">main.ts</span><span class="file-ref-at">:4</span>');
  });

  it('leaves moderate three-sentence paragraphs whole and splits dense prose without changing its text', () => {
    const sentence = '字'.repeat(47) + '。';
    expect(renderMarkdown(sentence.repeat(3))).toBe(p(sentence.repeat(3)));
    expect(renderMarkdown(sentence.repeat(4))).toBe(p(sentence.repeat(2)).repeat(2));
  });

  it('marks standalone bold section labels without touching bold sentences, inline emphasis or list items', () => {
    expect(renderMarkdown('结论先行。\n\n**改了什么**\n- 修了空行')).toContain('<p class="md-label"><strong>改了什么</strong></p>');
    expect(renderMarkdown('Done.\n\n**Changed**\n- `a.ts`')).toContain('<p class="md-label"><strong>Changed</strong></p>');
    // A bold full sentence, inline emphasis, two bold spans, or bold inside a blockquote stays a plain paragraph.
    expect(renderMarkdown('**不是。**')).toBe(p('<strong>不是。</strong>'));
    expect(renderMarkdown('**Yes.**')).toBe('<p><strong>Yes.</strong></p>\n');
    expect(renderMarkdown('**原因**：连接池满了')).toBe(p('<strong>原因</strong>：连接池满了'));
    expect(renderMarkdown('**A** and **B**')).toBe('<p><strong>A</strong> and <strong>B</strong></p>\n');
    expect(renderMarkdown('> **Changed**')).toBe('<blockquote>\n<p><strong>Changed</strong></p>\n</blockquote>\n');
  });

  it('splits overlong multi-sentence prose walls into airy paragraphs while keeping inline code, decimals, quotes and trailing citations intact', () => {
    const wall =
      '如果目标是重写底层代理内核，结论很明确：划不来，短期内很难比现在的 Mihomo 或 sing-box 更好。代理内核真正的门槛藏在大量工程细节里，包括 Windows Wintun 虚拟网卡与严格路由防泄露、uTLS 浏览器指纹伪造，以及 Fake-IP 状态机和高并发连接回收。从零自研往往前几个月全在复现社区早已修完的边界 bug，只要一处指纹或路由处理不严就可能把真实 DNS 漏出去。';
    const html = renderMarkdown(wall);
    const ps = html.match(/<p>/g) ?? [];
    expect(ps.length).toBe(2);
    expect(renderMarkdown(wall)).toBe(renderFullStreaming(wall));

    // Decimals (`1.67 Mbps`), inline code (`url-test`), and trailing link citations stay attached cleanly.
    const withCite =
      '你测到的 530 ms 和 1.67 Mbps 是两件事。`url-test` 比的是测试 URL 的请求耗时，不是持续下载速度。sing-box 的 `urltest` 同样按毫秒设切换容差，单纯换核不会让它自动识别吞吐拥堵。至于为什么偏偏选中那条线，还得看同一轮其他节点的结果和切换容差。([wiki.metacubex.one](https://wiki.metacubex.one/config/proxy-groups/url-test/))';
    const citeHtml = renderMarkdown('先把节点选择和吞吐的关系说清楚。'.repeat(6) + withCite);
    expect((citeHtml.match(/<p\b/g) ?? []).length).toBeGreaterThanOrEqual(2);
    expect(citeHtml).toContain('1.67 Mbps');
    expect(citeHtml).toContain('<code>url-test</code>');
    // Citation is never orphaned into its own tiny paragraph.
    expect(citeHtml).not.toMatch(/<p[^>]*>\s*\(<a /);
  });
});

describe('emphasis in Chinese text, beside punctuation, inline code and links', () => {
  const p = (text: string) => `<p>${text}</p>\n`;
  const same = (text: string) => {
    expect(renderMarkdown(text, 's1')).toBe(renderFullStreaming(text, 's1'));
    const { prefix, tail } = renderStreamingParts(text, 's1');
    expect(prefix + tail).toBe(renderMarkdown(text, 's1'));
  };

  it('closes bold after full-width punctuation that an ideograph follows (the answer that showed its asterisks)', () => {
    const text =
      '在 `v12.1.1.1` 改版后，**`1132 泣血之刃`（`2020g`：`+80 AD + 500 HP + 25% 普攻吸血 + 25% 物理技能吸血 + 溢出 50% 转 400~800 血`）**已经不是射手专属了，小满的 `1-1 / 1-2 / 2-1 / R` 全吃技能吸血！';
    const html = renderMarkdown(text);
    expect(html).not.toContain('**');
    expect(html).toContain('改版后，<strong><code>1132 泣血之刃</code>（<code>2020g</code>：');
    expect(html).toContain('400~800 血</code>）</strong>已经不是射手专属了');
    same(text);
  });

  it.each([
    ['注意**（重点）**', '注意<strong>（重点）</strong>'],
    ['这是**“核心”**', '这是<strong>“核心”</strong>'],
    ['这是**“核心”**问题', '这是<strong>“核心”</strong>问题'],
    ['提升**25%**以上', '提升<strong>25%</strong>以上'],
    ['v2**（最新版）**发布', 'v2<strong>（最新版）</strong>发布'],
    ['关于**[接口文档](https://example.com)**的说明', '关于<strong><a href="https://example.com" target="_blank" rel="noopener noreferrer">接口文档</a></strong>的说明'],
    ['中文*（斜体）*继续', '中文<em>（斜体）</em>继续'],
    ['这是~~（旧版）~~新版', '这是<s>（旧版）</s>新版'],
    ['设成**`true`**才行', '设成<strong><code>true</code></strong>才行'],
    ['𠀀**“甲”**𠀁', '𠀀<strong>“甲”</strong>𠀁'],
    ['見て**「重要」**です', '見て<strong>「重要」</strong>です'],
  ])('%s', (text, html) => {
    expect(renderMarkdown(text)).toBe(p(html));
    same(text);
  });

  it('keeps a file named in inline code a file chip inside the bold', () => {
    const html = renderMarkdown('把**`config.json`**改掉', 's1');
    expect(html).toMatch(/^<p>把<strong><span class="file-ref"[^>]*data-file="config.json"[^>]*><span class="file-ref-name">config.json<\/span><\/span><\/strong>改掉<\/p>\n$/);
    const at = renderMarkdown('把**`src/main.ts:4`**改掉', 's1');
    expect(at).toMatch(/^<p>把<strong><span class="file-ref"[^>]*data-file="src\/main.ts" data-line="4"[^>]*>.*<\/span><\/strong>改掉<\/p>\n$/);
    same('把**`config.json`**改掉');
  });

  it('leaves globs, pointers, arithmetic, underscores and spaced runs as CommonMark has them', () => {
    expect(renderMarkdown('glob packages/**/src/*.ts here')).toBe('<p>glob packages/**/src/*.ts here</p>\n');
    expect(renderMarkdown('改 packages/**/src/*.ts 里的文件')).not.toContain('<em>');
    expect(renderMarkdown('改 packages/**/src/*.ts 里的文件')).not.toContain('<strong>');
    expect(renderMarkdown('指针 `int **` 两层')).toBe(p('指针 <code>int **</code> 两层'));
    expect(renderMarkdown('2*3*4')).toBe(p('2<em>3</em>4'));
    expect(renderMarkdown('**a * b** and more')).toBe(p('<strong>a * b</strong> and more'));
    expect(renderMarkdown('snake_case_name 和 中文_（下划线）_继续')).toBe(p('snake_case_name 和 中文_（下划线）_继续'));
    expect(renderMarkdown('中文 ** （空格）** 继续')).not.toContain('<strong>');
  });

  it('still marks a bold label of Chinese with punctuation as a section label', () => {
    expect(renderMarkdown('结论先行。\n\n**改了什么（第二版）**\n- 修了空行')).toContain('<p class="md-label"><strong>改了什么（第二版）</strong></p>');
  });

  it('renders every streaming prefix of Chinese emphasis as a full parse', () => {
    const text = ['注意**（重点）**已经改了。', '', '把**`config.json`**改掉，提升**25%**以上。', '', 'v2**（最新版）**发布，见**[接口文档](https://example.com)**的说明。'].join('\n');
    for (let n = 0; n <= text.length; n++) {
      const s = text.slice(0, n);
      const { prefix, tail } = renderStreamingParts(s, 's1');
      expect(prefix + tail, `prefix ${n}`).toBe(renderFullStreaming(s, 's1'));
    }
    expect(renderMarkdown(text, 's1')).toBe(renderFullStreaming(text, 's1'));
  });
});
