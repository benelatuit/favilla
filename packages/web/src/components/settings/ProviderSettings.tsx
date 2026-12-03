import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { api } from '../../lib/api';
import { actions, confirmDialog, getState, settingSaveError, toast, useStore } from '../../lib/store';
import { count, fill, resolveLang, useT } from '../../lib/i18n';
import { relativeTime, shortTime } from '../../lib/format';
import { hostOf, isSetUp, keyPlace, maskKey, refreshLists, stateTone } from '../../lib/providers';
import type { ProviderView } from '../../lib/types';
import { ArrowsClockwise, Plus, Trash, Warning, WarningCircle } from '../icons';
import { Pen } from '../Pen';
import { ProviderState } from '../ProviderState';
import { Select } from '../ui/Select';
import { DetailFoot, Group, Item, Page, Row, useSettingDraft, useSettingsNav } from './Rows';

/**
 * Settings > Providers. Each provider says in its line whether it can be used and, when it cannot, why: no key, a key
 * turned down, quota used up, no answer from its address, its list on its way. Opened, it shows what it uses one fact
 * a line (its key by the last characters and where the key is kept, its models and when they were read, its address),
 * each changed in place, and what to do about what is wrong above them.
 */

const useLang = () => useStore((s) => resolveLang(s.info?.config.language));

/** One fact about a provider: its name, its value, and what can be done with it at the end of the line. */
function Fact({ label, acts, children }: { label: string; acts?: ReactNode; children: ReactNode }) {
  return (
    <div className="prov-fact">
      <dt>{label}</dt>
      <dd>
        <span className="prov-value">{children}</span>
        {acts && <span className="prov-acts">{acts}</span>}
      </dd>
    </div>
  );
}

/** Escape in a field that edits a fact puts the fact back, and leaves the settings open. */
const onEscape = (cancel: () => void) => (e: KeyboardEvent) => {
  if (e.key !== 'Escape') return;
  e.stopPropagation();
  cancel();
};

/** What is wrong with a provider and what to do about it, over its facts. */
function Trouble({ p }: { p: ProviderView }) {
  const t = useT();
  const lang = useLang();
  const host = hostOf(p.baseUrl);
  const text =
    p.state === 'quota'
      ? p.trouble
        ? fill(t('A request was turned down for quota or credit at {n}. Save a key that has credit, or pick another model.'), shortTime(p.trouble.at, lang))
        : t('The provider turns requests down for quota or credit. Save a key that has credit, or pick another model.')
      : p.state === 'key-refused'
        ? t('The provider turned this key down. Save a valid key.')
        : p.state === 'unreachable'
          ? fill(t('Nothing answered at {n}. Check that the server is running and the address is right.'), host)
          : p.state === 'absent'
            ? fill(t('Nothing is running at {n}. Start the server, then refresh.'), host)
            : p.state === 'no-models'
              ? t('The server lists no models. Add the ids it takes below.')
              : p.state === 'error'
                ? p.error
                : p.state === 'off'
                  ? t('Disabled: its models stay out of the model list.')
                  : undefined;
  if (!text) return null;
  const tone = stateTone(p.state);
  return (
    <p className={`prov-note is-${tone}`} role={tone === 'failed' ? 'alert' : undefined}>
      {tone === 'failed' ? <WarningCircle size={14} weight="bold" /> : tone === 'warn' ? <Warning size={14} weight="bold" /> : null}
      <span>{text}</span>
    </p>
  );
}

/**
 * The key: its last characters and where it is kept, replaced or removed in place; a field to paste one into when
 * there is none. A key saved in Favilla behind one from the environment or the config file is said to be unused, since
 * the other is the one sent.
 */
