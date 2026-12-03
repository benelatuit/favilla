import type { SettingBasis } from '@favilla/core/types';
import { useEffect, useState } from 'react';
import { api } from '../../lib/api';
import { confirmDialog, settingSaveError, toast, useStore } from '../../lib/store';
import { fill, useT } from '../../lib/i18n';
import { Check, Copy, Eye, Plus, Save, Trash } from '../icons';
import { Select } from '../ui/Select';
import { DetailFoot, Group, Item, LoadError, Loading, Page, PathNote, Row, Segmented, SessionNote, useSetConfig, useView } from './Rows';

type AnswerFormat = 'natural' | 'structured' | 'plain';
type PersonaVoicePolicy = 'yield' | 'blend' | 'off';

interface VoiceItem {
  id: string;
  name: string;
  builtin: boolean;
  description: string;
  instructions: string;
  basis?: SettingBasis;
  created?: number;
  updated?: number;
}

interface VoicesView {
  dir: string;
  active: string;
  answerFormat: AnswerFormat;
  voiceWithPersona: PersonaVoicePolicy;
  builtin: VoiceItem[];
  custom: VoiceItem[];
  previewNormal: string | null;
  previewWithPersona: string | null;
}

const MAX_DESC = 300;
const MAX_INSTRUCTIONS = 8000;

function voiceLabel(v: VoiceItem, t: (key: string) => string): string {
  if (!v.builtin) return v.name;
  return t(v.name);
}

function voiceDescription(v: VoiceItem, t: (key: string) => string): string {
  if (!v.builtin) return v.description;
  return t(v.description);
}

function VoiceEditor({
  v,
  save,
}: {
  v: VoiceItem;
  save: (patch: { name?: string; description?: string; instructions?: string }, basis?: SettingBasis) => Promise<boolean>;
}) {
  const t = useT();
  const [draft, setDraft] = useState<Record<string, { value: string; initial: string; basis?: SettingBasis }>>({});
  const [saving, setSaving] = useState(false);

  const shown = (k: 'name' | 'description' | 'instructions') => String(v[k] ?? '');
  const value = (k: 'name' | 'description' | 'instructions') => draft[k]?.value ?? shown(k);
  const dirtyKeys = Object.entries(draft).filter(([, e]) => e.initial !== e.value);

  const change = (k: 'name' | 'description' | 'instructions', val: string) =>
    setDraft((d) => ({ ...d, [k]: { initial: d[k]?.initial ?? shown(k), basis: d[k] ? d[k].basis : v.basis, value: val } }));

  const commitField = async (k: 'name' | 'description' | 'instructions') => {
    const edit = draft[k];
    if (!edit || edit.initial === edit.value) return;
    setSaving(true);
    try {
      const ok = await save({ [k]: edit.value }, edit.basis);
      if (ok) {
        setDraft((d) => {
          if (d[k]?.value !== edit.value) return d;
          const next = { ...d };
          delete next[k];
          return next;
        });
      }
    } finally {
      setSaving(false);
    }
  };

  const commitAll = async () => {
    if (!dirtyKeys.length) return;
    setSaving(true);
    const patch: Record<string, string> = {};
    for (const [k, edit] of dirtyKeys) patch[k] = edit.value;
    try {
      const ok = await save(patch, dirtyKeys[0]?.[1].basis ?? v.basis);
      if (ok) {
        setDraft({});
        toast(t('Saved'), 'info');
      }
    } finally {
      setSaving(false);
    }
  };

  const onKeyDown = (e: React.KeyboardEvent) => {
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') {
      e.preventDefault();
      void commitAll();
    }
  };

  return (
    <div className="persona-fields" onKeyDown={onKeyDown}>
      <label className="field">
        <span className="field-label">{t('Voice name')}</span>
        <input
          type="text"
          value={value('name')}
          maxLength={80}
          onChange={(e) => change('name', e.target.value)}
          onBlur={() => void commitField('name')}
        />
      </label>
      <label className="field">
        <span className="field-label">
          <span>{t('Short summary')}</span>
          <span className="persona-count">
            {value('description').length}/{MAX_DESC}
          </span>
        </span>
        <input
          type="text"
          value={value('description')}
          maxLength={MAX_DESC}
          placeholder={t('One line describing this speaking style')}
          onChange={(e) => change('description', e.target.value)}
          onBlur={() => void commitField('description')}
        />
      </label>
      <label className="field">
        <span className="field-label">
          <span>{t('Style instructions')}</span>
          <span className="persona-count">
            {value('instructions').length}/{MAX_INSTRUCTIONS}
          </span>
        </span>
        <textarea
          rows={6}
          value={value('instructions')}
          maxLength={MAX_INSTRUCTIONS}
          placeholder={t('Describe tone, rhythm, paragraphing, and phrasing preferences.')}
          onChange={(e) => change('instructions', e.target.value)}
          onBlur={() => void commitField('instructions')}
        />
      </label>
      <div className="persona-detail-bar">
        {dirtyKeys.length > 0 && (
          <button type="button" className="btn btn-primary" disabled={saving} onClick={() => void commitAll()}>
            <Save size={14} /> {saving ? t('Saving…') : t('Save changes')}
          </button>
        )}
      </div>
    </div>
  );
}

