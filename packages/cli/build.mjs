// Bundles the favilla command into dist/favilla.mjs with the prompts and the web UI next to it.
// Native helpers (esbuild for syntax checks, ripgrep for search) stay as dependencies.
// The desktop app carries the same command, built with cliBuildOptions (packages/desktop/build.mjs).
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { extensionsPlugin } from '../core/scripts/extensions.mjs';
import { buildDpapi } from '../core/scripts/build-dpapi.mjs';
import { buildDefines, buildDefinesNote } from '../core/scripts/build-defines.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '../..');

/** esbuild options for the command, without the entry point and the output file. */
export function cliBuildOptions() {
  return {
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node22',
    mainFields: ['module', 'main'],
    jsx: 'automatic',
    define: buildDefines(),
    external: ['esbuild', '@vscode/ripgrep', '@vscode/ripgrep-*'],
    plugins: [
      {
        // Ink imports React DevTools for its debug mode; the command never uses it.
        name: 'no-devtools',
        setup(b) {
          b.onResolve({ filter: /^react-devtools-core$/ }, () => ({ path: 'devtools', namespace: 'stub' }));
          b.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({ contents: 'export default { connectToDevTools() {} };', loader: 'js' }));
        },
      },
      extensionsPlugin(),
    ],
    banner: { js: "import { createRequire as __favillaRequire } from 'node:module'; const require = __favillaRequire(import.meta.url);" },
    legalComments: 'none',
    logLevel: 'warning',
  };
}

const same = (a, b) => (process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b);

// Keep chunks beside the entry: native dependencies, prompts and web assets resolve from that directory.
export function cliOutput(dist, entryNames = 'favilla') {
  const prefix = entryNames === 'favilla' ? 'part' : entryNames;
  return { splitting: true, outdir: dist, entryNames, chunkNames: `${prefix}-[hash]`, outExtension: { '.js': '.mjs' } };
}

if (process.argv[1] && same(path.resolve(process.argv[1]), fileURLToPath(import.meta.url))) {
  const { build } = createRequire(path.join(root, 'packages/core/package.json'))('esbuild');
  const dist = path.join(here, 'dist');
  fs.rmSync(dist, { recursive: true, force: true });
  // Build the bundled UI straight into this package; don't replace a parallel web build's output.
  const web = path.join(root, 'packages/web');
  const vite = createRequire(path.join(web, 'package.json')).resolve('vite/package.json');
  execFileSync(process.execPath, [path.join(path.dirname(vite), 'bin/vite.js'), 'build', '--configLoader', 'runner', '--outDir', path.join(dist, 'web')], { cwd: web, stdio: 'inherit' });
  await build({ ...cliBuildOptions(), ...cliOutput(dist), entryPoints: [path.join(here, 'src/main.ts')] });
  buildDpapi(dist);
  fs.cpSync(path.join(root, 'packages/core/assets'), path.join(dist, 'assets'), { recursive: true });
  console.log(`built ${path.relative(root, path.join(dist, 'favilla.mjs'))}, ${buildDefinesNote()}`);
}