function KeyFact({ p }: { p: ProviderView }) {
  const t = useT();
  const draft = useSettingDraft('', p.basis);
  const [editing, setEditing] = useState(false);
  const [busy, setBusy] = useState(false);
  const open = editing || !p.key;
  const cancel = () => {
    draft.clear();
    setEditing(false);
  };
  const save = async (key: string) => {
    setBusy(true);
    try {
      const after = await api<ProviderView>(`/providers/${p.id}/key`, { body: { key, basis: draft.basis } });
      draft.saved();
      setEditing(false);
      await actions.loadProviders();
      if (!key) toast(t('Saved'), 'info');
      else if (after?.state === 'key-refused') toast(t('The provider turned down the API key. Check it below.'), 'error');
      else toast(t('Saved'), 'info');
    } catch (e) {
      settingSaveError(e, async () => {
        await actions.loadProviders();
        draft.clear();
      });
    } finally {
      setBusy(false);
    }
  };
  const typed = draft.value.trim();
  const keyless = p.local && p.auth === 'none';
  return (
    <>
      <Fact
        label={t('API key')}
        acts={
          !open && (
            <>
              <button type="button" className="link" onClick={() => setEditing(true)}>
                {t('Replace')}
              </button>
              {p.key?.from === 'saved' && (
                <button type="button" className="link" disabled={busy} onClick={() => save('')}>
                  {t('Remove')}
                </button>
              )}
            </>
          )
        }
      >
        {open ? (
          <span className="field-row prov-edit">
            <input
              type="password"
              className="set-input"
              autoComplete="off"
              spellCheck={false}
              autoFocus={editing}
              value={draft.value}
              aria-label={t('API key')}
              placeholder={keyless ? t('Not needed for servers on this computer') : t('Paste the API key')}
              onChange={(e) => draft.change(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && typed && !busy) void save(typed);
                if (p.key) onEscape(cancel)(e);
              }}
            />
            <button type="button" className="btn" disabled={!typed || busy} onClick={() => save(typed)}>
              {t('Save')}
            </button>
            {p.key && (
              <button type="button" className="btn btn-quiet" onClick={cancel}>
                {t('Cancel')}
              </button>
            )}
          </span>
        ) : (
          <>
            <span className="prov-key mono">{maskKey(p.key!.tail)}</span>
            <span className="prov-from">{keyPlace(p.key!, t)}</span>
          </>
        )}
      </Fact>
      {p.saved && !p.saved.used && p.key && (
        <p className="prov-aside">
          <span>{fill(t('The key saved in Favilla, {n}, is not used: the one above comes first.'), maskKey(p.saved.tail))}</span>{' '}
          <button type="button" className="link" disabled={busy} onClick={() => save('')}>
            {t('Remove the saved key')}
          </button>
        </p>
      )}
    </>
  );
}

/** How many models came and when, read again on request through the server's own listing. */
function ModelsFact({ p }: { p: ProviderView }) {
  const t = useT();
  const lang = useLang();
  const [busy, setBusy] = useState(false);
  const reading = busy || p.fetching;
  const refresh = async () => {
    setBusy(true);
    try {
      await refreshLists([p.id]);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Fact
      label={t('Models')}
      acts={
        p.lists &&
        !reading && (
          <button type="button" className="link" onClick={refresh}>
            <ArrowsClockwise size={14} /> {t('Refresh')}
          </button>
        )
      }
    >
      {reading ? (
        <span className="prov-reading">
          <Pen width={12} /> {t('Reading models…')}
        </span>
      ) : (
        <>
          <span>{count(t, p.models.length, '{n} model', '{n} models')}</span>
          {p.fetched ? <span className="prov-from">{fill(t('read {n}'), relativeTime(p.fetched, lang))}</span> : null}
        </>
      )}
    </Fact>
  );
}

/** The address, changed in place and asked for its models at once: a new address is checked as it is saved. */
function AddressFact({ p }: { p: ProviderView }) {
  const t = useT();
  const base = useSettingDraft(p.baseUrl, p.basis);
  const [editing, setEditing] = useState(false);
  const url = base.value.trim();
  const cancel = () => {
    base.clear();
    setEditing(false);
  };
  const save = () =>
    actions
      .setConfig({ providers: { [p.id]: { baseUrl: url } } }, base.basis)
      .then(() => {
        base.saved();
        setEditing(false);
        return refreshLists([p.id]);
      })
      .then(() => toast(t('Saved'), 'info'))
      .catch((e) =>
        settingSaveError(e, async () => {
          await actions.loadProviders();
          base.clear();
        }),
      );
  const valid = /^https?:\/\/[^\s/]+/.test(url) && url !== base.initial;
  return (
    <Fact
      label={t('Base URL')}
      acts={
        !editing && (
          <button type="button" className="link" onClick={() => setEditing(true)}>
            {t('Change')}
          </button>
        )
      }
    >
      {editing ? (
        <span className="field-row prov-edit">
          <input
            type="text"
            className="set-input"
            spellCheck={false}
            autoFocus
            value={base.value}
            aria-label={t('Base URL')}
            onChange={(e) => base.change(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && valid) void save();
              onEscape(cancel)(e);
            }}
          />
          <button type="button" className="btn" disabled={!valid} onClick={save}>
            {t('Save')}
          </button>
          <button type="button" className="btn btn-quiet" onClick={cancel}>
            {t('Cancel')}
          </button>
        </span>
      ) : (
        <span className="prov-address mono">{p.baseUrl}</span>
      )}
    </Fact>
  );
}

