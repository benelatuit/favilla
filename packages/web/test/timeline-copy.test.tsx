import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { pathTarget } from '../src/components/tools/PathTarget';
import { CommandLabel } from '../src/components/CommandLabel';
import { placePath } from '../src/lib/paths';

function plainText(html: string): string {
  return html.replace(/<[^>]+>/g, '');
}

describe('v30 timeline copy text separators', () => {
  it('separates filenames from parent folder names with a real copyable space instead of gluing style.csssrc', () => {
    const single = [{ path: 'src/style.css', range: '', at: placePath('src/style.css', 'C:/Projects/cacaca') }];
    const html1 = renderToStaticMarkup(pathTarget(single, 0));
    expect(plainText(html1)).toBe('style.css src');

    const multi = [
      { path: 'src/wallpaper.js', range: '', at: placePath('src/wallpaper.js', 'C:/Projects/cacaca') },
      { path: 'src/viewer.js', range: '', at: placePath('src/viewer.js', 'C:/Projects/cacaca') },
    ];
    const html2 = renderToStaticMarkup(pathTarget(multi, 0));
    expect(plainText(html2)).toBe('wallpaper.js, viewer.js src');
  });

  it('separates command description from shell command text when copied', () => {
    const html = renderToStaticMarkup(
      <CommandLabel
        said="建立像素素材与前端源码目录"
        command="mkdir -p assets/art src"
        cwd="C:/Projects/cacaca"
        className="step-cmd"
      />,
    );
    expect(plainText(html)).toBe('建立像素素材与前端源码目录 mkdir -p assets/art src');
  });
});
