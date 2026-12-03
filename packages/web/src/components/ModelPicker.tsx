import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { firstStep, leftRows, pointTo, typeAhead } from '../lib/focus';
import { actions, useStore } from '../lib/store';
import { useT } from '../lib/i18n';
import { fmtTokens } from '../lib/format';
import { isSetUp, openProviderSettings, refreshLists, STATE_WORDS, stateTone } from '../lib/providers';
import type { ModelView, ProviderView } from '../lib/types';
import { CaretDown, CaretRight, Check, MagnifyingGlass, Star, WarningCircle } from './icons';
import { Pen } from './Pen';
import { ProviderState } from './ProviderState';
import { Popover, anchorOf, type Anchor, type Placement } from './ui/Popover';
import '../styles/model-picker.css';

export function useModel(ref: string | undefined): ModelView | undefined {
  return useStore((s) => s.providers.flatMap((p) => p.models).find((m) => m.ref === ref));
}

const RECENT = 'favilla.recentModels';
const NO_FAVORITES: string[] = [];
/** The rail's own entry for the models picked lately, beside the providers' ids. */
const RECENT_PANE = '\u0000recent';
const FULL_OPTIONS = 48;
const SCROLL_BAND = 320;
const optionText = (text: string) => text.replace(/[ \t\r\n\f]+/g, ' ').replace(/^ | $/g, '');
const squash = (text: string) => text.toLowerCase().replace(/[^a-z0-9]+/g, '');

/**
 * The model's id, when it says something its name does not. Most ids are the name in lower case with hyphens, or the
 * name without its maker's prefix ("OpenAI: GPT-5" and openai/gpt-5): set under every name, they doubled each row
 * and told nothing. An id with a version or a date the name leaves out, or a name in another script, keeps it.
 */
function idHint(m: ModelView): string {
  const id = squash(m.id.split('/').pop() ?? m.id);
  return id && !squash(m.name).includes(id) ? m.id : '';
}

/** Find the rows touching the scroll band, with a band on either side for the next scroll. */
function optionWindow(list: HTMLDivElement, options: NodeListOf<HTMLButtonElement>) {
  const firstAfter = (y: number) => {
    let lo = 0, hi = options.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      const row = options[mid];
      if (row.offsetTop + row.offsetHeight <= y) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  };
  const top = Math.floor(list.scrollTop / SCROLL_BAND) * SCROLL_BAND;
  return { first: firstAfter(top - SCROLL_BAND), last: firstAfter(top + list.clientHeight + 2 * SCROLL_BAND) + 1 };
}

function readList(key: string): string[] | null {
  try {
    const v = JSON.parse(localStorage.getItem(key) ?? 'null');
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : null;
  } catch {
    return null;
  }
}

function writeList(key: string, list: string[]): void {
  try {
    localStorage.setItem(key, JSON.stringify(list));
  } catch {
    /* storage unavailable */
  }
}

/** A model the user picked, newest first, for the picker's recent models. */
function rememberModel(ref: string): void {
  if (ref) writeList(RECENT, [ref, ...(readList(RECENT) ?? []).filter((r) => r !== ref)].slice(0, 6));
}

/** Kept from working, or answering with nothing to use: worth a line over its models. */
const troubled = (p: ProviderView) => ['failed', 'warn'].includes(stateTone(p.state));

/** A provider's state where a count would stand: a square spark in the state's ink, the pen while its list comes. */
function StateMark({ p }: { p: ProviderView }) {
  const tone = stateTone(p.state);
  if (tone === 'busy') return <Pen width={10} />;
  return <span className="model-dot" data-tone={tone} aria-hidden="true" />;
}

/**
 * Models of every configured provider, the current one checked, in a plate of one size. With two providers or more,
 * the providers stand in a rail on the left, the models picked lately first, and the models of the one chosen on the
 * right; a search reads every provider at once, each row naming its provider. A provider set up and kept from working
 * says so with a mark in the rail and a line over its models that opens its settings. Every row is one line: the
 * name, the id only when it tells something the name does not, the provider where the list mixes them, the window,
 * and a star. Starred models stand in a group of their own over the list, whatever provider is shown, until a search.
 */
