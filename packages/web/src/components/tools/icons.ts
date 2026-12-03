import { createElement, type ReactNode } from 'react';
import { commandText, mcpParts, stepWhat, toolKind, toolTarget, type ToolKind } from '../../lib/steps';
import { PIXEL_KINDS } from './pixel-tools';
import { PixelToolIcon } from './PixelToolIcon';

export type Kind = ToolKind;
export { commandText, mcpParts, stepWhat, toolKind, toolTarget };
export { PixelToolIcon };

/** Each kind's still icon at a size: its pixel tool at rest, the picture its motion starts from and comes home to. */
export const ICONS = Object.fromEntries(
  PIXEL_KINDS.filter((k): k is Kind => k !== 'look').map((kind) => [kind, ({ size }: { size: number }) => createElement(PixelToolIcon, { kind, size })]),
) as Record<Kind, (p: { size: number }) => ReactNode>;

export const VERB: Record<Kind, string> = {
  read: 'Read',
  write: 'Write',
  edit: 'Edit',
  patch: 'Edit',
  shell: 'Run',
  job: 'Job',
  grep: 'Search',
  glob: 'Find',
  todo: 'Plan',
  task: 'Agent',
  web: 'Fetch',
  websearch: 'Search the web',
  shot: 'Screenshot',
  mcp: 'Tool',
  ask: 'Ask',
  plan: 'Plan',
  goal: 'Done when',
  check: 'Check',
  note: 'Note',
  mail: 'Mail',
  draw: 'Paint',
  checkpoint: 'Restore point',
  other: 'Tool',
};

/** Steps whose line names files: by their names, with the folder they share faint after them. */
export const PATH_KINDS: readonly Kind[] = ['read', 'write', 'edit', 'patch'];

/** "openai/gpt-6-luna" as "gpt-6-luna". */
export const shortModel = (ref: string) => ref.split('/').pop() ?? ref;
