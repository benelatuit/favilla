import type { SettingBasis } from '@favilla/core/types';
import { useMemo, useRef, useState } from 'react';
import { api } from '../../lib/api';
import { confirmDialog, settingSaveError, toast, useStore } from '../../lib/store';
import { fill, useT } from '../../lib/i18n';
import { ArrowSquareOut, Check, Copy, Eye, FilePlus, MagnifyingGlass, Plus, Save, Trash, X } from '../icons';
import { Select } from '../ui/Select';
import { DetailFoot, Group, Item, LoadError, Loading, Page, PathNote, Row, Segmented, SessionNote, useSettingsNav, useView } from './Rows';

type PersonaRole = 'ai' | 'user';

interface Persona {
  basis?: SettingBasis;
  name: string;
  role: PersonaRole;
  description: string;
  personality: string;
  scenario?: string;
  examples?: string;
  from?: string;
  avatar?: boolean;
  updated?: number;
}

type Choice = { use: 'global' } | { use: 'none' } | { use: 'library'; name: string };

interface View {
  folder: string;
  dir: string;
  use: string | null;
  here: Choice;
  active: string | null;
  userUse: string | null;
  userHere: Choice;
  userActive: string | null;
  choices?: { global: SettingBasis; folder: SettingBasis; userGlobal: SettingBasis; userFolder: SettingBasis };
  items: Persona[];
}

const MAX_FIELD = 6000;

const AI_FIELDS = [
  ['description', 'Who they are', 'Background, identity, and daily life. You can use {{user}} for the active user character.'],
  ['personality', 'Temper and way of talking', 'Tone, habits, emotional boundaries, and speech style.'],
  ['scenario', 'Situation', 'Shared setting or relationship context.'],
  ['examples', 'Example exchanges', 'Optional dialogue samples showing how this character speaks.'],
] as const;

const USER_FIELDS = [
  ['description', 'Who the user is', 'Identity, age, and role the user plays in this conversation.'],
  ['personality', 'Traits and manner', 'How the user character acts, speaks, and relates to the AI character.'],
  ['scenario', 'Relationship and context', 'Bond with the AI character and everyday situation.'],
  ['examples', 'Example exchanges', 'Optional short lines showing the user character voice.'],
] as const;

function buildPreview(p: { name: string; role: PersonaRole; description: string; personality: string; scenario?: string; examples?: string }, counterpart?: string | null): string {
  const cjk = /[一-鿿]/.test(`${p.description}${p.personality}${p.scenario ?? ''}${p.examples ?? ''}`);
  const render = (s: string) =>
    p.role === 'ai'
      ? s.replace(/\{\{char\}\}|<BOT>/gi, p.name || 'Character').replace(/\{\{user\}\}|<USER>/gi, counterpart || (cjk ? '用户' : 'the user'))
      : s.replace(/\{\{user\}\}|<USER>/gi, p.name || 'User').replace(/\{\{char\}\}|<BOT>/gi, counterpart || (cjk ? '对方' : 'the assistant'));
  const head = p.role === 'ai' ? `# Persona: ${p.name}` : `# User Persona: ${p.name}`;
  const blocks =
    p.role === 'ai'
      ? [
          `Name: ${p.name}`,
          p.description.trim() && `Who ${p.name} is:\n${render(p.description.trim())}`,
          p.personality.trim() && `Temper and way of talking:\n${render(p.personality.trim())}`,
          p.scenario?.trim() && `Situation:\n${render(p.scenario.trim())}`,
          p.examples?.trim() && `How ${p.name} talks, in examples:\n${render(p.examples.trim())}`,
        ]
      : [
          `Name: ${p.name}`,
          p.description.trim() && `Who ${p.name} is:\n${render(p.description.trim())}`,
          p.personality.trim() && `Traits and manner:\n${render(p.personality.trim())}`,
          p.scenario?.trim() && `Relationship and context:\n${render(p.scenario.trim())}`,
          p.examples?.trim() && `How ${p.name} talks, in examples:\n${render(p.examples.trim())}`,
        ];
  return `${head}\n\n${blocks.filter(Boolean).join('\n\n')}`;
}

