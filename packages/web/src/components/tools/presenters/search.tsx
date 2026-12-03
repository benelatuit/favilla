import { count, fill } from '../../../lib/i18n';
import { MatchesView } from '../SearchTool';
import { LinksView, ShotView, VIA, WebFetchView } from '../WebTool';
import type { Presenters } from './types';

/** Looking things up: matches in the project, results on the web, a page read, a page seen. */
export const searchPresenters: Presenters = {
  search: {
    meta: (d) => <span className="step-meta num">{d.matches}</span>,
    body: (d, c) => <MatchesView preview={d.preview || c.content} pattern={d.pattern} cwd={c.cwd} />,
  },
  links: {
    meta(d, { t }) {
      const read = d.results.filter((r) => r.quote).length;
      return (
        <span className="step-meta num">
          {count(t, d.results.length, '{n} result', '{n} results')}
          {read ? ` · ${fill(t('{n} read'), read)}` : ''}
        </span>
      );
    },
    body: (d) => <LinksView d={d} />,
  },
  web: {
    meta: (d, { t }) => (d.via === 'api' || d.via === 'browser' || d.via === 'pdf' ? <span className="step-meta num">{t(VIA[d.via])}</span> : undefined),
    body: (d, c) => <WebFetchView content={c.content} d={d} />,
  },
  shot: {
    ownsFailure: true,
    meta: (d) => (
      <span className="step-meta num">
        {d.width}×{d.height}
      </span>
    ),
    body: (d, c) => <ShotView result={c.result} content={c.content} d={d} />,
  },
};
