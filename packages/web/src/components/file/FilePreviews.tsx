import { useMemo } from 'react';
import { count, fill, useT } from '../../lib/i18n';
import { renderMarkdown } from '../../lib/markdown';
import { parseTable, svgSize, TABLE_ROWS, tableSeparator } from '../../lib/filePreview';

/**
 * The other ways the file view shows a text file than as its source: Markdown read, an SVG drawn, a table of CSV, each
 * flat on the panel's own ground. (Formatted JSON is lines of code again and is drawn by the view itself.) None of them runs anything from the file:
 * the Markdown renderer takes no raw HTML, and an SVG is shown as a picture, where its scripts do not run and it
 * loads nothing.
 */

export function MarkdownPreview({ text, session }: { text: string; session?: string }) {
  const html = useMemo(() => renderMarkdown(text, session), [text, session]);
  return (
    <div className="file-preview file-preview-doc" tabIndex={-1}>
      <article className="md file-preview-md" dangerouslySetInnerHTML={{ __html: html }} />
    </div>
  );
}

/**
 * An SVG drawn in the middle of the view, as large as it fits and never smaller than a glance can read, a faint check
 * behind it alone where it leaves the page showing through. Its size is said in the file's bar.
 */
export function SvgPreview({ text, name }: { text: string; name: string }) {
  const size = useMemo(() => svgSize(text), [text]);
  const src = useMemo(() => `data:image/svg+xml;charset=utf-8,${encodeURIComponent(text)}`, [text]);
  return (
    <div className="file-preview file-preview-svg">
      <img className="svg-picture" src={src} alt={name} draggable={false} data-unsized={!(size.width && size.height) || undefined} />
    </div>
  );
}

export function TablePreview({ text, path }: { text: string; path: string }) {
  const t = useT();
  const table = useMemo(() => parseTable(text, tableSeparator(path)), [text, path]);
  if (!table.rows.length) return <p className="file-view-empty">{t('This table is empty.')}</p>;
  const [head, ...body] = table.rows;
  const more = table.total - table.rows.length;
  const cols = Array.from({ length: table.columns }, (_, i) => i);
  return (
    <div className="file-preview file-preview-table" tabIndex={-1}>
      <table className="sheet-table">
        <thead>
          <tr>
            <th className="sheet-n" aria-hidden="true" />
            {cols.map((c) => (
              <th key={c} className={table.numeric[c] ? 'is-num' : undefined} scope="col">
                {head[c] ?? ''}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {body.map((r, i) => (
            <tr key={i}>
              <td className="sheet-n num" aria-hidden="true">
                {i + 1}
              </td>
              {cols.map((c) => (
                <td key={c} className={table.numeric[c] ? 'is-num num' : undefined}>
                  {r[c] ?? ''}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
      {more > 0 && (
        <p className="sheet-more">
          {fill(t('Showing the first {n} rows.'), TABLE_ROWS)} {count(t, more, '{n} more row is in the source.', '{n} more rows are in the source.')}
        </p>
      )}
    </div>
  );
}
