import type { SettingBasis } from '@favilla/core/types';
import { useEffect, useState } from 'react';
import { api, ApiError } from '../../lib/api';
import { errorText } from '../../lib/format';
import { fill, useT } from '../../lib/i18n';
import { remoteMode } from '../../lib/remote';
import { settingSaveError, toast } from '../../lib/store';
import { ArrowDown, ArrowUp, CheckCircle, WarningCircle } from '../icons';
import { Row, sep } from './Rows';

/**
 * Settings > Tools > Web search: the keys of the search services Favilla's own search can use, the SearXNG address
 * and the order the engines are asked in (core: GET and PUT /api/search, POST /api/search/test). The server says only
 * whether each key has a source and which; a saved key is never sent back, so its field starts empty. A key test is
 * one small search, of the key typed or, with none typed, of the key in use; the server takes it only from the page
 * on the computer, and the phone gets none of this.
 */

export type KeyedEngine = 'brave' | 'tavily' | 'exa' | 'serper';
export const KEYED: KeyedEngine[] = ['brave', 'tavily', 'exa', 'serper'];

export interface KeySource {
  configured: boolean;
  source: 'settings' | 'env' | null;
  env: string;
}

export interface SearchView {
  keys: Record<KeyedEngine, KeySource>;
  searxng: string;
  engines: string[];
  basis: SettingBasis;
}

export interface KeyTest {
  ok: boolean;
  elapsedMs: number;
  status: number | null;
  reason: string | null;
}

/** The services' own names, the same in every language. */
export const ENGINE_NAMES: Record<string, string> = {
  brave: 'Brave',
  tavily: 'Tavily',
  exa: 'Exa',
  serper: 'Serper',
  searxng: 'SearXNG',
  duckduckgo: 'DuckDuckGo',
  bing: 'Bing',
};

/** The order the server asks in when none is set (core websearch.ts enginesFor): the first that can run, the next only when it fails. */
const AUTO = ['exa', 'tavily', 'brave', 'serper', 'searxng'];

/** Where the SearXNG address comes from: saved, it has a mark in the basis the server sends with the view. */
const searxSaved = (view: SearchView) => JSON.stringify(['search', 'searxng']) in view.basis;

/** The engines in the order they are asked: the order set, or the automatic one, keyless DuckDuckGo and Bing when nothing else can run. */
export function engineOrder(view: SearchView): string[] {
  if (view.engines.length) return view.engines;
  const ready = AUTO.filter((n) => (n === 'searxng' ? !!view.searxng : view.keys[n as KeyedEngine]?.configured));
  return ready.length ? ready : ['duckduckgo', 'bing'];
}

/** The order with one engine moved a place up (-1) or down (1). */
export function moved(order: string[], index: number, by: -1 | 1): string[] {
  const to = index + by;
  if (to < 0 || to >= order.length) return order;
  const next = [...order];
  [next[index], next[to]] = [next[to], next[index]];
  return next;
}

/** Whether an engine in the order can run now: a key or an address for the services that need one. */
export function canRun(view: SearchView, engine: string): boolean {
  if (engine === 'searxng') return !!view.searxng;
  if (engine in view.keys) return view.keys[engine as KeyedEngine].configured;
  return true;
}

/** The server's reasons, which name the problem, and its words for a status of its own. */
const RETURNED = /^The provider returned HTTP \d+\.$/;

/** A test's outcome in a line: that the key works and how long the search took, or the status and why. */
export function testLine(result: KeyTest, t: (key: string) => string): string {
  if (result.ok) return fill(t('Works, {n} ms'), result.elapsedMs);
  const reason = !result.reason ? '' : RETURNED.test(result.reason) ? t('The provider returned an error.') : t(result.reason);
  return [result.status ? `HTTP ${result.status}` : '', reason].filter(Boolean).join(' · ');
}

/** What a key's source says. */
function sourceText(key: KeySource, t: (key: string) => string): string {
  if (key.source === 'settings') return t('Set');
  if (key.source === 'env') return fill(t('From environment variable {n}'), key.env);
  return t('Not set');
}

type Change = Partial<Record<`${KeyedEngine}Key` | 'searxng', string>> & { engines?: string[] };

