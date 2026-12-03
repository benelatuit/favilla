import React from 'react';
import { Box, Text } from 'ink';
import type { Runtime, Session } from '@favilla/core';
import { VERSION, homePath } from '@favilla/core';
import { fmtTokens, noticeBlock } from './format';
import { bold, paint } from './theme';
import { t } from './i18n';
import { clip } from './text';
import { replayItems } from './transcript';
import { StreamMeter, formatStatusBar, type StatusBarInput } from './hud';
import { pen, usePenFrame } from './pen';
import { formatPrismBanner } from './prism';

export interface Item {
  id: string;
  text: string;
  /** Printed right under the item before it; others get a blank line above. */
  tight?: boolean;
}
let itemSeq = 0;
export const item = (text: string, tight = false): Item => ({ id: `i${itemSeq++}`, text, tight });

/**
 * Quiet status rail under the composer: static when idle, ticking on the pen's clock only while a reply streams so live
 * TPS updates smoothly without re-rendering the editor or scrollback.
 */
export function StatusFooter({ input, meter, live }: { input: StatusBarInput; meter: StreamMeter; live: boolean }) {
  if (!live) return <Text wrap="truncate-end">{formatStatusBar(input)}</Text>;
  return (
    <LiveLine
      line={() => {
        const liveTps = meter.liveTps();
        return formatStatusBar(liveTps ? { ...input, tps: liveTps, tpsLive: true } : input);
      }}
    />
  );
}

/**
 * A line of work under way, with its pen: drawn again on the pen's steps, which keep its clock going as well, while
 * the rest of the screen is drawn only when something in it changes.
 */
export function LiveLine({ line }: { line: (frame: number) => string }) {
  const frame = usePenFrame();
  return <Text wrap="truncate-end">{line(frame)}</Text>;
}

export function Printed({ it }: { it: Item }) {
  return (
    <Box marginTop={it.tight ? 0 : 1}>
      <Text>{it.text}</Text>
    </Box>
  );
}

/** What opening a session prints: the banner, notes about how it was opened, and its conversation so far. */
export function opening(s: Session, rt: Runtime, width: number, intro: string[] = []): Item[] {
  const head = [banner(s, width), ...(s.shell.fallback ? [noticeBlock('warn', s.shell.fallback)] : []), ...intro];
  return [...head.map((x) => item(x, true)), ...replayItems(s.messages, rt.store.blobs, width, 40, s.meta.cwd).map((x) => item(x))];
}

function banner(session: Session, width: number): string {
  return formatPrismBanner(session, width, 4);
}
