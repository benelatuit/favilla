import fs from 'node:fs';
import path from 'node:path';
import { normalizeForCompare } from '../util/paths';
import { FileProblem, fileVersion, sameVersion, type FileVersion } from './editor-file';

// Watch the parent: editors often replace the inode when they save. No timer runs when the folder is quiet.
export class FileWatches {
  private folders = new Map<string, fs.FSWatcher>();
  private closed = false;
  private timers = new Map<string, NodeJS.Timeout>();
  private pending = new Set<string>();
  private versions = new Map<string, FileVersion | null>();

  constructor(readonly paths: string[], private emit: (file: string, version: FileVersion | null) => void) {
    try {
      for (const dir of new Set(paths.map(p => path.dirname(p)))) {
        const files = paths.filter(p => path.dirname(p) === dir);
        const watcher = fs.watch(dir, (_event, name) => {
          for (const file of files) if (!name || normalizeForCompare(path.join(dir, name)) === normalizeForCompare(file)) this.schedule(file);
        });
        watcher.on('error', () => { watcher.close(); for (const file of files) this.report(file, null); });
        this.folders.set(dir, watcher);
      }
      for (const file of paths) this.schedule(file);
    } catch (e) { this.close(); throw e; }
  }

  private schedule(file: string) {
    if (this.closed) return;
    const timer = this.timers.get(file);
    if (timer) { timer.refresh(); return; }
    this.timers.set(file, setTimeout(async () => {
      this.timers.delete(file);
      if (this.pending.has(file)) { this.schedule(file); return; }
      this.pending.add(file);
      try {
        // A link swapped into an open tab must not reveal the version of its new target.
        if (normalizeForCompare(await fs.promises.realpath(file)) !== normalizeForCompare(file)) throw new FileProblem(403, 'File target changed');
        this.report(file, await fileVersion(file));
      } catch { this.report(file, null); }
      finally { this.pending.delete(file); }
    }, 60));
  }

  private report(file: string, version: FileVersion | null) {
    const old = this.versions.get(file);
    if (this.closed || old === version || (old && version && sameVersion(old, version))) return;
    this.versions.set(file, version);
    this.emit(file, version);
  }

  close() {
    this.closed = true;
    for (const timer of this.timers.values()) clearTimeout(timer);
    for (const watcher of this.folders.values()) watcher.close();
    this.timers.clear();
    this.folders.clear();
  }
}
