import { fill } from '../../../lib/i18n';
import { DiffView } from '../DiffTool';
import { FileListView, FileReadView } from '../FileReadTool';
import type { Presenters } from './types';

/** Reads, writes, edits and patches: a file's lines, a folder's entries, the change a step made. */
export const filePresenters: Presenters = {
  diff: {
    meta(d) {
      if (!d.files.some((f) => !f.binary)) return null;
      const added = d.files.reduce((n, f) => n + f.added, 0);
      const removed = d.files.reduce((n, f) => n + f.removed, 0);
      return (
        <span className="step-meta num">
          <span className="add">+{added}</span> <span className="del">−{removed}</span>
        </span>
      );
    },
    body: (d, c) => (
      <>
        <DiffView files={d.files} cwd={c.cwd} all={c.whole} whole />
        {c.more}
      </>
    ),
  },
  file: {
    meta: (d, { t }) => (
      <span className="step-meta num">
        {d.image ? t('image') : d.lineCount < d.totalLines ? `${d.startLine}–${d.startLine + d.lineCount - 1} / ${d.totalLines}` : fill(t('{n} lines'), d.totalLines)}
      </span>
    ),
    body: (d, c) => <FileReadView result={c.result} d={d} />,
  },
  list: {
    meta: (d) => <span className="step-meta num">{d.total}</span>,
    body: (d, c) => <FileListView d={d} cwd={c.batch ? c.cwd : undefined} />,
  },
};