/** The search part of the Tools page: one row for each keyed service, SearXNG's address and the order. */
export function SearchSettings() {
  const t = useT();
  const [view, setView] = useState<SearchView | null>(null);
  const [error, setError] = useState<{ text: string; local: boolean } | null>(null);
  const [asked, setAsked] = useState(0);

  useEffect(() => {
    if (remoteMode) return;
    let live = true;
    setError(null);
    api<SearchView>('/search')
      .then((v) => live && setView(v))
      .catch((e) => live && setError({ text: errorText(e), local: e instanceof ApiError && e.status === 403 }));
    return () => {
      live = false;
    };
  }, [asked]);

  if (remoteMode || error?.local) return <SearchNote text={t('Search keys are set and tested on the computer.')} />;
  if (error)
    return (
      <SearchNote
        text={fill(t('The search settings could not load: {n}'), error.text)}
        retry={() => setAsked((n) => n + 1)}
        retryLabel={t('Try again')}
      />
    );
  if (!view) return null;
  return <SearchRows view={view} onView={setView} reload={() => setAsked((n) => n + 1)} />;
}

function SearchNote({ text, retry, retryLabel }: { text: string; retry?: () => void; retryLabel?: string }) {
  const t = useT();
  return (
    <Row
      id="search-keys"
      label={t('Search keys')}
      note={text}
      control={
        retry && (
          <button type="button" className="link" onClick={retry}>
            {retryLabel}
          </button>
        )
      }
    />
  );
}

/** The rows, drawn from a view; `onView` takes the view a change returns. */
export function SearchRows({
  view,
  onView,
  reload,
  tests: shown,
}: {
  view: SearchView;
  onView: (v: SearchView) => void;
  reload: () => void;
  /** Results to start with, for drawing each state in tests. */
  tests?: Partial<Record<KeyedEngine, KeyTest>>;
}) {
  const t = useT();
  const [busy, setBusy] = useState(false);
  const [tests, setTests] = useState<Partial<Record<KeyedEngine, KeyTest | 'testing'>>>(shown ?? {});

  /** A change to the global settings: only the fields changed, with the basis the view came with. */
  const save = async (change: Change, done?: () => void): Promise<boolean> => {
    setBusy(true);
    try {
      const next = await api<SearchView>('/search', { method: 'PUT', body: { ...change, basis: view.basis } });
      onView(next);
      done?.();
      toast(t('Saved'), 'info');
      return true;
    } catch (e) {
      settingSaveError(e, reload);
      return false;
    } finally {
      setBusy(false);
    }
  };

  const test = async (engine: KeyedEngine, key?: string) => {
    setTests((s) => ({ ...s, [engine]: 'testing' }));
    try {
      const result = await api<KeyTest>('/search/test', { body: key === undefined ? { engine } : { engine, key } });
      setTests((s) => ({ ...s, [engine]: result }));
    } catch (e) {
      setTests((s) => ({ ...s, [engine]: { ok: false, elapsedMs: 0, status: e instanceof ApiError ? e.status : null, reason: errorText(e) } }));
    }
  };
  const forget = (engine: KeyedEngine) => setTests((s) => ({ ...s, [engine]: undefined }));

  const order = engineOrder(view);
  const custom = view.engines.length > 0;
  // With nothing that needs a key or an address, the server asks DuckDuckGo and Bing together on each search.
  const keyless = !custom && order.includes('duckduckgo');
  return (
    <>
      {KEYED.map((engine) => (
        <KeyRow
          key={engine}
          engine={engine}
          source={view.keys[engine]}
          busy={busy}
          result={tests[engine]}
          onSave={(key, done) => save({ [`${engine}Key`]: key } as Change, () => {
            forget(engine);
            done();
          })}
          onTest={(key) => test(engine, key)}
          onDraft={() => forget(engine)}
        />
      ))}
      <SearxRow view={view} busy={busy} onSave={(address, done) => save({ searxng: address }, done)} />
      <Row
        id="search-order"
        label={t('Search order')}
        note={
          custom ? (
            <>
              {t('Each search asks every service in the list.')}
              {sep(t('Each search asks every service in the list.'))}
              <button type="button" className="link" disabled={busy} onClick={() => save({ engines: [] })}>
                {t('Restore automatic')}
              </button>
            </>
          ) : keyless ? (
            t('Each search asks every service in the list.')
          ) : (
            t('Automatic: the first that can run, the next only when it fails.')
          )
        }
        control={
          <ol className="search-order">
            {order.map((engine, i) => {
              const name = ENGINE_NAMES[engine] ?? engine;
              const up = fill(t('Move {n} up'), name);
              const down = fill(t('Move {n} down'), name);
              return (
                <li key={engine} className={canRun(view, engine) ? undefined : 'is-off'}>
                  <span className="search-order-at">{i + 1}</span>
                  <span className="search-order-name">{name}</span>
                  {!canRun(view, engine) && <span className="search-order-off">{t('Not set')}</span>}
                  <button type="button" className="icon-btn is-small" disabled={busy || i === 0} aria-label={up} data-tip={up} onClick={() => save({ engines: moved(order, i, -1) })}>
                    <ArrowUp size={14} />
                  </button>
                  <button type="button" className="icon-btn is-small" disabled={busy || i === order.length - 1} aria-label={down} data-tip={down} onClick={() => save({ engines: moved(order, i, 1) })}>
                    <ArrowDown size={14} />
                  </button>
                </li>
              );
            })}
          </ol>
        }
      />
    </>
  );
}

