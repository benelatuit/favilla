import { plainTitle } from './format';
import { simpleNow } from './layout';
import { userWords } from './messages';
import { getState, setState, setUi, type ChangesDoc, type FileDoc, type MediaDoc, type PanelDoc, type State, type UiState } from './store';

/**
 * Files and turns' changes open in the side panel, a tab each, as an editor opens them beside the conversation. Each
 * remembers what the panel showed before it, and closing it goes back there: the document before, the panel's own
 * tab, or a shut panel when the panel was opened for it. On a phone (the simple layout), and over a sheet that covers
 * the panel, the shown one opens over the page instead.
 */

/** Tabs one session keeps: one more closes the one opened longest ago. */
const PER_SESSION = 8;
/** Every session's tabs together. */
const ALL = 32;

type FileInput = Omit<FileDoc, 'id' | 'owner' | 'at' | 'back'>;
type ChangesInput = Omit<ChangesDoc, 'id' | 'owner' | 'at' | 'back' | 'title'>;
type MediaInput = Omit<MediaDoc, 'id' | 'owner' | 'at' | 'back'>;
type DocInput = FileInput | MediaInput | ChangesInput;

let made = 0;

/** A file is one tab whatever lines it was opened at; a turn's changes one tab whichever file. */
const keyOf = (d: DocInput | PanelDoc) => (d.kind === 'changes' ? `changes\n${d.session}\n${d.turn}` : `${d.kind}\n${d.session ?? ''}\n${d.path}`);

/** Where each file was scrolled to, at which of its openings, for when its tab is shown again. */
export const places = new Map<string, { at: number; top: number }>();
/**
 * What the files and turns shown last showed, by file or turn, their tabs open or closed: one shown again is drawn at
 * once while it is read again. Only the last few, since a long file's text and colours are a few hundred kilobytes.
 */
const shown = new Map<string, unknown>();
const SHOWN = 8;

/** What a document showed when it was last shown, if it was lately: asked of one open, or of one about to open. */
export function lastShown(doc: DocInput | PanelDoc): unknown {
  return shown.get(keyOf(doc));
}

/** Keep what a document shows, as the one shown last. */
export function keepShown(doc: PanelDoc, what: unknown): void {
  const key = keyOf(doc);
  shown.delete(key);
  shown.set(key, what);
  for (const old of shown.keys()) if (shown.size > SHOWN) shown.delete(old);
}

function forget(doc: PanelDoc): void {
  places.delete(doc.id);
}

/** The tab just opened or picked, which takes the keys once it is drawn. */
let picked: string | null = null;

/**
 * Whether a document drawn in the panel takes the keys: only the one just opened or picked, once, and not from a text
 * field typed in meanwhile. A tab drawn again because its session was opened again leaves them in the composer.
 */
export function takesKeys(id: string): boolean {
  if (picked !== id) return false;
  picked = null;
  return !document.activeElement?.closest('input, textarea, select, [contenteditable]');
}

/** The document the panel shows, when it is the open session's. */
export function shownDoc(s: State): PanelDoc | null {
  const id = s.ui.doc;
  if (!id) return null;
  const d = s.ui.docs.find((x) => x.id === id);
  return d && d.owner === s.activeId ? d : null;
}

/** The open session has documents open: the panel takes their width. */
export function hasDocs(s: State): boolean {
  return s.ui.docs.some((d) => d.owner === s.activeId);
}

/** The shown document opens over the page: on a phone, and over a sheet that covers the panel. */
export function docOverlay(s: State = getState()): boolean {
  return simpleNow() || !!s.ui.sheet;
}

/** A document is open over the page now. */
export function docSheet(): boolean {
  const s = getState();
  return docOverlay(s) && !!shownDoc(s);
}

/** Escape closes the document in the panel when the keys are in it and nothing over the window has them. */
export function keyForDoc(): boolean {
  const ui = getState().ui;
  if (ui.menu || ui.dialog || ui.palette || ui.settings || ui.picker || ui.viewer || ui.sheet) return false;
  return !!document.activeElement?.closest('.panel-doc');
}

