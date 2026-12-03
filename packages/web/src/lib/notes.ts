/** The notes files the remember tool keeps (core/src/tools/memory.ts), read as their notes and written back. */

/** A note file read as its notes: one a `- ` or `* ` line, the indented lines under it its own. `clean` when that is all it holds. */
export function parseNotes(content: string): { notes: string[]; clean: boolean } {
  const notes: string[] = [];
  let clean = true;
  let open = false;
  for (const line of content.split(/\r?\n/)) {
    const bullet = /^\s*[-*]\s+(.*)$/.exec(line);
    if (bullet) {
      notes.push(bullet[1].trim());
      open = true;
    } else if (!line.trim()) {
      open = false;
    } else if (open && /^\s{2,}\S/.test(line)) {
      notes[notes.length - 1] += `\n${line.trim()}`;
    } else {
      clean = false;
      open = false;
    }
  }
  return { notes: notes.filter((n) => n.trim()), clean };
}

/** The notes written back as the file the remember tool keeps: a line each, a note's further lines indented under it. */
export function writeNotes(notes: readonly string[]): string {
  const lines = notes.map((n) => n.trim()).filter(Boolean).map((n) => `- ${n.replace(/\s*\n\s*/g, '\n  ')}`);
  return lines.length ? `${lines.join('\n')}\n` : '';
}

/** Two notes that say the same, whatever their case and spacing. */
const sameNote = (n: string) => n.trim().toLowerCase().replace(/\s+/g, ' ');

/** The notes less every repeat of an earlier one, and how many went. */
export function dedupeNotes(notes: readonly string[]): { notes: string[]; removed: number } {
  const seen = new Set<string>();
  const kept = notes.filter((n) => {
    const k = sameNote(n);
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
  return { notes: kept, removed: notes.length - kept.length };
}
