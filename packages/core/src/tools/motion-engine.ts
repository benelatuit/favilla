import fs from 'node:fs';
import path from 'node:path';
import { assetsDir } from '../util/paths';

let cached: string | undefined;

export function loadMotionEngine(): string {
  if (!cached) {
    const dir = path.join(assetsDir(), 'motion');
    const core = fs.readFileSync(path.join(dir, 'motion.js'), 'utf8');
    const cinema = fs.readFileSync(path.join(dir, 'cinema.js'), 'utf8');
    cached = `${core}\n${cinema}`;
  }
  return cached;
}
