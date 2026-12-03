import type { Message } from '../types';

export interface MessageCursor { after?: string; count?: number }

/** Match both position and identity: a cursor from a replaced history cannot skip the new prefix. */
export function messageView(all: Message[], show: (m: Message) => Message, { after, count }: MessageCursor = {}) {
  if (after && count !== undefined && count > 0 && all[count - 1]?.id === after)
    return { deltaFrom: count, messages: all.slice(count).map(show) };
  return { messages: all.map(show) };
}
