import { useT } from '../../lib/i18n';
import { ArrowDown } from '../icons';

/** Back to the newest entries of a list that follows its end, the conversation's or a sub-agent's: one button for both. */
export function LatestButton({ onClick }: { onClick: () => void }) {
  const t = useT();
  return (
    <button type="button" className="jump" onClick={onClick}>
      <ArrowDown size={14} weight="bold" />
      <span>{t('Latest')}</span>
    </button>
  );
}