export function ModelPicker({ value, onPick, placement = 'top-start', className }: { value: string; onPick: (ref: string) => void; placement?: Placement; className?: string }) {
  const t = useT();
  const providers = useStore((s) => s.providers);
  const favoriteModels = useStore((s) => s.favoriteModels) ?? NO_FAVORITES;
  const btn = useRef<HTMLButtonElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const [anchor, setAnchor] = useState<Anchor | null>(null);
  const [q, setQ] = useState('');
  // The row the keys or the pointer are on; none when the picker opens, so the search's caret is its one focus and
  // the current model is marked by its check alone.
  const [active, setActive] = useState(-1);
  // The rail entry picked by hand; until then the picker opens where it is most use (paneOnOpen).
  const [chosenPane, setPane] = useState<string | null>(null);
  const uid = useId();
  const current = useModel(value);
  const field = !!className?.split(' ').includes('is-field');
  const [visible, setVisible] = useState({ first: 0, last: 28 });
  const [focused, setFocused] = useState(-1);
  const needle = q.trim().toLowerCase();
  const searching = !!needle;

  const working = useMemo(() => providers.filter((p) => p.configured && p.models.length), [providers]);
  // Set up, with no models to choose from: a key turned down, an address that does not answer, a list on its way.
  const stuck = useMemo(() => providers.filter((p) => isSetUp(p) && !(p.configured && p.models.length) && p.state !== 'ready'), [providers]);
  const split = working.length + stuck.length >= 2;
  const mixed = working.length > 1;
  const nameOf = useMemo(() => new Map(providers.map((p) => [p.id, p.name])), [providers]);
  const total = working.reduce((n, p) => n + p.models.length, 0);
  const found = useMemo(
    () => (searching ? working.flatMap((p) => p.models.filter((m) => `${m.ref} ${m.name} ${p.name}`.toLowerCase().includes(needle))) : []),
    [working, searching, needle],
  );
  const owner = providers.find((p) => p.id === current?.provider);
  const hurt = !!owner && stateTone(owner.state) === 'failed';
  // The models picked lately, where the list is long enough to need them.
  const recent = useMemo(() => {
    if (!split && total <= 8) return [];
    const all = working.flatMap((p) => p.models);
    return (readList(RECENT) ?? []).map((ref) => all.find((m) => m.ref === ref)).filter((m): m is ModelView => !!m).slice(0, split ? 6 : 4);
    // `anchor`: read again each time the list opens.
  }, [working, split, total, anchor]);
  const starred = useMemo(() => new Set(favoriteModels), [favoriteModels]);
  // The starred models a configured provider still has, in the order they were starred.
  const favorites = useMemo(() => {
    if (!favoriteModels.length) return [];
    const all = new Map(working.flatMap((p) => p.models.map((m) => [m.ref, m] as const)));
    return favoriteModels.map((ref) => all.get(ref)).filter((m): m is ModelView => !!m);
  }, [favoriteModels, working]);
  const rail = useMemo(() => [...(recent.length ? [RECENT_PANE] : []), ...working.map((p) => p.id), ...stuck.map((p) => p.id)], [recent, working, stuck]);
  // Opened, the picker shows the models picked lately when there are a few to go back to, or the current one's provider.
  const paneOnOpen = recent.length >= 2 ? RECENT_PANE : owner && rail.includes(owner.id) ? owner.id : rail[0];
  const pane = chosenPane && rail.includes(chosenPane) ? chosenPane : paneOnOpen;
  const paneProvider = pane === RECENT_PANE ? undefined : providers.find((p) => p.id === pane);

  /** What the arrow keys move through: the rows the list shows, in their order. */
  const rows = useMemo(() => {
    if (searching) return found;
    if (!split) return [...favorites, ...recent, ...working.flatMap((p) => p.models)];
    if (pane === RECENT_PANE) return [...favorites, ...recent];
    return [...favorites, ...(paneProvider?.configured ? paneProvider.models : [])];
  }, [searching, found, split, favorites, recent, working, pane, paneProvider]);
  const windowed = rows.length > FULL_OPTIONS;
  const optionsOf = (el: HTMLDivElement) => el.querySelectorAll<HTMLButtonElement>('[role="option"]');
  const showWindow = (el: HTMLDivElement, options = optionsOf(el)) => {
    const next = optionWindow(el, options);
    setVisible((old) => (old.first === next.first && old.last === next.last ? old : next));
  };

  const [reading, setReading] = useState(false);
  const readAgain = async () => {
    setReading(true);
    try {
      await refreshLists(providers.filter((p) => p.enabled && p.lists && (isSetUp(p) || p.local)).map((p) => p.id));
    } finally {
      setReading(false);
    }
  };
  const toSettings = (id?: string) => {
    setAnchor(null);
    openProviderSettings(id);
  };

  // Every row is one line, so one drawn row gives the height every undrawn one keeps.
  useLayoutEffect(() => {
    const el = list.current;
    if (!anchor || !el || !windowed) return;
    const options = optionsOf(el);
    if (options[0]) el.style.setProperty('--model-option-height', getComputedStyle(options[0]).height);
    showWindow(el, options);
  }, [anchor, rows, windowed, field]);

  useEffect(() => {
    if (!anchor) return;
    setQ('');
    setPane(null);
    // Typing filters at once where there is a keyboard; on a touch screen the keyboard would cover the list.
    if (typeAhead()) requestAnimationFrame(() => input.current?.focus());
  }, [anchor]);
  // Another provider's models start at their top, with the current model in sight when it is among them.
  useLayoutEffect(() => {
    const el = list.current;
    if (!anchor || !el) return;
    el.scrollTop = 0;
    requestAnimationFrame(() => el.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' }));
  }, [anchor, pane, searching]);
  // A query lights its best match, the one Enter takes; an empty one, or another provider's list, lights nothing.
  useEffect(() => setActive(q ? 0 : -1), [q, anchor, pane]);
  useEffect(() => {
    list.current?.querySelector('.is-active')?.scrollIntoView({ block: 'nearest' });
  }, [active]);

  const choose = (m: ModelView) => {
    // A choice made from inside the list gives the keys back to the button, as a select's menu does.
    const held = !!list.current?.closest('.popover')?.contains(document.activeElement);
    setAnchor(null);
    rememberModel(m.ref);
    if (m.ref !== value) onPick(m.ref);
    if (held) requestAnimationFrame(() => btn.current?.focus());
  };

  // Where the rows mix providers, each says whose it is: two providers' Gemini 4 Neon are otherwise one name twice.
  const namesProvider = mixed && (searching || !split || pane === RECENT_PANE);
  let nextIndex = 0;
  const item = (key: string, m: ModelView, own: boolean) => {
    const i = nextIndex++;
    const from = own ? nameOf.get(m.provider) ?? '' : '';
    // Where the row names its provider, that is what tells two models apart; the id is left to a provider's own list.
    const hint = from ? '' : idHint(m);
    const tokens = fmtTokens(m.contextWindow);
    // A real button in every slot keeps the browser's Tab order and the listbox's whole option set.
    const draw = !windowed || i === 0 || i === active || i === focused || (i >= visible.first && i < visible.last);
    const star = starred.has(m.ref);
    const starWord = star ? t('Remove from favorites') : t('Add to favorites');
    return (
      <div key={key} className={`model-line ${star ? 'is-starred' : ''}`} role="none">
        <button
          type="button"
          id={`${uid}-${i}`}
          role="option"
          aria-selected={m.ref === value}
          aria-label={draw ? undefined : [optionText(m.name), hint, from, tokens].filter(Boolean).join(' ')}
          className={`menu-item model-row ${i === active ? 'is-active' : ''}${draw ? '' : ' model-option-shell'}`}
          onPointerMove={(e) => (i !== active && setActive(i), pointTo(e.currentTarget))}
          onFocus={() => (windowed && setFocused(i), setActive(i))}
          onBlur={(e) => (windowed && setFocused(-1), leftRows(e) && setActive(-1))}
          onClick={() => choose(m)}
        >
          {draw && <>
            <span className="model-check">{m.ref === value && <Check size={12} weight="bold" />}</span>
            <span className="model-name">{m.name}</span>
            {hint && <span className="model-id mono">{hint}</span>}
            <span className="model-meta">
              {from && <span className="model-from">{from}</span>}
              {tokens && <span className="num">{tokens}</span>}
            </span>
          </>}
        </button>
        {draw && (
          <button
            type="button"
            className="model-star"
            aria-pressed={star}
            aria-label={`${starWord}: ${optionText(m.name)}`}
            data-tip={starWord}
            // A pointer keeps the keys in the search, as the rail does; the star neither picks the model nor shuts the list.
            onMouseDown={(e) => typeAhead() && e.preventDefault()}
            onClick={(e) => {
              e.stopPropagation();
              actions.toggleFavoriteModel(m.ref);
            }}
          >
            <Star size={13} weight={star ? 'fill' : 'regular'} />
          </button>
        )}
      </div>
    );
  };

  /** A provider kept from working, over its models or in their place: what is wrong, and the way to its settings. */
  const note = (p: ProviderView) => (
    <button type="button" className="model-note" data-tone={stateTone(p.state)} onClick={() => toSettings(p.id)}>
      <span className="model-note-state"><ProviderState p={p} marks={false} /></span>
      <span className="model-note-go">{t('Open settings')}</span>
      <CaretRight size={10} />
    </button>
  );

  const railLabel = (id: string) => (id === RECENT_PANE ? t('Recent') : nameOf.get(id) ?? id);
  const movePane = (step: number) => {
    const at = rail.indexOf(pane);
    setPane(rail[(at + step + rail.length) % rail.length]);
  };

  /** The starred models, over whatever the list shows until a search: each names its provider where there are several. */
  const favoriteGroup = () =>
    favorites.length > 0 && (
      <div className="model-group is-favorites" role="group" aria-label={t('Favorites')}>
        <div className="menu-label">{t('Favorites')}</div>
        {favorites.map((m) => item(`favorite:${m.ref}`, m, mixed))}
      </div>
    );

  const listBody = () => {
    if (searching) return listRest();
    return (
      <>
        {favoriteGroup()}
        {listRest()}
      </>
    );
  };

  const listRest = () => {
    if (searching) {
      if (!found.length) return <div className="pop-empty"><p>{t('No model matches.')}</p></div>;
      return found.map((m) => item(`found:${m.ref}`, m, mixed));
    }
    if (!working.length && !stuck.length) {
      return (
        <div className="pop-empty">
          <p>{t('No models yet.')}</p>
          <button type="button" className="btn is-small" onClick={() => toSettings()}>{t('Set up a provider')}</button>
        </div>
      );
    }
    if (!split) {
      // One provider: its name over its models, and over them the models picked lately when the list is long.
      const p = working[0];
      return (
        <>
          {!p && <div className="pop-empty"><p>{t('No models yet.')}</p></div>}
          {recent.length > 0 && (
            <div className="model-group" role="group" aria-label={t('Recent')}>
              <div className="menu-label">{t('Recent')}</div>
              {recent.map((m) => item(`recent:${m.ref}`, m, false))}
            </div>
          )}
          {p && (
            <div className="model-group" role="group" aria-label={p.name}>
              {(recent.length > 0 || favorites.length > 0 || p.state !== 'ready') && <div className="menu-label">{p.name}</div>}
              {troubled(p) && note(p)}
              {p.models.map((m) => item(`${p.id}:${m.ref}`, m, false))}
            </div>
          )}
        </>
      );
    }
    if (pane === RECENT_PANE) return withLabel(t('Recent'), recent.map((m) => item(`recent:${m.ref}`, m, mixed)));
    const p = paneProvider;
    if (!p) return null;
    if (!(p.configured && p.models.length)) {
      return (
        <div className="model-blank">
          <span className="model-blank-state"><ProviderState p={p} marks={false} /></span>
          {p.error && <span className="model-blank-why">{p.error}</span>}
          <button type="button" className="btn is-small" onClick={() => toSettings(p.id)}>{t('Open settings')}</button>
        </div>
      );
    }
    return withLabel(p.name, (
      <>
        {troubled(p) && note(p)}
        {p.models.map((m) => item(`${p.id}:${m.ref}`, m, false))}
      </>
    ));
  };

  /** A rail's pane under the favourites: its name over it, so the two lists read apart; alone, it needs none. */
  const withLabel = (label: string, body: ReactNode) =>
    favorites.length > 0 ? (
      <div className="model-group" role="group" aria-label={label}>
        <div className="menu-label">{label}</div>
        {body}
      </div>
    ) : (
      body
    );

  return (
    <>
      <button
        ref={btn}
        type="button"
        className={`select model-select ${anchor ? 'is-open' : ''} ${className ?? ''}`}
        aria-haspopup="dialog"
        aria-expanded={!!anchor}
        data-tip={anchor ? undefined : hurt ? `${owner.name}: ${t(STATE_WORDS[owner.state as keyof typeof STATE_WORDS])}` : t('Model')}
        onClick={() => setAnchor(anchor ? null : anchorOf(btn.current!))}
      >
        <span className="select-value">{current?.name ?? (value.split('/').pop() || t('Choose a model'))}</span>
        {hurt && <WarningCircle size={12} weight="bold" className="model-hurt" aria-label={t(STATE_WORDS[owner.state as keyof typeof STATE_WORDS])} />}
        <CaretDown size={11} className="select-caret" />
      </button>
      {anchor && (
        <Popover
          anchor={anchor}
          placement={placement}
          onClose={() => setAnchor(null)}
          ignore={btn.current}
          className={`model-pop ${split ? 'is-split' : ''} ${field ? 'is-field-list' : ''}`}
          label={t('Model')}
          minWidth={field ? anchor.w : undefined}
          gap={field ? 4 : undefined}
        >
          <label className="pop-search">
            <MagnifyingGlass size={14} />
            <input
              ref={input}
              placeholder={t('Search models')}
              value={q}
              onChange={(e) => setQ(e.target.value)}
              onKeyDown={(e) => {
                const chosen = rows.findIndex((m) => m.ref === value);
                if (e.key === 'ArrowDown') e.preventDefault(), setActive((a) => firstStep(a, 1, rows.length, chosen));
                else if (e.key === 'ArrowUp') e.preventDefault(), setActive((a) => firstStep(a, -1, rows.length, chosen));
                else if (e.key === 'Enter' && rows[active]) e.preventDefault(), choose(rows[active]);
                // With nothing typed the caret has nowhere to go: left and right step through the rail.
                else if (split && !q && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) e.preventDefault(), movePane(e.key === 'ArrowLeft' ? -1 : 1);
              }}
              role="combobox"
              aria-expanded="true"
              aria-controls={`${uid}-list`}
              aria-activedescendant={rows[active] ? `${uid}-${active}` : undefined}
            />
          </label>
          <div className="model-body">
            {split && !searching && (
              <div className="model-rail" role="group" aria-label={t('Providers')}>
                {rail.map((id) => {
                  const p = id === RECENT_PANE ? undefined : providers.find((x) => x.id === id);
                  const on = id === pane;
                  const word = p && p.state !== 'ready' ? t(STATE_WORDS[p.state as keyof typeof STATE_WORDS]) : undefined;
                  return (
                    <button
                      type="button"
                      key={id}
                      className={`model-rail-item ${on ? 'is-on' : ''} ${id === RECENT_PANE ? 'is-recent' : ''}`}
                      aria-pressed={on}
                      data-tip={word}
                      // A pointer keeps the keys in the search, so typing still filters after a provider is picked.
                      onMouseDown={(e) => typeAhead() && e.preventDefault()}
                      onClick={() => setPane(id)}
                    >
                      <span className="model-rail-name">{railLabel(id)}</span>
                      {p && (p.state !== 'ready' ? <StateMark p={p} /> : <span className="model-rail-count num">{p.models.length}</span>)}
                    </button>
                  );
                })}
              </div>
            )}
            <div
              className="pop-scroll model-list"
              ref={list}
              id={`${uid}-list`}
              role="listbox"
              aria-label={searching ? t('Search models') : split ? railLabel(pane) : t('Model')}
              onScroll={windowed ? (e) => showWindow(e.currentTarget) : undefined}
            >
              {listBody()}
            </div>
          </div>
          {!split && !searching && stuck.length > 0 && (
            <div className="pop-stuck">
              {stuck.map((p) => (
                <button type="button" key={p.id} className="pop-stuck-row" onClick={() => toSettings(p.id)}>
                  <span className="pop-stuck-name">{p.name}</span>
                  <span className="pop-stuck-state"><ProviderState p={p} marks={false} /></span>
                  <CaretRight size={10} className="pop-stuck-caret" />
                </button>
              ))}
            </div>
          )}
          <div className="pop-foot">
            <button type="button" className="pop-foot-btn" disabled={reading} onClick={readAgain}>
              {reading && <Pen width={11} />} {reading ? t('Refreshing…') : t('Refresh lists')}
            </button>
            <button type="button" className="pop-foot-btn" onClick={() => toSettings()}>
              {t('Manage providers')}
            </button>
          </div>
        </Popover>
      )}
    </>
  );
}
