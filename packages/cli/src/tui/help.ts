import wrapAnsi from 'wrap-ansi';
import { bold, dim, paint } from './theme';
import { t } from './i18n';
import { cols, padEnd } from './text';

/** Width-adaptive /help layout with hanging indents so 60-column terminals never collide command names and details. */
export function formatHelp(commands: { name: string; detail: string }[], width: number): string {
  const wrapDetail = (text: string, maxCols: number): string[] => {
    const out: string[] = [];
    for (const para of text.split('\n')) {
      const tokens = para.match(/[^\s、，。：]+[、，。：]?|\s+/g) ?? [para];
      let cur = '';
      for (const tok of tokens) {
        if (!cur && /^\s+$/.test(tok)) continue;
        if (cols(cur + tok) <= maxCols) {
          cur += tok;
        } else {
          if (cur.trimEnd()) out.push(cur.trimEnd());
          const trimmed = tok.replace(/^\s+/, '');
          if (cols(trimmed) <= maxCols) cur = trimmed;
          else {
            const pieces = wrapAnsi(trimmed, maxCols, { hard: true }).split('\n');
            out.push(...pieces.slice(0, -1));
            cur = pieces[pieces.length - 1] ?? '';
          }
        }
      }
      if (cur.trimEnd() || !out.length) out.push(cur.trimEnd());
    }
    return out;
  };
  const cmdCol = width < 72 ? 13 : 14;
  const hang = ' '.repeat(2 + cmdCol + 1);
  const cmdRow = (c: { name: string; detail: string }) => {
    const lines = wrapDetail(c.detail, Math.max(18, width - hang.length));
    return lines
      .map((l, idx) => (idx === 0 ? `  ${c.name.padEnd(cmdCol)} ${dim(l)}` : `${hang}${dim(l)}`))
      .join('\n');
  };
  const customNote = wrapDetail(t('Your own commands: markdown files in ~/.favilla/commands or .favilla/commands; $ARGUMENTS takes what follows.'), Math.max(20, width - 2))
    .map((l) => paint('faint', `  ${l}`))
    .join('\n');
  // Keys in the same two columns as the commands under them: the key where the eye looks for it, what it does beside
  // it. Run together with dots, six wrapped lines had to be read through to find one key.
  const keys: [string, string][] = [
    ['enter', t('send, or queue the message while the agent works')],
    ['shift+enter', t('new line, as do alt+enter, ctrl+j and \\ before enter')],
    ['esc', t('stop the agent')],
    ['esc esc', t('go back to an earlier message')],
    ['shift+tab', t('switch between default and plan')],
    ['alt+v', t('paste a picture, ctrl+v outside Windows')],
    ['@path', t('attach a file, or drop an image file in')],
    ['↑ ↓', t('history, and a queued message back')],
    ['ctrl+r', t('search the history')],
    ['ctrl+g', t('edit the message in $EDITOR')],
    ['ctrl+t', t('the whole transcript')],
    ['!command', t('run it now and give the output to the agent')],
    ['ctrl+c ctrl+c', t('quit')],
  ];
  return [
    bold(t('Keys')),
    ...keys.map(([name, detail]) => cmdRow({ name, detail })),
    '',
    bold(t('Commands')),
    ...commands.map(cmdRow),
    '',
    customNote,
  ].join('\n');
}
