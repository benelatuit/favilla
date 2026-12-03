import { count, useT } from '../lib/i18n';
import { STATE_WORDS, stateTone } from '../lib/providers';
import type { ProviderView } from '../lib/types';
import { CheckCircle, Warning, WarningCircle } from './icons';
import { Pen } from './Pen';

/**
 * A provider's state in a word or two, in the same words and inks in the provider list and the model picker: the
 * models it has when it works, the pen while its list comes, red ink when it is set up and kept from working, plain
 * ink when it is simply not set up. The list adds a mark before the word; the picker, set in small type, has the word
 * alone, its ink enough at that size.
 */
export function ProviderState({ p, marks = true }: { p: ProviderView; marks?: boolean }) {
  const t = useT();
  if (p.state === 'ready') {
    return (
      <span className="is-ready">
        {marks && <CheckCircle size={14} weight="bold" />} {count(t, p.models.length, '{n} model', '{n} models')}
      </span>
    );
  }
  const word = t(STATE_WORDS[p.state]);
  switch (stateTone(p.state)) {
    case 'busy':
      return (
        <span className="is-busy">
          <Pen width={12} /> {word}
        </span>
      );
    case 'failed':
      return (
        <span className="is-failed">
          {marks && <WarningCircle size={14} weight="bold" />} {word}
        </span>
      );
    case 'warn':
      return (
        <span className="is-warn">
          {marks && <Warning size={14} weight="bold" />} {word}
        </span>
      );
    default:
      return <span>{word}</span>;
  }
}
