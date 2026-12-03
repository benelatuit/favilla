import type { SettingBasis } from '@favilla/core/types';
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { api } from '../../lib/api';
import { settingSaveError, toast, useStore } from '../../lib/store';
import { count, fill, useT } from '../../lib/i18n';
import { Keys } from '../ui/Keys';
import { Plus, X } from '../icons';
import { dedupeNotes, parseNotes, writeNotes } from '../../lib/notes';
import { ApplyRules, Group, LoadError, Loading, Page, Row, useSettingDraft, useView } from './Rows';

interface RuleFile {
  path: string;
  content: string;
  exists: boolean;
  basis?: SettingBasis;
}

interface RulesView {
  global: RuleFile;
  project: RuleFile;
  memory: RuleFile;
  globalMemory: RuleFile;
  /** Instruction files further up the folder chain, read too. */
  others: { path: string; chars: number }[];
  /** Characters of instruction files the model of a new session takes in. */
  limit: number;
}

type Which = 'global' | 'project' | 'memory' | 'globalMemory';

/** One instruction file edited in place: its name and path, the text, and Save once it differs (Ctrl+S too). */
function RuleEditor({ id, which, title, note, file, folder, onSaved, control, onDirty }: { id: string; which: Which; title: string; note: string; file: RuleFile; folder: string; onSaved: (v: RulesView) => void; control?: ReactNode; onDirty?: (dirty: boolean) => void }) {
  const t = useT();
  const draft = useSettingDraft(file.content, file.basis);
  const text = draft.value;
  const [busy, setBusy] = useState(false);
  useEffect(() => draft.clear(), [folder]);
  const dirty = text !== draft.initial;
  useEffect(() => onDirty?.(dirty), [dirty]);
  const save = async () => {
    setBusy(true);
    try {
      onSaved(await api<RulesView>('/rules', { method: 'PUT', body: { which, cwd: folder, content: text, basis: draft.basis } }));
      draft.saved();
      toast(t('Saved'), 'info');
    } catch (e) {
      settingSaveError(e, async () => { onSaved(await api<RulesView>(`/rules?cwd=${encodeURIComponent(folder)}`)); draft.clear(); });
    } finally {
      setBusy(false);
    }
  };
  return (
    <Row
      id={id}
      label={title}
      note={
        <span className="mono set-path-text" data-tip={file.path}>
          <bdi>{file.path}</bdi>
        </span>
      }
      control={control}
      stack={!control}
    >
      <textarea
        className="rule-text mono"
        spellCheck={false}
        value={text}
        placeholder={note}
        aria-label={title}
        rows={Math.min(14, Math.max(6, text.split('\n').length + 1))}
        onChange={(e) => draft.change(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 's' && (e.ctrlKey || e.metaKey)) {
            e.preventDefault();
            if (dirty) save();
          }
        }}
      />
      <div className="rule-foot">
        {dirty && (
          <>
            <button type="button" className="btn is-small" disabled={busy} onClick={save}>
              {file.exists || !text ? t('Save') : t('Create file')}
            </button>
            <Keys combo="Mod+S" />
            <button type="button" className="link" onClick={() => draft.clear()}>
              {t('Discard changes')}
            </button>
          </>
        )}
        <span className="muted num rule-count">{fill(t('{n} characters'), text.length.toLocaleString())}</span>
      </div>
    </Row>
  );
}

/** One note in the list: its words edited in place, kept on Enter or when the field is left, and a cross that deletes it. */
function NoteRow({ text, onChange, onRemove }: { text: string; onChange: (next: string) => void; onRemove: () => void }) {
  const t = useT();
  const [value, setValue] = useState(text);
  useEffect(() => setValue(text), [text]);
  const commit = () => {
    const next = value.trim();
    if (next === text) return;
    if (!next) onRemove();
    else onChange(next);
  };
  return (
    <li className="note-row">
      <textarea
        className="note-text"
        rows={1}
        spellCheck={false}
        value={value}
        aria-label={t('Edit note')}
        onChange={(e) => setValue(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
            e.preventDefault();
            e.currentTarget.blur();
          } else if (e.key === 'Escape') {
            e.preventDefault();
            e.stopPropagation();
            setValue(text);
            requestAnimationFrame(() => (e.target as HTMLTextAreaElement).blur());
          }
        }}
      />
      <button type="button" className="icon-btn is-small note-remove" aria-label={t('Delete note')} data-tip={t('Delete note')} onClick={onRemove}>
        <X size={13} />
      </button>
    </li>
  );
}

/**
 * A notes file (what the remember tool saved) as a list of its notes, or as its text. The list is the view when the
 * file is nothing but notes; a file with other writing in it (headings, paragraphs) opens as text, and the list is
 * not offered until it is notes alone again, as the list would drop the rest. Every change in the list is saved at once.
 */