/** The character's picture, or the first letter of its name. */
function Face({ p }: { p: Persona }) {
  return p.avatar ? (
    <img className="persona-face" alt="" src={`/api/personas/avatar?name=${encodeURIComponent(p.name)}`} />
  ) : (
    <span className={`persona-face is-letter ${p.role === 'user' ? 'is-user' : ''}`} aria-hidden>
      {[...p.name][0] ?? '?'}
    </span>
  );
}

/** One persona opened to edit: saves on blur or explicit Save / Ctrl+S, with live counters and prompt preview. */
function PersonaDetail({
  p,
  counterpart,
  save,
}: {
  p: Persona;
  counterpart: string | null;
  save: (patch: Record<string, string>, basis?: SettingBasis) => Promise<boolean>;
}) {
  const t = useT();
  const [draft, setDraft] = useState<Record<string, { value: string; initial: string; basis?: SettingBasis }>>({});
  const [previewOpen, setPreviewOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const shown = (k: keyof Persona) => String(p[k] ?? '');
  const value = (k: keyof Persona) => draft[k]?.value ?? shown(k);
  const role = (value('role') === 'user' ? 'user' : 'ai') as PersonaRole;
  const fields = role === 'user' ? USER_FIELDS : AI_FIELDS;
  const dirtyKeys = Object.entries(draft).filter(([, e]) => e.initial !== e.value);

  const change = (k: keyof Persona, val: string) =>
    setDraft((d) => ({ ...d, [k]: { initial: d[k]?.initial ?? shown(k), basis: d[k] ? d[k].basis : p.basis, value: val } }));

  const commitField = async (k: keyof Persona) => {
    const edit = draft[k];
    if (!edit || edit.initial === edit.value) return;
    setSaving(true);
    try {
      if (!(await save({ [k]: edit.value }, edit.basis))) return;
      setDraft((d) => (d[k] === edit ? Object.fromEntries(Object.entries(d).filter(([key]) => key !== k)) : d));
    } finally {
      setSaving(false);
    }
  };

  const commitAll = async () => {
    if (!dirtyKeys.length) return;
    const patch: Record<string, string> = {};
    for (const [k, edit] of dirtyKeys) patch[k] = edit.value;
    setSaving(true);
    try {
      if (await save(patch, p.basis)) {
        setDraft({});
        toast(t('Saved'), 'info');
      }
    } finally {
      setSaving(false);
    }
  };

  const switchRole = async (nextRole: PersonaRole) => {
    if (nextRole === role) return;
    setSaving(true);
    try {
      if (await save({ role: nextRole }, p.basis)) {
        setDraft((d) => {
          const copy = { ...d };
          delete copy.role;
          return copy;
        });
      }
    } finally {
      setSaving(false);
    }
  };

  const previewText = useMemo(
    () =>
      previewOpen
        ? buildPreview(
            {
              name: value('name'),
              role,
              description: value('description'),
              personality: value('personality'),
              scenario: value('scenario'),
              examples: value('examples'),
            },
            counterpart,
          )
        : '',
    [previewOpen, role, counterpart, p, draft],
  );

  return (
    <div
      className="set-form persona-editor"
      onKeyDown={(e) => {
        if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') {
          e.preventDefault();
          void commitAll();
        }
      }}
    >
      <div className="persona-head-grid">
        <label className="field">
          <span>{t('Name')}</span>
          <input value={value('name')} maxLength={80} onChange={(e) => change('name', e.target.value)} onBlur={() => commitField('name')} />
        </label>
        <div className="field">
          <span>{t('Played by')}</span>
          <Segmented<PersonaRole>
            label={t('Played by')}
            value={role}
            options={[
              ['ai', t('AI character')],
              ['user', t('User character')],
            ]}
            onChange={(v) => void switchRole(v)}
          />
        </div>
      </div>

      {fields.map(([k, label, hint]) => {
        const text = value(k);
        return (
          <label key={k} className="field">
            <span className="persona-field-head">
              <span>{t(label)}</span>
              <span className="persona-char-count num">
                {text.length} / {MAX_FIELD}
              </span>
            </span>
            <textarea
              className="rule-text"
              rows={k === 'examples' ? 5 : k === 'description' ? 4 : 3}
              placeholder={t(hint)}
              maxLength={MAX_FIELD}
              value={text}
              onChange={(e) => change(k, e.target.value)}
              onBlur={() => commitField(k)}
            />
          </label>
        );
      })}

      <div className="persona-editor-bar">
        <button type="button" className="link persona-preview-toggle" onClick={() => setPreviewOpen((v) => !v)}>
          <Eye size={14} />
          {t(previewOpen ? 'Hide prompt preview' : 'Preview prompt text')}
        </button>
        {dirtyKeys.length > 0 && (
          <div className="row-actions">
            <button type="button" className="btn is-small" disabled={saving} onClick={() => setDraft({})}>
              {t('Discard')}
            </button>
            <button type="button" className="btn is-small is-primary" disabled={saving} onClick={() => void commitAll()}>
              <Save size={14} />
              {t('Save')}
            </button>
          </div>
        )}
      </div>

      {previewOpen && <pre className="persona-preview mono">{previewText}</pre>}
      {p.from && <p className="set-note">{fill(t('From the card {n}.'), p.from)}</p>}
    </div>
  );
}

