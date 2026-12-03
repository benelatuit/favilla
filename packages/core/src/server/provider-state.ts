/**
 * What the settings and the model picker say about a provider: one state from what is known of it (its credentials,
 * its model list and the error that came with it, a list on its way, and how its last request failed), and the end of
 * the key it uses. The key itself never leaves the server.
 */
import type { KeySource } from '../catalog/catalog';

export type ProviderState =
  /** Credentials in place and models listed. */
  | 'ready'
  /** Turned off in the settings. */
  | 'off'
  /** A provider that needs a key and has none, or a server that asked for one. */
  | 'no-key'
  /** Its model list is being fetched. */
  | 'fetching'
  /** The server turned the key down. */
  | 'key-refused'
  /** The server turned a request down for quota or credit. */
  | 'quota'
  /** The server did not answer. */
  | 'unreachable'
  /** A runner Favilla knows the port of (llama.cpp, Ollama) that is not running on this computer. */
  | 'absent'
  /** Reached, but it lists no models and none were added by hand. */
  | 'no-models'
  /** The model list failed another way: the error says how. */
  | 'error';

/** How a model request failed lately, kept until one succeeds or the key changes. */
export interface ProviderTrouble {
  kind: 'quota' | 'auth' | 'network';
  at: number;
}

/** The request failures a provider is marked by: the ones that stay until the user acts or the server comes back. */
const KEPT: Record<string, ProviderTrouble['kind']> = { quota: 'quota', auth: 'auth', network: 'network' };

/**
 * How each provider's last model request failed, while it stays failed: what the settings and the model picker say
 * until a request goes through, its list comes from the server again, or its key or sign-in changes. In memory only,
 * so a restart starts clean.
 */
export class TroubleBook {
  private kept = new Map<string, ProviderTrouble>();

  get empty(): boolean {
    return this.kept.size === 0;
  }

  get(provider: string): ProviderTrouble | undefined {
    return this.kept.get(provider);
  }

  /** Whether there was anything to forget. */
  clear(provider: string): boolean {
    return this.kept.delete(provider);
  }

  noteReply(provider: string): boolean {
    return this.clear(provider);
  }

  /**
   * A turn's end on one of the provider's models: a failure of a kept kind marks it, a turn whose requests went
   * through clears it, a stop and a failure of another kind (a busy server, a cut stream) leave it. Whether the mark
   * changed.
   */
  noteTurn(provider: string, reason: string, errorKind: string | undefined, at = Date.now()): boolean {
    if (reason === 'aborted') return false;
    const kind = reason === 'error' && errorKind ? KEPT[errorKind] : undefined;
    if (kind) {
      this.kept.set(provider, { kind, at });
      return true;
    }
    return reason !== 'error' && this.kept.delete(provider);
  }

  /** A list fetched again: a server that answered is no longer out of reach. Quota and a refused key are not told by a list, which most servers give out either way. */
  noteListing(provider: string, error: string | undefined): boolean {
    return this.kept.get(provider)?.kind === 'network' && listingTrouble(error) !== 'network' && this.kept.delete(provider);
  }
}

/** A listing the server refused for the key: 401 or 403, or words to that effect. */
const REFUSED = /\b(?:401|403)\b|unauthori[sz]ed|forbidden|invalid (?:api[ _-]?)?(?:key|token)|incorrect api key|authentication/i;
/** Credit used up: 402, or the words providers use for it. */
const QUOTA = /\b402\b|insufficient[_ ]quota|quota|billing|credit balance|payment required/i;
/** No answer: refused, not found, timed out, cut off. */
const UNREACHABLE = /fetch failed|ECONNREFUSED|ECONNRESET|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH|socket hang up|getaddrinfo|timed? ?out|timeout|aborted|network|certificate|refused a non-loopback/i;

export function listingTrouble(error: string | undefined): ProviderTrouble['kind'] | undefined {
  if (!error) return undefined;
  if (REFUSED.test(error)) return 'auth';
  if (QUOTA.test(error)) return 'quota';
  if (UNREACHABLE.test(error)) return 'network';
  return undefined;
}

export interface StateInput {
  enabled: boolean;
  auth: 'key' | 'none';
  keys: number;
  /** One of Favilla's own, not added by the user. */
  builtin: boolean;
  local: boolean;
  models: number;
  error?: string;
  fetching: boolean;
  trouble?: ProviderTrouble;
}

export function providerState(p: StateInput): ProviderState {
  if (!p.enabled) return 'off';
  if (p.auth === 'key' && !p.keys) return 'no-key';
  if (p.fetching) return 'fetching';
  const kind = p.trouble?.kind ?? listingTrouble(p.error);
  // A server on this computer added without a key that asks for one needs a key; none was turned down.
  if (kind === 'auth') return p.keys ? 'key-refused' : 'no-key';
  if (kind === 'quota') return 'quota';
  const runner = p.builtin && p.local && p.auth === 'none';
  if (kind === 'network') return runner && !p.models ? 'absent' : 'unreachable';
  if (p.error) return 'error';
  if (!p.models) return runner ? 'absent' : 'no-models';
  return 'ready';
}

/**
 * The end of a key: enough to tell two keys apart, never enough to use one. Four characters of a key of twenty or
 * more, two of a shorter one, none of a key under ten.
 */
export function keyTail(key: string): string {
  const n = key.length >= 20 ? 4 : key.length >= 10 ? 2 : 0;
  return n ? key.slice(-n) : '';
}

/** The key in use, and the one saved in Favilla when that is another: their ends and where they are kept. */
export function keyView(keys: string[], from: KeySource[] | undefined): { key?: KeySource & { tail: string }; saved?: { tail: string; used: boolean } } {
  if (!keys.length) return {};
  const key = { ...(from?.[0] ?? { from: 'saved' as const }), tail: keyTail(keys[0]) };
  const at = from?.findIndex((f) => f.from === 'saved') ?? -1;
  return { key, ...(at >= 0 ? { saved: { tail: keyTail(keys[at]), used: at === 0 } } : {}) };
}
