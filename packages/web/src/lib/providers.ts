import { api } from './api';
import { actions, setUi } from './store';
import type { ProviderState, ProviderView } from './types';

/**
 * What the providers page and the model picker say about a provider, in the same words in both: its state in a word
 * or two and how loud to say it, the end of its key and where the key is kept, and the way from the picker to its
 * settings.
 */

/** The word for each state; a provider that works says how many models it has instead. */
export const STATE_WORDS: Record<Exclude<ProviderState, 'ready'>, string> = {
  off: 'Disabled',
  'no-key': 'No API key',
  fetching: 'Reading models…',
  'key-refused': 'Key refused',
  quota: 'Quota used up',
  unreachable: 'Could not connect',
  absent: 'Not running',
  'no-models': 'No models',
  error: 'Model list failed',
};

/**
 * How a state is said: `failed` for a provider set up and kept from working (it needs the user), `warn` for one that
 * answers with nothing to use, `busy` while its list comes, `quiet` for one that is simply not set up or not on.
 */
export type StateTone = 'ok' | 'failed' | 'warn' | 'busy' | 'quiet';

export function stateTone(s: ProviderState): StateTone {
  switch (s) {
    case 'ready':
      return 'ok';
    case 'key-refused':
    case 'quota':
    case 'unreachable':
    case 'error':
      return 'failed';
    case 'no-models':
      return 'warn';
    case 'fetching':
      return 'busy';
    default:
      return 'quiet';
  }
}

/** Set up by the user: a key, a server of their own, or one of Favilla's runners found running. */
export const isSetUp = (p: ProviderView) => p.enabled && (!!p.custom || p.keys > 0 || (p.auth === 'none' && p.configured));

/** A key by its end only: the dots stand for the rest, whatever its length. */
export const maskKey = (tail: string) => `••••${tail}`;

/** Where a key is kept, in the words of the settings. */
export function keyPlace(key: NonNullable<ProviderView['key']>, t: (k: string) => string): string {
  if (key.from === 'env') return t('environment variable {n}').replace('{n}', key.name ?? '');
  if (key.from === 'file') return t('{n} in the key file').replace('{n}', key.name ?? '');
  if (key.from === 'config') return t('config file');
  return t('saved in Favilla');
}

/** An address without its scheme and path: the host and port tell two servers apart. */
export function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

/** The providers page, open at one provider: from the model picker, a failed turn, the model button. */
export function openProviderSettings(id?: string): void {
  setUi({ settings: 'providers', settingsAt: id ? `provider-${id}` : null });
}

/** Fetch the model lists of these providers again, through the server's own listing, then show what came. */
export async function refreshLists(ids: string[]): Promise<void> {
  await Promise.all(ids.map((id) => api(`/providers/${id}/discover`, { body: {} }).catch(() => {})));
  await actions.loadProviders();
}
