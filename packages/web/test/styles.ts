import fs from 'node:fs';
import path from 'node:path';

/** The style sheets' folder. */
export const stylesDir = path.join(import.meta.dirname, '../src/styles');

/**
 * Every style sheet under src/styles, in its folders too, by its path from there with forward slashes
 * ('base.css', 'timeline/rail.css'), so a guard over the styles misses no sheet split into a folder.
 */
export function readStyles({ comments = true }: { comments?: boolean } = {}): Record<string, string> {
  const files = (fs.readdirSync(stylesDir, { recursive: true }) as string[]).filter((f) => f.endsWith('.css')).sort();
  return Object.fromEntries(
    files.map((f) => {
      const text = fs.readFileSync(path.join(stylesDir, f), 'utf8');
      return [f.split(path.sep).join('/'), comments ? text : text.replace(/\/\*[\s\S]*?\*\//g, '')];
    }),
  );
}