/**
 * Settings > Personas: distinct AI character and User character roles, each with global and per-folder selection,
 * searchable library management, role filtering, duplicate/export/import, and live prompt preview.
 */
export function PersonaSettings() {
  const t = useT();
  const nav = useSettingsNav();
  const folder = useStore((s) => s.folder);
  const session = useStore((s) => s.session);
  const { view, error, setView, reload } = useView<View>(`/personas?cwd=${encodeURIComponent(folder)}`);
  const [open, setOpen] = useState<string | null>(null);
  const [filter, setFilter] = useState<'all' | PersonaRole>('all');
  const [query, setQuery] = useState('');
  const [left, setLeft] = useState<string[] | null>(null);
  const picker = useRef<HTMLInputElement>(null);
  const lede = t('Manage who the AI plays and who you play separately. Tool rules and truthful reports stay unchanged.');

  if (!view)
    return (
      <Page title={t('Personas')} lede={lede}>
        {error ? <LoadError error={error} retry={reload} /> : <Loading />}
      </Page>
    );

  const call = async <T extends View>(action: string, body: Record<string, unknown>): Promise<T | null> => {
    try {
      const role = body.role === 'user' ? 'user' : 'ai';
      const basis =
        action === 'use'
          ? view.choices?.[role === 'user' ? (body.scope === 'folder' ? 'userFolder' : 'userGlobal') : body.scope === 'folder' ? 'folder' : 'global']
          : body.basis;
      const v = await api<T>(`/personas/${action}`, { body: { cwd: folder, ...body, basis } });
      setView(v);
      return v;
    } catch (e) {
      settingSaveError(e, () => {
        setOpen(null);
        reload();
      });
      return null;
    }
  };

  const aiItems = view.items.filter((p) => p.role !== 'user');
  const userItems = view.items.filter((p) => p.role === 'user');
  const q = query.trim().toLowerCase();
  const visible = view.items.filter((p) => {
    if (filter !== 'all' && p.role !== filter) return false;
    if (!q) return true;
    return `${p.name} ${p.description} ${p.personality} ${p.scenario ?? ''}`.toLowerCase().includes(q);
  });

  const pick = async (files: FileList | null) => {
    const file = files?.[0];
    if (picker.current) picker.current.value = '';
    if (!file) return;
    const data = await new Promise<string>((resolve, reject) => {
      const r = new FileReader();
      r.onload = () => resolve(String(r.result).replace(/^data:[^,]*,/, ''));
      r.onerror = () => reject(r.error);
      r.readAsDataURL(file);
    });
    const payload: Record<string, unknown> = { name: file.name, data };
    if (filter === 'user') payload.role = 'user';
    const v = await call<View & { imported: string; report: { left: string[] } }>('import', payload);
    if (v) {
      setOpen(v.imported);
      setLeft(v.report.left);
    }
  };

  const create = async (role: PersonaRole) => {
    const base = t(role === 'user' ? 'New user persona' : 'New AI persona');
    let name = base;
    for (let n = 2; view.items.some((p) => p.name === name); n++) name = `${base} ${n}`;
    const v = await call<View & { written: string }>('write', { patch: { name, role, description: '', personality: '' } });
    if (v) {
      if (filter !== 'all' && filter !== role) setFilter(role);
      setQuery('');
      setOpen(v.written);
    }
  };

  const duplicate = async (p: Persona) => {
    const v = await call<View & { duplicated: string }>('duplicate', { name: p.name });
    if (v) {
      setOpen(v.duplicated);
      toast(fill(t('Duplicated as {n}.'), v.duplicated), 'info');
    }
  };

  const exportCard = (p: Persona) => {
    const a = document.createElement('a');
    a.href = `/api/personas/export?name=${encodeURIComponent(p.name)}`;
    a.download = `${p.name}.json`;
    a.click();
  };

  const remove = async ({ name, basis }: Persona) => {
    if (await confirmDialog({ title: fill(t('Delete {n}?'), name), body: t('Sessions that use it keep their own copy.'), confirm: t('Delete'), cancel: t('Cancel'), danger: true })) {
      const v = await call('delete', { name, basis });
      if (v && open === name) setOpen(null);
    }
  };

  const useHereNow = async (p: Persona) => {
    const v = await call('use', { scope: 'folder', role: p.role, use: 'library', name: p.name });
    if (v) toast(fill(t('{n} is now active for this folder.'), p.name), 'info');
  };

  const makeOptions = (list: Persona[], globalName: string | null, noneHereLabel: string) => {
    const names = list.map((p) => ({ value: `lib:${p.name}`, label: p.name }));
    return {
      hereOptions: [
        { value: 'global', label: fill(t('Follow the default ({n})'), globalName ?? t('none')) },
        { value: 'none', label: t(noneHereLabel) },
        ...names,
      ],
      defaultOptions: [{ value: 'none', label: t('No persona') }, ...names],
    };
  };

  const valueOfHere = (choice: Choice, list: Persona[]) => {
    const missing = choice.use === 'library' && !list.some((p) => p.name === choice.name);
    return choice.use === 'library' ? (missing ? 'global' : `lib:${choice.name}`) : choice.use;
  };

  const aiOpts = makeOptions(aiItems, view.use, 'No AI persona here');
  const userOpts = makeOptions(userItems, view.userUse, 'No user persona here');
  const chooseHere = (role: PersonaRole, v: string) =>
    call('use', { scope: 'folder', role, ...(v.startsWith('lib:') ? { use: 'library', name: v.slice(4) } : { use: v }) });
  const chooseGlobal = (role: PersonaRole, v: string) =>
    call('use', { role, name: v.startsWith('lib:') ? v.slice(4) : '' });

  const kept = t('A session keeps the personas it started with. Sub-agents have none.');

  return (
    <Page title={t('Personas')} lede={lede}>
      <Group
        title={t('AI character')}
        note={t('Who the model plays in this conversation.')}
        foot={
          <div className="persona-style-link">
            <span className="set-note">{t('Built-in speaking voice yields to active AI personas by default so they never clash.')}</span>
            <button type="button" className="btn btn-quiet" onClick={() => nav.go('style', 'persona-voice-policy')}>
              {t('Writing style')}
            </button>
          </div>
        }
      >
        <Row
          id="persona-here"
          label={t('This folder uses')}
          control={<Select value={valueOfHere(view.here, aiItems)} options={aiOpts.hereOptions} onChange={(v) => void chooseHere('ai', v)} className="is-field" />}
        />
        <Row
          id="persona-default"
          label={t('Default for other folders')}
          control={<Select value={view.use ? `lib:${view.use}` : 'none'} options={aiOpts.defaultOptions} onChange={(v) => void chooseGlobal('ai', v)} className="is-field" />}
        />
      </Group>

      <Group title={t('User character')} note={t('Who you play in this conversation. Resolved into {{user}} automatically.')} foot={<SessionNote text={kept} id={session?.meta.id} />}>
        <Row
          id="user-persona-here"
          label={t('This folder uses')}
          control={<Select value={valueOfHere(view.userHere, userItems)} options={userOpts.hereOptions} onChange={(v) => void chooseHere('user', v)} className="is-field" />}
        />
        <Row
          id="user-persona-default"
          label={t('Default for other folders')}
          control={<Select value={view.userUse ? `lib:${view.userUse}` : 'none'} options={userOpts.defaultOptions} onChange={(v) => void chooseGlobal('user', v)} className="is-field" />}
        />
      </Group>

      <Group
        id="persona-library"
        title={t('Persona library')}
        foot={
          <>
            {left && <p className="set-note">{left.length ? fill(t('Read the card. Not used here: {n}.'), left.join(', ')) : t('Read the card.')}</p>}
            <PathNote label={t('Kept in')} path={view.dir} />
          </>
        }
      >
        <div className="persona-toolbar">
          <Segmented<'all' | PersonaRole>
            label={t('Persona library')}
            value={filter}
            options={[
              ['all', `${t('All')} ${view.items.length}`],
              ['ai', `${t('AI character')} ${aiItems.length}`],
              ['user', `${t('User character')} ${userItems.length}`],
            ]}
            onChange={setFilter}
          />
          <label className="persona-search">
            <MagnifyingGlass size={14} />
            <input
              type="text"
              value={query}
              placeholder={t('Filter personas')}
              aria-label={t('Filter personas')}
              onChange={(e) => setQuery(e.target.value)}
            />
            {query && (
              <button type="button" className="icon-btn is-small" aria-label={t('Clear')} onClick={() => setQuery('')}>
                <X size={12} />
              </button>
            )}
          </label>
        </div>

        {view.items.length === 0 && <p className="set-empty">{t('No personas yet. Create an AI or user character, or import a SillyTavern card, PNG or JSON.')}</p>}
        {view.items.length > 0 && visible.length === 0 && <p className="set-empty">{t('No personas match the current filter.')}</p>}

        {visible.map((p) => {
          const isActive = (p.role === 'user' ? view.userActive : view.active) === p.name;
          const counterpart = p.role === 'user' ? view.active : view.userActive;
          const rawPreview = (p.description || p.personality || '').split('\n')[0];
          const preview = rawPreview.length > 42 ? `${rawPreview.slice(0, 42)}…` : rawPreview;
          const roleLabel = t(p.role === 'user' ? 'User character' : 'AI character');
          return (
            <Item
              key={p.name}
              mark={<Face p={p} />}
              name={<bdi>{p.name}</bdi>}
              meta={preview ? `${roleLabel} · ${preview}` : roleLabel}
              state={
                isActive ? (
                  <span className="persona-active-mark">
                    <Check size={12} />
                    {t('Active')}
                  </span>
                ) : undefined
              }
              end={
                !isActive ? (
                  <button type="button" className="link persona-use-btn" onClick={() => void useHereNow(p)}>
                    {t('Use here')}
                  </button>
                ) : undefined
              }
              open={open === p.name}
              onToggle={() => setOpen(open === p.name ? null : p.name)}
            >
              <PersonaDetail
                p={p}
                counterpart={counterpart}
                save={async (patch, basis) => {
                  const v = await call<View & { written: string }>('write', { old: p.name, patch, basis });
                  if (v) setOpen(v.written);
                  return !!v;
                }}
              />
              <DetailFoot
                danger={
                  <button type="button" className="link is-danger" onClick={() => void remove(p)}>
                    <Trash size={14} /> {t('Delete')}
                  </button>
                }
              >
                <div className="row-actions">
                  <button type="button" className="btn is-small" onClick={() => void duplicate(p)}>
                    <Copy size={14} />
                    {t('Duplicate')}
                  </button>
                  <button type="button" className="btn is-small" onClick={() => exportCard(p)}>
                    <ArrowSquareOut size={14} />
                    {t('Export JSON')}
                  </button>
                </div>
              </DetailFoot>
            </Item>
          );
        })}

        <div className="set-list-actions">
          <input ref={picker} type="file" accept=".png,.json,image/png,application/json" hidden onChange={(e) => void pick(e.target.files)} />
          <button type="button" className="btn is-small" onClick={() => void create('ai')}>
            <Plus size={14} />
            {t('New AI persona')}
          </button>
          <button type="button" className="btn is-small" onClick={() => void create('user')}>
            <Plus size={14} />
            {t('New user persona')}
          </button>
          <button type="button" className="btn is-small" onClick={() => picker.current?.click()}>
            <FilePlus size={14} />
            {t('Import a character card')}
          </button>
        </div>
      </Group>
    </Page>
  );
}
