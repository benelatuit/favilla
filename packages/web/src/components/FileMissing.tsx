import { extensionOf } from '@favilla/core/util/file-kinds';
import type { NotFound } from '../lib/fileCheck';
import { useT } from '../lib/i18n';
import { FileBlank, FolderSimple } from './icons';
import type { MediaKind } from './media-open';

/** A file drawn large: the icons' sheet (or folder) with the file's extension written on it; dashed for one not there. */
export function FileMark({ kind, ext }: { kind: MediaKind; ext: string }) {
  const Shape = kind === 'folder' ? FolderSimple : FileBlank;
  return (
    <span className="media-mark" aria-hidden>
      <Shape size={48} />
      {ext && kind !== 'folder' && <span className="media-mark-ext mono">{ext.length > 5 ? `${ext.slice(0, 4)}…` : ext}</span>}
    </span>
  );
}

/** The places the server names for where it looked (GET /api/file and /api/media, 404), as the view says them. */
const PLACES: Record<string, string> = {
  session_tools: "This session's files",
  project_path: 'Path in project',
  project_filename: 'File names in project',
  exact_path: 'Exact path',
  project_suffix: 'Path endings in project',
};

/**
 * A file named that is nowhere, as the file view and the media view both show it: the path as asked, the project, and
 * the places looked in, in the order the server looked, a few words each. From an older server, the path alone.
 */
export function FileMissing({ path, found }: { path: string; found: NotFound | null }) {
  const t = useT();
  return (
    <div className="media-stage is-state">
      <div className="media-state" role="status" data-problem="missing">
        <FileMark kind="other" ext={extensionOf(path)} />
        <h2 className="media-state-title">{t('File not found')}</h2>
        <dl className="media-about-list">
          <dt>{t('Path')}</dt>
          <dd className="mono media-about-where">{path}</dd>
          {found?.cwd && (
            <>
              <dt>{t('Project')}</dt>
              <dd className="mono media-about-where">{found.cwd}</dd>
            </>
          )}
          {!!found?.searched.length && (
            <>
              <dt>{t('Searched')}</dt>
              <dd className="media-searched">
                {found.searched.map((s) => (
                  <span key={s}>{PLACES[s] ? t(PLACES[s]) : s}</span>
                ))}
              </dd>
            </>
          )}
        </dl>
      </div>
    </div>
  );
}
