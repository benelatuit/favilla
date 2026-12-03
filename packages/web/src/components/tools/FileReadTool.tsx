import { highlightCode } from '../../lib/markdown';
import { fullPath } from '../../lib/paths';
import type { ToolDisplay, ToolResultPart } from '../../lib/types';
import { Images } from './MediaViewer';
import { WholePath } from './PathTarget';

export function CodePreview({ text, start, path }: { text: string; start: number; path: string }) {
  // A file that ends in a newline has no line after it: the split's empty last piece is not one.
  const lines = text.replace(/\r?\n$/, '').split('\n');
  return (
    <div className="plate">
      <div className="lines">
        {lines.map((l, i) => (
          <div key={i} className="ln ctx is-single">
            <span className="ln-n">{start + i}</span>
            <code dangerouslySetInnerHTML={{ __html: highlightCode(l, path) || ' ' }} />
          </div>
        ))}
      </div>
    </div>
  );
}

export function FileReadView({ result, d }: { result: ToolResultPart; d: Extract<ToolDisplay, { kind: 'file' }> }) {
  if (d.image) return <Images result={result} />;
  return <CodePreview text={d.preview} start={d.startLine} path={d.path} />;
}

/**
 * A list a step came back with. A read of several files (cwd given) names each one whole, its lines faint after it,
 * and each opens its own file from the right-click menu; a folder's entries stay as they came.
 */
export function FileListView({ d, cwd }: { d: Extract<ToolDisplay, { kind: 'list' }>; cwd?: string }) {
  if (cwd !== undefined) {
    return (
      <div className="plate plain mono file-list">
        {d.items.map((item, i) => {
          const cut = item.indexOf('  ');
          const path = fullPath(cwd, cut < 0 ? item : item.slice(0, cut));
          return (
            <span key={i} className="file-list-row" data-ctx="file" data-path={path}>
              <WholePath path={path} />
              {cut >= 0 && <span className="file-list-note">{item.slice(cut)}</span>}
            </span>
          );
        })}
      </div>
    );
  }
  return (
    <pre className="plate plain mono">
      {d.items.join('\n')}
      {d.total > d.items.length ? `\n… ${d.total - d.items.length}` : ''}
    </pre>
  );
}
