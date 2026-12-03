import { fill, useT } from '../lib/i18n';
import { nameCommand } from '../lib/steps';

/**
 * A command on any line that names one, a step's, a background job's, a sub-agent's step: what it does in words when
 * the model said, then the command by name (nameCommand), quieter after those words.
 */
export function CommandLabel({ command, said, cwd, className }: { command: string; said?: string; cwd?: string; className: string }) {
  const t = useT();
  const n = nameCommand(command, cwd);
  return (
    <span className={className}>
      {said && <span className="cmd-said">{said}<span className="copy-sep"> </span></span>}
      <span className={`cmd-text ${said ? 'is-quiet' : ''}`}>
        {n.script ? (
          <span className="cmd-script">
            {n.script.writes ? fill(t('writes {n}'), n.script.writes) : fill(t('{n} script'), n.script.tool || 'shell')} · {fill(t('{n} lines'), n.script.lines)}
          </span>
        ) : (
          <>
            {n.head}
            {n.more > 0 && <span className="cmd-more num"> +{n.more}</span>}
          </>
        )}
      </span>
    </span>
  );
}
