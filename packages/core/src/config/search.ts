import type { FavillaConfig } from './config';

export type SearchConfig = NonNullable<FavillaConfig['search']>;
export const searchKeys = {
  brave: ['BRAVE_API_KEY', 'BRAVE_SEARCH_API_KEY'],
  tavily: ['TAVILY_API_KEY'],
  exa: ['EXA_API_KEY'],
  serper: ['SERPER_API_KEY'],
} as const;
export type KeyedEngine = keyof typeof searchKeys;
export const keyedEngines = Object.keys(searchKeys) as KeyedEngine[];
export const engineNames = [...keyedEngines, 'searxng', 'duckduckgo', 'bing'];

/** The settings page and search requests must agree on which credential wins. */
export function searchCredential(search: SearchConfig | undefined, engine: KeyedEngine) {
  const names = searchKeys[engine];
  const env = names.find(name => !!process.env[name]) ?? names[0];
  const saved = search?.[`${engine}Key`];
  const value = saved || process.env[env];
  return { value, configured: !!value, source: saved ? 'settings' : value ? 'env' : null, env };
}

export const searxAddress = (search?: SearchConfig) => search?.searxng || process.env.SEARXNG_URL || '';