/**
 * Speaking voice, answer layout, persona conflict handling, and custom voice library.
 * Decoupled from Personas so character cards keep their own voice without colliding with built-in style rules.
 */
export function StyleSettings() {
  const t = useT();
  const info = useStore((s) => s.info);
  const session = useStore((s) => s.session);
  const setConfig = useSetConfig();
  const { view, error, setView, reload } = useView<VoicesView>('/voices');
  const [open, setOpen] = useState<string | null>(null);
  const [previewOpen, setPreviewOpen] = useState(false);
  const [previewMode, setPreviewMode] = useState<'normal' | 'persona'>('normal');

  useEffect(() => {
    if (!info) return;
    reload();
  }, [info?.config.voice, info?.config.answerFormat, info?.config.voiceWithPersona]);

  const lede = t('Manage speaking tone, paragraph rhythm, and how default voice steps aside when an AI persona is active.');
  if (error) return <Page title={t('Writing style')} lede={lede}><LoadError error={error} retry={reload} /></Page>;
  if (!view || !info) return <Page title={t('Writing style')} lede={lede}><Loading /></Page>;

  const allVoices = [...view.builtin, ...view.custom];
  const activeVoiceObj = allVoices.find((v) => v.id === view.active) ?? view.builtin[0];

  const voiceOptions = [
    ...view.builtin.map((v) => ({
      value: v.id,
      label: voiceLabel(v, t),
      hint: voiceDescription(v, t),
    })),
    ...view.custom.map((v) => ({
      value: v.id,
      label: v.name,
      hint: v.description || t('Custom voice'),
    })),
  ];

  const call = async <T extends VoicesView>(end: string, body: unknown): Promise<T | null> => {
    try {
      const next = await api<T>(`/voices/${end}`, { body });
      setView(next);
      return next;
    } catch (e) {
      settingSaveError(e, reload);
      return null;
    }
  };

  const applyConfig = async (patch: Record<string, unknown>) => {
    const ok = await setConfig(patch);
    if (ok) reload();
  };

  const createVoice = async () => {
    const base = t('Custom voice');
    let name = base;
    for (let n = 2; allVoices.some((v) => v.name.toLowerCase() === name.toLowerCase()); n++) name = `${base} ${n}`;
    const next = await call<VoicesView & { written: string }>('write', {
      patch: {
        name,
        description: '',
        instructions: '',
      },
    });
    if (next) setOpen(next.written);
  };

  const duplicate = async (v: VoiceItem) => {
    const next = await call<VoicesView & { duplicated: string }>('duplicate', { name: v.id });
    if (next) {
      setOpen(next.duplicated);
      toast(fill(t('Duplicated as {n}.'), next.duplicated), 'info');
    }
  };

  const remove = async (v: VoiceItem) => {
    if (await confirmDialog({
      title: fill(t('Delete {n}?'), v.name),
      body: t('Custom voice instructions will be removed. Active default falls back to Natural & Exploratory.'),
      confirm: t('Delete'),
      cancel: t('Cancel'),
      danger: true,
    })) {
      const next = await call('delete', { name: v.id, basis: v.basis });
      if (next && open === v.id) setOpen(null);
    }
  };

  const layoutNote =
    view.answerFormat === 'plain'
      ? t('Short airy paragraphs only, no tables or headings. Applies to new conversations.')
      : view.answerFormat === 'structured'
        ? t('Short paragraphs for quick replies, clear sections and tables for multi-part work. Applies to new conversations.')
        : t('Generous line breaks, varied openings, and non-formulaic flow tailored to each reply. Applies to new conversations.');

  const policyNote =
    view.voiceWithPersona === 'off'
      ? t('Skips default style instructions entirely whenever an AI persona is active.')
      : view.voiceWithPersona === 'blend'
        ? t('Keeps your chosen voice and layout active while letting the AI persona lead tone.')
        : t('Automatically yields speaking tone and punctuation rules to the AI persona, keeping only honesty and breathable paragraph breaks.');

  const previewText = previewMode === 'persona' ? view.previewWithPersona : view.previewNormal;
  const kept = t('Changes to voice and layout apply to new conversations.');

  return (
    <Page title={t('Writing style')} lede={lede}>
      <Group title={t('Speaking voice & layout')} foot={<SessionNote text={kept} id={session?.meta.id} />}>
        <Row
          id="speaking-voice"
          label={t('Speaking voice')}
          note={activeVoiceObj ? voiceDescription(activeVoiceObj, t) : undefined}
          control={
            <Select
              value={view.active}
              options={voiceOptions}
              onChange={(v) => void applyConfig({ voice: v })}
              className="is-field"
            />
          }
        />
        <Row
          id="answer-format"
          label={t('Answer layout')}
          note={layoutNote}
          control={
            <Segmented<AnswerFormat>
              value={view.answerFormat}
              options={[
                ['natural', t('Natural')],
                ['structured', t('Structured')],
                ['plain', t('Plain')],
              ]}
              onChange={(v) => void applyConfig({ answerFormat: v })}
              label={t('Answer layout')}
            />
          }
        />
        <Row
          id="persona-voice-policy"
          label={t('When a persona is active')}
          note={policyNote}
          control={
            <Segmented<PersonaVoicePolicy>
              value={view.voiceWithPersona}
              options={[
                ['yield', t('Yield to persona')],
                ['blend', t('Blend')],
                ['off', t('Persona only')],
              ]}
              onChange={(v) => void applyConfig({ voiceWithPersona: v })}
              label={t('When a persona is active')}
            />
          }
        />
        <div className="style-preview-bar">
          <button type="button" className="btn btn-quiet" onClick={() => setPreviewOpen((v) => !v)}>
            <Eye size={14} /> {previewOpen ? t('Hide style preview') : t('Preview injected style prompt')}
          </button>
          {previewOpen && (
            <Segmented<'normal' | 'persona'>
              value={previewMode}
              options={[
                ['normal', t('Normal chat')],
                ['persona', t('With AI persona')],
              ]}
              onChange={setPreviewMode}
              label={t('Preview mode')}
            />
          )}
        </div>
        {previewOpen && (
          <pre className="persona-preview style-preview-box">
            {previewText ?? t('No default writing-style rules injected in this mode.')}
          </pre>
        )}
      </Group>

      <Group
        id="voice-library"
        title={t('Voice library')}
        note={t('Inspect built-in voices, copy one to customize it, or create your own reusable writing style.')}
        foot={<PathNote label={t('Kept in')} path={view.dir} />}
      >
        <div className="set-bar-actions">
          <button type="button" className="btn" onClick={() => void createVoice()}>
            <Plus size={14} /> {t('New custom voice')}
          </button>
        </div>

        {allVoices.map((v) => {
          const isCurrent = view.active === v.id;
          const desc = voiceDescription(v, t);
          const meta = desc.length > 48 ? `${desc.slice(0, 48)}…` : desc;
          return (
            <Item
              key={v.id}
              open={open === v.id}
              onToggle={() => setOpen((was) => (was === v.id ? null : v.id))}
              name={voiceLabel(v, t)}
              meta={meta}
              state={isCurrent ? t('Active') : v.builtin ? t('Built-in') : t('Custom')}
            >
              {v.builtin ? (
                <div className="style-builtin-detail">
                  <p className="set-note">{desc}</p>
                  {v.instructions ? (
                    <pre className="persona-preview style-preview-box">{v.instructions}</pre>
                  ) : (
                    <p className="set-note">{t('Injects no built-in speaking voice rules.')}</p>
                  )}
                </div>
              ) : (
                <VoiceEditor
                  key={v.id}
                  v={v}
                  save={async (patch, basis) => {
                    const next = await call<VoicesView & { written: string }>('write', { old: v.id, patch, basis });
                    if (next && next.written !== v.id) setOpen(next.written);
                    return !!next;
                  }}
                />
              )}
              <DetailFoot
                danger={
                  !v.builtin ? (
                    <button type="button" className="btn btn-danger" onClick={() => void remove(v)}>
                      <Trash size={14} /> {t('Delete')}
                    </button>
                  ) : undefined
                }
              >
                <div className="persona-foot-actions">
                  {!isCurrent && (
                    <button type="button" className="btn btn-quiet" onClick={() => void applyConfig({ voice: v.id })}>
                      <Check size={14} /> {t('Use as default')}
                    </button>
                  )}
                  <button type="button" className="btn btn-quiet" onClick={() => void duplicate(v)}>
                    <Copy size={14} /> {v.builtin ? t('Copy as custom') : t('Duplicate')}
                  </button>
                </div>
              </DetailFoot>
            </Item>
          );
        })}
      </Group>
    </Page>
  );
}