/**
 * The models a provider's server does not list, added by hand under its address. What it lists comes by itself; a
 * model added here takes its window from its family until one is set under Models.
 */
function ProviderModels({ p }: { p: ProviderView }) {
  const t = useT();
  const id = useSettingDraft('', p.basis);
  const [busy, setBusy] = useState(false);
  const added = p.added ?? [];
  const listed = p.models.length - added.length;
  const want = id.value.trim();
  const known = added.some((m) => m.id === want) ? 'added' : p.models.some((m) => m.id === want) ? 'listed' : null;
  const valid = !!want && !/\s/.test(want) && !known;
  const near = valid && listed > 0 ? nearMiss(want, p.models.filter((m) => !added.some((a) => a.id === m.id)).map((m) => m.id)) : undefined;
  const change = async (method: 'POST' | 'DELETE', model: string) => {
    setBusy(true);
    try {
      await api(`/providers/${p.id}/models`, { method, body: { id: model, basis: method === 'POST' ? id.basis : p.basis } });
      await actions.loadProviders();
      if (method === 'POST') id.saved();
    } catch (e) {
      settingSaveError(e, async () => { await actions.loadProviders(); id.clear(); });
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      {added.length > 0 && (
        <div className="field">
          <span>{t('Models added by hand')}</span>
          <ul className="overrides">
            {added.map((m) => (
              <li key={m.id}>
                <span className="mono">{m.id}</span>
                <span className="num">{fill(t('{n} tokens'), m.contextWindow.toLocaleString())}</span>
                <button type="button" className="link" disabled={busy} onClick={() => change('DELETE', m.id)}>
                  {t('Remove')}
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}
      <div>
        <div className="field-row">
          <label className="field">
            <span>{t('Add a model')}</span>
            <input type="text" spellCheck={false} value={id.value} placeholder={t('The model id, as the provider names it')} onChange={(e) => id.change(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && valid && !busy && change('POST', want)} />
          </label>
          <button type="button" className="btn" disabled={!valid || busy} onClick={() => change('POST', want)}>
            {t('Add')}
          </button>
        </div>
        <p className={known || near ? 'field-note is-warn' : 'field-note'}>
          {known === 'listed'
            ? t('The provider already lists this model.')
            : known === 'added'
              ? t('This model is already added.')
              : near
                ? fill(t('The provider lists {n}: check the spelling.'), near)
                : listed > 0
                ? fill(t('{n} come from the provider. Add one it does not list; its context window and pictures are set under Models.'), listed)
                : t('For a server that does not list its models. The context window and pictures are set under Models.')}
        </p>
      </div>
    </>
  );
}

/**
 * A listed id within a letter or two of the one typed, case aside: what a misspelt name most likely meant. A model
 * added by hand under a provider that lists its own had been taken without a word, to fail only when first asked.
 */
function nearMiss(want: string, ids: string[]): string | undefined {
  const w = want.toLowerCase();
  let best: string | undefined;
  let room = w.length >= 6 ? 2 : 1;
  for (const id of ids) {
    const l = id.toLowerCase();
    // Ids apart only in their digits are most likely another version (gpt-6.2 beside a listed gpt-6.1), not a typo.
    if (l !== w && l.replace(/\d/g, '') === w.replace(/\d/g, '')) continue;
    const d = editDistance(w, l, room);
    if (d <= room) [best, room] = [id, d - 1];
    if (room < 0) break;
  }
  return best;
}

/** Levenshtein distance, given up at more than `most`. */
function editDistance(a: string, b: string, most: number): number {
  if (Math.abs(a.length - b.length) > most) return most + 1;
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const row = [i];
    for (let j = 1; j <= b.length; j++) row[j] = Math.min(prev[j] + 1, row[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    if (Math.min(...row) > most) return most + 1;
    prev = row;
  }
  return prev[b.length];
}

/**
 * What to say about a provider just added, from what the server made of it, when its line does not say it already: a
 * first run had shown a green "Added, with 1 model" over a key the server turned down. One that cannot be used opens
 * with what is wrong written over its facts.
 */
function reportAdded(p: ProviderView, t: (k: string) => string, typed: string[]): void {
  if (p.state === 'no-key') return toast(t('Added. This address needs an API key: enter it below.'), 'warn');
  if (p.state === 'key-refused') return toast(t('The provider turned down the API key. Check it below.'), 'error');
  if (p.state !== 'ready') return;
  // Typed ids the server's own list leaves out: a misspelt name otherwise shows up only as a failed request later.
  const listed = p.models.filter((m) => !(p.added ?? []).some((a) => a.id === m.id));
  const unlisted = listed.length ? typed.filter((id) => !listed.some((m) => m.id === id)) : [];
  if (unlisted.length) return toast(fill(t('Added. The provider does not list {n}: check the spelling.'), unlisted.join(', ')), 'warn');
  toast(fill(t('Added, with {n} models.'), p.models.length), 'info');
}

/** The request formats a provider can speak; most servers, gateways and local runners take the first. */
const API_KINDS = [
  { value: 'openai-chat', label: 'OpenAI-compatible', hint: 'Chat Completions' },
  { value: 'openai-responses', label: 'OpenAI Responses' },
  { value: 'anthropic', label: 'Anthropic Messages' },
  { value: 'gemini', label: 'Gemini' },
];

const LOCAL = /^https?:\/\/(localhost|127\.|\[::1\]|0\.0\.0\.0)/i;

/**
 * A provider of the user's own: any server that speaks one of the formats above. The address comes first, as it is
 * what one has; the name is its host until another is typed, and a server on this computer needs no key.
 */
function AddProvider({ onDone }: { onDone: (id?: string) => void }) {
  const t = useT();
  const [baseUrl, setBaseUrl] = useState('');
  const [key, setKey] = useState('');
  const [name, setName] = useState('');
  const [kind, setKind] = useState('openai-chat');
  const [models, setModels] = useState('');
  const [busy, setBusy] = useState(false);
  const form = useRef<HTMLDivElement>(null);
  // It opens under the whole list of providers: on a short window most of it was below the edge.
  // In braces: Chromium's scrollIntoView now returns a promise, which React would take for the cleanup and call.
  useEffect(() => {
    form.current?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  }, []);
  const url = baseUrl.trim();
  const valid = /^https?:\/\/[^\s/]+/.test(url);
  const host = valid ? hostOf(url) : '';
  const save = async () => {
    setBusy(true);
    try {
      const typed = models.split(/[\s,]+/).filter(Boolean);
      const p = await api<ProviderView>('/providers', { body: { name: name.trim() || host, api: kind, baseUrl: url, key: key.trim() || undefined, models: typed } });
      await actions.loadProviders();
      reportAdded(p, t, typed);
      onDone(p.id);
    } catch (e) {
      toast((e as Error).message, 'error');
    } finally {
      setBusy(false);
    }
  };
  const submit = (e: KeyboardEvent) => e.key === 'Enter' && valid && !busy && void save();
  return (
    <div className="set-form" ref={form}>
      <div className="field-grid">
        <label className="field">
          <span>{t('Base URL')}</span>
          <input type="text" spellCheck={false} autoFocus value={baseUrl} placeholder="https://openrouter.ai/api/v1" onChange={(e) => setBaseUrl(e.target.value)} onKeyDown={submit} />
        </label>
        <label className="field">
          <span>{t('API key')}</span>
          <input type="password" autoComplete="off" spellCheck={false} value={key} placeholder={LOCAL.test(url) ? t('Not needed for servers on this computer') : t('Paste the API key')} onChange={(e) => setKey(e.target.value)} onKeyDown={submit} />
        </label>
        <label className="field">
          <span>{t('Name')}</span>
          <input type="text" spellCheck={false} value={name} placeholder={host || 'OpenRouter'} onChange={(e) => setName(e.target.value)} onKeyDown={submit} />
        </label>
        <div className="field">
          <span>{t('Request format')}</span>
          <Select value={kind} options={API_KINDS.map((k) => ({ value: k.value, label: k.label, hint: k.hint }))} onChange={setKind} className="is-field" />
        </div>
      </div>
      <label className="field">
        <span>{t('Models')}</span>
        <input type="text" spellCheck={false} value={models} placeholder={t('Optional: model ids separated by commas, when the server does not list them')} onChange={(e) => setModels(e.target.value)} onKeyDown={submit} />
      </label>
      <div className="row-actions">
        <button type="button" className="btn btn-primary" disabled={!valid || busy} onClick={save}>
          {busy ? t('Connecting…') : t('Add provider')}
        </button>
        <button type="button" className="btn btn-quiet" disabled={busy} onClick={() => onDone()}>
          {t('Cancel')}
        </button>
      </div>
    </div>
  );
}

/** The line under a provider's name: the key by its end, or the address of a server of one's own. */
function metaOf(p: ProviderView, t: (k: string) => string): string | undefined {
  const key = p.key ? `${t('API key')} ${maskKey(p.key.tail)}` : '';
  // A provider added without a name is called by its host already: the host is not said twice.
  if (p.custom || p.local) return [hostOf(p.baseUrl) === p.name ? '' : hostOf(p.baseUrl), key].filter(Boolean).join(' · ') || undefined;
  return key ? `${key} · ${keyPlace(p.key!, t)}` : undefined;
}

/** One provider: its state at a glance; opened, what is wrong with it, then its key, models and address. */
function ProviderItem({ p, open, onToggle, onClose }: { p: ProviderView; open: boolean; onToggle: () => void; onClose: () => void }) {
  const t = useT();
  const remove = async () => {
    const ok = await confirmDialog({ title: fill(t('Remove {n}?'), p.name), body: t('Its settings and stored key are deleted. Sessions that used it keep their history.'), confirm: t('Remove'), cancel: t('Cancel'), danger: true });
    if (!ok) return;
    try {
      await api(`/providers/${p.id}`, { method: 'DELETE', body: { basis: p.basis } });
      onClose();
      await actions.loadProviders();
    } catch (e) {
      settingSaveError(e, async () => { await actions.loadProviders(); onClose(); });
    }
  };
  const turn = (enabled: boolean) =>
    actions
      .setConfig({ providers: { [p.id]: { enabled } } }, p.basis)
      .then(() => (enabled ? refreshLists([p.id]) : actions.loadProviders()))
      .catch((e) => settingSaveError(e, () => actions.loadProviders()));
  // A server that does not list its models, or listed none, takes them by hand; any other keeps the field folded.
  const [byHand, setByHand] = useState(false);
  const handList = !p.lists || !!p.added?.length || p.state === 'no-models' || byHand;
  const keyed = p.auth === 'key' || (!!p.custom && p.local);
  const canHand = p.enabled && !handList && p.state !== 'no-key';
  const canOff = p.enabled && !p.custom && isSetUp(p);
  return (
    <Item
      id={`provider-${p.id}`}
      name={t(p.name)}
      meta={metaOf(p, t)}
      state={<ProviderState p={p} />}
      open={open}
      onToggle={onToggle}
    >
      {p.description && p.state !== 'ready' && <p className="set-note">{t(p.description)}</p>}
      <Trouble p={p} />
      {p.enabled && (
        <>
          <dl className="prov-facts">
            {keyed && <KeyFact p={p} />}
            {(p.state !== 'no-key' || p.custom) && <ModelsFact p={p} />}
            <AddressFact p={p} />
          </dl>
          {p.local && (
            // A server on this computer is taken to answer one request at a time; a proxy on it to a cloud service is
            // not, and saying so lets the summary be written in the background (an address on 127.0.0.1 made a cloud
            // proxy look local).
            <label className="check set-check">
              <input
                type="checkbox"
                checked={!p.serial}
                onChange={(e) =>
                  actions
                    .setConfig({ providers: { [p.id]: { slots: e.target.checked ? 4 : 1 } } }, p.basis)
                    .then(() => actions.loadProviders())
                    .catch((err) => settingSaveError(err, () => actions.loadProviders()))
                }
              />
              <span>
                {t('Answers several requests at once')}
                <small>{t('A proxy to a cloud service does; a model running on this computer usually does not.')}</small>
              </span>
            </label>
          )}
          {handList && p.state !== 'no-key' && <ProviderModels p={p} />}
        </>
      )}
      {(!p.enabled || canHand || canOff || p.custom) && (
        <DetailFoot
          danger={
            p.custom ? (
              <button type="button" className="link is-danger" onClick={remove}>
                <Trash size={14} /> {t('Remove provider')}
              </button>
            ) : undefined
          }
        >
          {!p.enabled && (
            <button type="button" className="btn is-small" onClick={() => turn(true)}>
              {t('Enable')}
            </button>
          )}
          {canHand && (
            <button type="button" className="link" onClick={() => setByHand(true)}>
              <Plus size={14} /> {t('Add models by hand')}
            </button>
          )}
          {canOff && (
            <button type="button" className="link" onClick={() => turn(false)}>
              {t('Disable')}
            </button>
          )}
        </DetailFoot>
      )}
    </Item>
  );
}

/**
 * The providers in use first; the others fold away under one line once any is set up, and show when none is. A
 * provider keeps its place while it is open, so saving its key does not move it from under the pointer. A provider
 * of one's own is added at the end.
 */
function Providers() {
  const t = useT();
  const providers = useStore((s) => s.providers);
  const { found } = useSettingsNav();
  const [adding, setAdding] = useState(false);
  const [opened, setOpened] = useState<{ id: string; setUp: boolean } | null>(null);
  const placed = (p: ProviderView) => (p.id === opened?.id ? opened.setUp : isSetUp(p));
  const inUse = providers.filter(placed);
  const rest = providers.filter((p) => !placed(p));
  const [more, setMore] = useState(false);
  const open = (p: ProviderView | undefined) => setOpened(p ? { id: p.id, setUp: isSetUp(p) } : null);
  useEffect(() => {
    if (!found?.startsWith('provider-')) return;
    const p = providers.find((v) => v.id === found.slice('provider-'.length));
    open(p);
    if (p && !isSetUp(p)) setMore(true);
  }, [found]);
  const item = (p: ProviderView) => {
    const props = { p, open: opened?.id === p.id, onToggle: () => open(opened?.id === p.id ? undefined : p), onClose: () => open(undefined) };
    return <ProviderItem key={p.id} {...props} />;
  };
  const folded = inUse.length > 0 && rest.length > 0;
  return (
    <Group>
      {inUse.map(item)}
      {folded && <Item fold name={t('Other providers')} state={<span className="num">{rest.length}</span>} open={more} onToggle={() => setMore(!more)} />}
      {(!folded || more) && <div className="set-sublist">{rest.map(item)}</div>}
      <Item
        id="add-provider"
        add
        mark={<Plus size={14} />}
        name={t('Add a provider')}
        meta={t('Any server with an OpenAI, Anthropic or Gemini style API')}
        open={adding}
        onToggle={() => setAdding(!adding)}
      >
        <AddProvider
          onDone={(id) => {
            setAdding(false);
            if (!id) return;
            const added = getState().providers.find((p) => p.id === id);
            open(added);
            if (added && !isSetUp(added)) setMore(true);
            setTimeout(() => {
              document.getElementById(`setting-provider-${id}`)?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
            }, 60);
          }}
        />
      </Item>
    </Group>
  );
}

/** Settings > Providers: where models come from, and the proxy that reaches the ones on the internet. */
export function ProviderSettings() {
  const t = useT();
  const info = useStore((s) => s.info);
  const proxy = useSettingDraft(info?.config.proxy ?? '', info?.basis);
  if (!info) return null;
  const save = async () => {
    try {
      await actions.setConfig({ proxy: proxy.value }, proxy.basis);
      proxy.saved();
      toast(t('Saved'), 'info');
    } catch (e) {
      settingSaveError(e, async () => { await actions.loadSettings(); proxy.clear(); });
    }
  };
  return (
    <Page title={t('Providers')} lede={t('Add an API key, or point Favilla at a model server on this computer.')}>
      <Providers />
      <Group title={t('Network')}>
        <Row
          id="proxy"
          label={t('HTTPS proxy')}
          note={t('Model servers on this computer are always reached directly.')}
          control={
            // The field row is the control itself: wrapped, it fell out of the column of fields every page shares.
            <div className="field-row">
              <input type="text" className="set-input" spellCheck={false} value={proxy.value} placeholder="http://127.0.0.1:7890" aria-label={t('HTTPS proxy')} onChange={(e) => proxy.change(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && proxy.value !== proxy.initial && save()} />
              <button type="button" className="btn" disabled={proxy.value === proxy.initial} onClick={save}>
                {t('Save')}
              </button>
            </div>
          }
        >
          {info.config.proxyPasswordSaved && <p className="set-note">{t('A proxy password is saved.')}</p>}
        </Row>
      </Group>
    </Page>
  );
}
