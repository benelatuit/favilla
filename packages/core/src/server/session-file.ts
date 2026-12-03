import path from 'node:path';
import { stat } from 'node:fs/promises';
import type { Message } from '../types';
import { refusedPath } from '../util/file-kinds';
import { isWindows, linkLeadsAway, readSelector, resolvePath, toForward } from '../util/paths';

/** Newest successful tool results first. Conversation text is not a record of a file visit. */
function* visits(messages: Message[], from = 0, to = messages.length): Generator<string> {
  const inputs = new Set<string>();
  for (let m = to - 1; m >= 0 && (m >= from || inputs.size); m--) {
    const parts = messages[m].parts;
    for (let i = parts.length - 1; i >= 0; i--) {
      const p = parts[i];
      if (m >= from && p.type === 'tool_result' && !p.isError) {
        const d = p.display;
        if (d?.kind === 'file') { yield d.path; continue; }
        if (d?.kind === 'diff') { for (let j = d.files.length - 1; j >= 0; j--) yield d.files[j].path; continue; }
        const paths = [...(p.evidence?.reads ?? []).map(r => r.path), ...(p.evidence?.writes ?? [])];
        if (d?.kind === 'list' && /^read$/i.test(p.name) && /^\d+ files$/.test(d.title)) {
          // Input paths can include files that didn't fit in a batch.
          paths.push(...d.items.map(s => s.replace(/  (?:\d+ lines|\d+-\d+ \/ \d+)$/, '')));
        } else if (d?.kind === 'search') {
          paths.push(d.path, ...d.preview.split('\n').map(s => s.split(/[:-]\d+(?:[:-]|$)/)[0]));
        } else if (d?.kind === 'list' && /^(glob|search)$/i.test(p.name)) {
          paths.push(...d.items);
        } else if (!paths.length && /^(read|edit|write|grep|search|read_file|write_file|edit_file|notebookedit)$/i.test(p.name)) {
          inputs.add(p.callId);
        }
        for (let j = paths.length - 1; j >= 0; j--) yield paths[j];
      } else if (p.type === 'tool_call' && inputs.delete(p.id)) {
        const a = p.input;
        const paths = Array.isArray(a.paths) ? a.paths : [a.path ?? a.file_path ?? a.notebook_path];
        for (let j = paths.length - 1; j >= 0; j--) if (typeof paths[j] === 'string') yield readSelector(paths[j]).path;
      }
    }
  }
}

const norm = (s: string) => isWindows ? toForward(s).toLowerCase() : toForward(s);
const nameOf = (s: string) => path.posix.basename(norm(s));
const MAX_NAMES = 4096;
const PER_NAME = 16;
type Bucket = { paths: string[]; more: boolean };

/** Owned by the transcript, never by a process-wide session ID. Closed sessions leave no strong reference. */
const indexes = new WeakMap<Message[], SessionFiles>();
class SessionFiles {
  private names = new Map<string, Bucket>();
  private end = 0;
  private last?: Message;
  private evicted = false;

  private put(name: string, bucket: Bucket) {
    this.names.delete(name);
    this.names.set(name, bucket);
    if (this.names.size > MAX_NAMES) {
      this.names.delete(this.names.keys().next().value!);
      this.evicted = true;
    }
  }

  update(messages: Message[]) {
    if (this.end && this.last !== messages[this.end - 1]) {
      this.names.clear();
      this.end = 0;
      this.evicted = false;
    }
    while (this.end < messages.length) {
      const i = this.end++;
      this.last = messages[i];
      if (!this.last.parts.some(p => p.type === 'tool_result' && !p.isError)) continue;
      // A batch yields its last file first. Insert the whole result in that same order.
      for (const file of Array.from(visits(messages, i, i + 1)).reverse()) {
        if (!file) continue;
        const name = nameOf(file);
        const b = this.names.get(name) ?? { paths: [], more: this.evicted };
        const old = b.paths.indexOf(file);
        if (old >= 0) b.paths.splice(old, 1);
        b.paths.unshift(file);
        if (b.paths.length > PER_NAME) { b.paths.pop(); b.more = true; }
        this.put(name, b);
      }
    }
  }

  *candidates(messages: Message[], name: string) {
    const b = this.names.get(name);
    if (b) yield* b.paths;
    if (!(b?.more ?? this.evicted)) return;
    // Capacity limits must never turn an older visit into a project hit. Remember cold names and misses too.
    const older = visits(messages);
    const paths: string[] = [];
    for (const f of older) {
      if (nameOf(f) !== name || paths.includes(f)) continue;
      if (paths.length < PER_NAME) { paths.push(f); continue; }
      this.put(name, { paths, more: true });
      yield* paths;
      yield f;
      for (const rest of older) if (nameOf(rest) === name) yield rest;
      return;
    }
    this.put(name, { paths, more: false });
    yield* paths;
  }
}

export function updateSessionFiles(messages: Message[]) {
  indexes.get(messages)?.update(messages);
}

export async function sessionFile(messages: Message[], cwd: string, raw: string, live = true) {
  const suffix = '/' + norm(path.normalize(raw));
  let candidates: Iterable<string>;
  if (live) {
    let index = indexes.get(messages);
    if (!index) indexes.set(messages, index = new SessionFiles());
    index.update(messages);
    candidates = index.candidates(messages, path.posix.basename(suffix));
  } else candidates = visits(messages);
  const tried = new Set<string>();
  for (const visited of candidates) {
    if (!visited || !('/' + norm(visited)).endsWith(suffix)) continue;
    const file = resolvePath(cwd, visited);
    if (tried.has(file)) continue;
    tried.add(file);
    // A path on another computer, a device or a stream, or one through a link that leads to one, is not looked up:
    // merely looking would have Windows sign in to that computer, or open the device (askedPath refuses them as asked).
    if (refusedPath(file, isWindows) || await linkLeadsAway(file)) continue;
    const st = await stat(file).catch(() => null);
    if (st?.isFile()) return { file, st };
  }
}