/** One service: its name and where its key comes from, a field for a new key, its test and its clearing. */
function KeyRow({
  engine,
  source,
  busy,
  result,
  onSave,
  onTest,
  onDraft,
}: {
  engine: KeyedEngine;
  source: KeySource;
  busy: boolean;
  result: KeyTest | 'testing' | undefined;
  onSave: (key: string, done: () => void) => Promise<boolean>;
  onTest: (key?: string) => void;
  onDraft: () => void;
}) {
  const t = useT();
  const [draft, setDraft] = useState('');
  const typed = draft.trim();
  const name = ENGINE_NAMES[engine];
  const testing = result === 'testing';
  return (
    <Row
      id={`search-${engine}`}
      label={name}
      // A key saved here is cleared from its line, as a setting is given back elsewhere on these pages; the fields stay
      // in one column. Cleared, a key in the environment is the one in use again.
      note={
        source.source === 'settings' ? (
          <>
            {sourceText(source, t)}
            {sep(sourceText(source, t))}
            <button type="button" className="link" disabled={busy} onClick={() => onSave('', () => {})}>
              {t('Clear key')}
            </button>
          </>
        ) : (
          sourceText(source, t)
        )
      }
      control={
        <span className="field-row search-key">
          <input
            type="password"
            className="set-input"
            autoComplete="off"
            spellCheck={false}
            value={draft}
            aria-label={fill(t('{n} API key'), name)}
            placeholder={t('Paste the API key')}
            onChange={(e) => {
              setDraft(e.target.value);
              onDraft();
            }}
            onKeyDown={(e) => e.key === 'Enter' && typed && !busy && void onSave(typed, () => setDraft(''))}
          />
          {typed && (
            <button type="button" className="btn" disabled={busy} onClick={() => onSave(typed, () => setDraft(''))}>
              {t('Save')}
            </button>
          )}
          <button type="button" className="btn" disabled={testing || (!typed && !source.configured)} onClick={() => onTest(typed || undefined)}>
            {testing ? t('Testing…') : t('Test')}
          </button>
        </span>
      }
    >
      {result && result !== 'testing' && (
        <p className={`set-note search-test ${result.ok ? 'is-ok' : 'is-bad'}`} role="status">
          {result.ok ? <CheckCircle size={14} weight="bold" /> : <WarningCircle size={14} weight="bold" />}
          <span>{testLine(result, t)}</span>
        </p>
      )}
    </Row>
  );
}

/** SearXNG: the address of an instance, shown as it is in use, saved or from SEARXNG_URL; saved empty, it is cleared. */
function SearxRow({ view, busy, onSave }: { view: SearchView; busy: boolean; onSave: (address: string, done: () => void) => Promise<boolean> }) {
  const t = useT();
  const [draft, setDraft] = useState<string | null>(null);
  const value = draft ?? view.searxng;
  const changed = draft !== null && draft.trim() !== view.searxng;
  const source: KeySource = { configured: !!view.searxng, source: searxSaved(view) ? 'settings' : view.searxng ? 'env' : null, env: 'SEARXNG_URL' };
  const done = () => setDraft(null);
  return (
    <Row
      id="search-searxng"
      label="SearXNG"
      note={sourceText(source, t)}
      control={
        <span className="field-row search-key">
          <input
            type="url"
            className="set-input"
            spellCheck={false}
            value={value}
            aria-label={t('SearXNG address')}
            placeholder="https://searx.example.org"
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => e.key === 'Enter' && changed && !busy && void onSave(value.trim(), done)}
          />
          <button type="button" className="btn" disabled={busy || !changed} onClick={() => onSave(value.trim(), done)}>
            {t('Save')}
          </button>
        </span>
      }
    />
  );
}