/** What the panel shows now, for a document to go back to. */
function showing(s: State): string {
  if (!simpleNow() && !s.ui.panel) return 'closed';
  return shownDoc(s)?.id ?? '';
}

/** A turn is named by the first words the user gave it; '' for one that began without them. */
function turnTitle(s: State, session: string, turn: string): string {
  const m = s.session?.meta.id === session ? s.session.messages.find((x) => x.turn === turn && x.origin === 'user') : undefined;
  return m ? plainTitle(userWords(m).split('\n')[0]) : '';
}

/** Past the limits the tabs opened longest ago close, never the one opening. */
function trim(docs: PanelDoc[], owner: string | null, keep: string): PanelDoc[] {
  let out = docs;
  const drop = (mine: boolean) => {
    const i = out.findIndex((d) => d.id !== keep && (!mine || d.owner === owner));
    forget(out[i]);
    out = out.filter((_, j) => j !== i);
  };
  while (out.filter((d) => d.owner === owner).length > PER_SESSION) drop(true);
  while (out.length > ALL) drop(false);
  return out;
}

/** Open a document in the panel, opening the panel for it if it was shut; one already open is shown again. */
export function openDoc(input: DocInput): void {
  const s = getState();
  const owner = s.activeId;
  const key = keyOf(input);
  const same = s.ui.docs.find((d) => d.owner === owner && keyOf(d) === key);
  const id = same?.id ?? `doc-${++made}`;
  // Opened again while shown, it goes back where it would have.
  const back = same && shownDoc(s)?.id === same.id ? same.back : showing(s);
  const doc = { ...input, id, owner, at: (same?.at ?? 0) + 1, back, ...(input.kind === 'changes' ? { title: turnTitle(s, input.session, input.turn) } : {}) } as PanelDoc;
  const docs = trim(same ? s.ui.docs.map((d) => (d.id === id ? doc : d)) : [...s.ui.docs, doc], owner, id);
  const ui: Partial<UiState> = { docs, doc: id };
  // Opened for it, the panel is not saved as open: the next start has it as the user left it.
  if (!simpleNow() && !s.ui.panel) Object.assign(ui, { panel: true, panelForDocs: true });
  picked = id;
  setState({ ui: { ...s.ui, ...ui } });
}

/** Show a tab: closing it then comes back to what was shown. */
export function showDoc(id: string): void {
  const s = getState();
  if (shownDoc(s)?.id === id) return;
  const back = showing(s);
  picked = id;
  setState({ ui: { ...s.ui, docs: s.ui.docs.map((d) => (d.id === id ? { ...d, back } : d)), doc: id } });
}

/** Close a tab; the shown one gives the panel back to what it showed before. */
export function closeDoc(id: string): void {
  const s = getState();
  const closing = s.ui.docs.find((d) => d.id === id);
  if (!closing) return;
  forget(closing);
  const docs = s.ui.docs.filter((d) => d.id !== id);
  if (shownDoc(s)?.id !== id) return setState({ ui: { ...s.ui, docs } });
  const mine = docs.filter((d) => d.owner === closing.owner);
  const back = closing.back;
  // The document shown next takes the keys the closed one had, so Escape closes the next one too.
  if (mine.some((d) => d.id === back)) {
    picked = back;
    return setState({ ui: { ...s.ui, docs, doc: back } });
  }
  if (back === '' || simpleNow()) return setState({ ui: { ...s.ui, docs, doc: null } });
  // The panel was shut before, or opened for documents and now holds none: it shuts, and is saved shut.
  if (back === 'closed' || (!mine.length && s.ui.panelForDocs)) return setUi({ docs, doc: null, panel: false });
  // What it would go back to is closed as well: the tab beside it.
  const at = s.ui.docs.filter((d) => d.owner === closing.owner).indexOf(closing);
  picked = (mine[at - 1] ?? mine[at])?.id ?? null;
  setState({ ui: { ...s.ui, docs, doc: picked } });
}