function MemoryEditor({ id, which, title, note, file, folder, onSaved }: { id: string; which: Which; title: string; note: string; file: RuleFile; folder: string; onSaved: (v: RulesView) => void }) {
  const t = useT();
  const parsed = useMemo(() => parseNotes(file.content), [file.content]);
  const [view, setView] = useState<'list' | 'raw'>(parsed.clean ? 'list' : 'raw');
  const [rawDirty, setRawDirty] = useState(false);
  const [notes, setNotes] = useState(parsed.notes);
  const [adding, setAdding] = useState('');
  // Saves go one after another, each with the version the one before it got back.
  const basis = useRef(file.basis);
  const queue = useRef<Promise<void>>(Promise.resolve());
  const pending = useRef(0);
  useEffect(() => {
    basis.current = file.basis;
    if (!pending.current) setNotes(parsed.notes);
  }, [file]);
  useEffect(() => {
    if (!parsed.clean && view === 'list') setView('raw');
  }, [parsed.clean]);
  const reload = async () => onSaved(await api<RulesView>(`/rules?cwd=${encodeURIComponent(folder)}`));
  const save = (next: string[], said?: string) => {
    setNotes(next);
    pending.current++;
    const content = writeNotes(next);
    queue.current = queue.current.then(async () => {
      try {
        const v = await api<RulesView>('/rules', { method: 'PUT', body: { which, cwd: folder, content, basis: basis.current } });
        basis.current = v[which].basis;
        pending.current--;
        onSaved(v);
        if (said) toast(said, 'info');
      } catch (e) {
        pending.current--;
        settingSaveError(e, reload);
        await reload().catch(() => {});
      }
    });
  };
  const dupes = useMemo(() => dedupeNotes(notes).removed, [notes]);
  const add = () => {
    const text = adding.trim();
    if (!text) return;
    setAdding('');
    save([...notes, text]);
  };
  const listOk = parsed.clean && !rawDirty;
  const switcher = (
    <span className="rule-views" role="group" aria-label={title}>
      <button type="button" className={view === 'list' ? 'is-on' : ''} aria-pressed={view === 'list'} disabled={!listOk && view !== 'list'} data-tip={listOk ? undefined : t('The file has more than notes in it: edit it as text')} onClick={() => setView('list')}>
        {t('List')}
      </button>
      <span className="rule-views-rule" aria-hidden />
      <button type="button" className={view === 'raw' ? 'is-on' : ''} aria-pressed={view === 'raw'} onClick={() => setView('raw')}>
        {t('Raw')}
      </button>
    </span>
  );
  if (view === 'raw') return <RuleEditor id={id} which={which} title={title} note={note} file={file} folder={folder} onSaved={onSaved} control={switcher} onDirty={setRawDirty} />;
  return (
    <Row
      id={id}
      label={title}
      note={
        <span className="mono set-path-text" data-tip={file.path}>
          <bdi>{file.path}</bdi>
        </span>
      }
      control={switcher}
    >
      <div className="note-list">
        {notes.length === 0 && <p className="note-empty">{note}</p>}
        {notes.length > 0 && (
          <ul className="note-rows" aria-label={title}>
            {notes.map((n, i) => (
              <NoteRow
                key={`${i}:${n}`}
                text={n}
                onChange={(next) => save(notes.map((x, j) => (j === i ? next : x)))}
                onRemove={() => save(notes.filter((_, j) => j !== i))}
              />
            ))}
          </ul>
        )}
        <div className="note-add">
          <Plus size={13} className="note-add-mark" />
          <input
            type="text"
            className="note-add-input"
            value={adding}
            placeholder={t('Add note')}
            aria-label={t('Add note')}
            onChange={(e) => setAdding(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                e.preventDefault();
                add();
              }
            }}
          />
          {dupes > 0 && (
            <button
              type="button"
              className="link note-dedupe num"
              data-tip={count(t, dupes, '{n} note says the same as one above it', '{n} notes say the same as one above them')}
              onClick={() => {
                const { notes: kept, removed } = dedupeNotes(notes);
                save(kept, count(t, removed, 'Removed {n} repeated note', 'Removed {n} repeated notes'));
              }}
            >
              {fill(t('Dedupe ({n})'), dupes)}
            </button>
          )}
        </div>
      </div>
    </Row>
  );
}

/** Settings > Rules: the user's standing instructions, for every project and for this one, and what Favilla noted down itself. */
export function RulesSettings() {
  const t = useT();
  const folder = useStore((s) => s.folder);
  const session = useStore((s) => s.session);
  const { view, error, setView, reload } = useView<RulesView>(`/rules?cwd=${encodeURIComponent(folder)}`);
  const editor = (id: string, which: Which, title: string, note: string) => view && <RuleEditor id={id} which={which} title={title} note={note} file={view[which]} folder={folder} onSaved={setView} />;
  // The notes are a list of what the remember tool saved: they open as that list, edited a note at a time.
  const notes = (id: string, which: Which, title: string, note: string) => view && <MemoryEditor key={`${folder}:${which}`} id={id} which={which} title={title} note={note} file={view[which]} folder={folder} onSaved={setView} />;
  return (
    <Page
      title={t('Rules')}
      lede={view ? fill(t('Standing instructions for the agent. New sessions read up to {n} characters of them.'), view.limit.toLocaleString()) : undefined}
      action={session && view ? <ApplyRules id={session.meta.id} /> : undefined}
    >
      {!view ? (
        error ? <LoadError error={error} retry={reload} /> : <Loading />
      ) : (
        <>
          <Group
            title={t('Your rules')}
            foot={
              view.others.length > 0 && (
                <p className="set-note">
                  {t('Also read for this folder:')} <span className="mono">{view.others.map((o) => o.path).join(', ')}</span>
                </p>
              )
            }
          >
            {editor('rules-global', 'global', t('Every project'), t('Instructions for every session in every folder: how you like to work, tools to prefer, things never to do.'))}
            {editor('rules-project', 'project', t('This project'), t('Instructions for this folder: how to build and test it, conventions, what to leave alone.'))}
          </Group>
          <Group title={t('Favilla’s notes')}>
            {notes('notes-project', 'memory', t('Notes on this project'), t('What the agent saved with its remember tool. Edit or delete anything that is wrong or no longer true.'))}
            {notes('notes-user', 'globalMemory', t('Notes about you'), t('What the agent saved about you for every project: how you like to work, your name and sign-off, your setup. Edit or delete anything that is wrong or no longer true.'))}
          </Group>
        </>
      )}
    </Page>
  );
}
