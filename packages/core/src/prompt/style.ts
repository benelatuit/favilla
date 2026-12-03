import fs from 'node:fs';
import path from 'node:path';
import { appPath, assetsDir } from '../util/paths';
import { checkSettings, settingBasis, SettingsConflict, type SettingBasis, type SettingPath } from '../config/document';
import { editLibrary, listLibrary, readLibrary, type LibraryReport } from './library';

export type AnswerFormat = 'natural' | 'structured' | 'plain';
export type PersonaVoicePolicy = 'yield' | 'blend' | 'off';

export interface CustomVoice {
  name: string;
  description: string;
  instructions: string;
  created: number;
  updated?: number;
}

export interface VoiceSummary {
  id: string;
  name: string;
  builtin: boolean;
  description: string;
  instructions: string;
  basis?: SettingBasis;
  created?: number;
  updated?: number;
}

export interface BuiltinVoiceMeta {
  id: 'conversational' | 'favilla' | 'none';
  name: string;
  description: string;
  asset: string | null;
  /** Whether strict model-family tone suppressors (like style-deepseek punctuation rules) apply under this voice. */
  strictPunctuation: boolean;
}

export const BUILTIN_VOICES: readonly BuiltinVoiceMeta[] = [
  {
    id: 'conversational',
    name: 'Natural & Exploratory',
    description: 'Airy short paragraphs, divergent angles, natural phrasing, zero rigid templates.',
    asset: 'voices/conversational',
    strictPunctuation: false,
  },
  {
    id: 'favilla',
    name: 'Favilla Crisp',
    description: 'Sharp, concise colleague voice with strict punctuation restraint and direct verdicts.',
    asset: 'voices/favilla',
    strictPunctuation: true,
  },
  {
    id: 'none',
    name: 'No built-in voice',
    description: 'Skip built-in speaking tone completely; keep only layout and factual honesty.',
    asset: null,
    strictPunctuation: false,
  },
];

export const DEFAULT_VOICE = 'conversational';
export const DEFAULT_ANSWER_FORMAT: AnswerFormat = 'natural';
export const DEFAULT_VOICE_WITH_PERSONA: PersonaVoicePolicy = 'yield';

const MAX_DESC = 300;
const MAX_INSTRUCTIONS = 8000;
const assetCache = new Map<string, string>();

function readPromptFile(name: string): string {
  let text = assetCache.get(name);
  if (text === undefined) {
    text = fs.readFileSync(path.join(assetsDir(), 'prompts', `${name}.md`), 'utf8').trim();
    assetCache.set(name, text);
  }
  return text;
}

function optionalPromptFile(name: string): string | null {
  if (!/^[\w-]+(?:\/[\w-]+)?$/.test(name)) return null;
  try {
    return readPromptFile(name);
  } catch {
    return null;
  }
}

const voicesDir = () => appPath('voices');
const voiceFileOf = (name: string) => path.join(voicesDir(), `${encodeURIComponent(name).replace(/\*/g, '%2A')}.json`);

function invalidVoice(v: Record<string, unknown>): SettingPath | undefined {
  for (const k of ['name', 'description', 'instructions']) {
    if (typeof v[k] !== 'string') return [k];
  }
  if (v.updated !== undefined && typeof v.updated !== 'number') return ['updated'];
}

export function listCustomVoices(report?: LibraryReport): CustomVoice[] {
  return listLibrary(voicesDir(), invalidVoice, report);
}

export function readCustomVoice(name: string): CustomVoice | null {
  if (!name || BUILTIN_VOICES.some((b) => b.id === name)) return null;
  return readLibrary(voiceFileOf(name), invalidVoice);
}

export interface VoicePatch {
  name?: string;
  description?: string;
  instructions?: string;
}

const voiceFields = ['description', 'instructions'] as const;

export function writeCustomVoice(name: string | null, patch: VoicePatch, basis?: SettingBasis): CustomVoice {
  const next = (patch.name ?? name ?? '').trim().slice(0, 80);
  if (!next) throw new Error('A voice needs a name.');
  if (BUILTIN_VOICES.some((b) => b.id === next.toLowerCase())) {
    throw new Error(`"${next}" is reserved for a built-in voice.`);
  }
  const file = voiceFileOf(name ?? next);
  return editLibrary<CustomVoice, CustomVoice>(file, invalidVoice, (old, save, remove) => {
    if (name && !old) {
      if (basis) throw new SettingsConflict(file);
      throw new Error(`There is no voice named "${name}".`);
    }
    const fields = voiceFields.filter((k) => typeof patch[k] === 'string');
    const changed = [...fields, ...(patch.name !== undefined ? ['name'] : [])];
    checkSettings(file, basis, old ?? undefined, changed.map((k) => [k]));
    if (!name && old) throw new Error(`There is a voice named "${next}" already.`);
    const now = Date.now();
    const v: CustomVoice = old
      ? { ...old, updated: now }
      : { name: next, description: '', instructions: '', created: now };
    if (typeof patch.description === 'string') v.description = patch.description.trim().slice(0, MAX_DESC);
    if (typeof patch.instructions === 'string') v.instructions = patch.instructions.trim().slice(0, MAX_INSTRUCTIONS);
    v.name = next;
    if (old && next !== old.name) {
      const target = voiceFileOf(next);
      if (path.resolve(target).toLowerCase() === path.resolve(file).toLowerCase() && process.platform === 'win32') {
        throw new Error(`There is a voice named "${next}" already.`);
      }
      editLibrary<CustomVoice, void>(target, invalidVoice, (there, keep) => {
        if (there) {
          if (basis) throw new SettingsConflict(target);
          throw new Error(`There is a voice named "${next}" already.`);
        }
        keep(v);
        remove();
      });
    } else {
      save(v);
    }
    return v;
  });
}

export function duplicateVoice(sourceId: string): CustomVoice {
  const builtin = BUILTIN_VOICES.find((b) => b.id === sourceId);
  const custom = builtin ? null : readCustomVoice(sourceId);
  if (!builtin && !custom) throw new Error(`There is no voice named "${sourceId}".`);
  const baseName = builtin ? builtin.name : custom!.name;
  const existing = new Set([
    ...BUILTIN_VOICES.map((b) => b.id),
    ...listCustomVoices().map((v) => v.name.toLowerCase()),
  ]);
  let next = `${baseName} Copy`;
  for (let n = 2; existing.has(next.toLowerCase()); n++) next = `${baseName} Copy ${n}`;
  const instructions = builtin
    ? builtin.asset
      ? readPromptFile(builtin.asset)
      : ''
    : custom!.instructions;
  return writeCustomVoice(null, {
    name: next.slice(0, 80),
    description: builtin ? builtin.description : custom!.description,
    instructions,
  });
}

export function deleteCustomVoice(name: string, basis?: SettingBasis): void {
  const file = voiceFileOf(name);
  editLibrary<CustomVoice, void>(file, invalidVoice, (v, _, remove) => {
    checkSettings(file, basis, v ?? undefined, [[]]);
    remove();
  });
}

export function normalizeAnswerFormat(format?: string): AnswerFormat {
  return format === 'plain' || format === 'structured' || format === 'natural' ? format : DEFAULT_ANSWER_FORMAT;
}

export function normalizePersonaVoicePolicy(policy?: string): PersonaVoicePolicy {
  return policy === 'blend' || policy === 'off' || policy === 'yield' ? policy : DEFAULT_VOICE_WITH_PERSONA;
}

function layoutAssetName(format: AnswerFormat): string {
  if (format === 'plain') return 'answer-plain';
  if (format === 'structured') return 'answer-structured';
  return 'answer-natural';
}

function resolveVoiceBody(voiceId?: string): { id: string; text: string | null; strictPunctuation: boolean } {
  const raw = voiceId?.trim() || DEFAULT_VOICE;
  if (raw === 'none') return { id: 'none', text: null, strictPunctuation: false };
  const builtin = BUILTIN_VOICES.find((b) => b.id === raw);
  if (builtin) {
    return {
      id: builtin.id,
      text: builtin.asset ? readPromptFile(builtin.asset) : null,
      strictPunctuation: builtin.strictPunctuation,
    };
  }
  const custom = readCustomVoice(raw);
  if (custom) {
    const body = custom.instructions.trim();
    return {
      id: custom.name,
      text: body ? `# Speaking Voice (${custom.name})\n${body}` : null,
      strictPunctuation: false,
    };
  }
  // Safe fallback for legacy or unknown asset names inside assets/prompts/voices/<name>.md.
  const fileVoice = optionalPromptFile(`voices/${raw}`);
  if (fileVoice) return { id: raw, text: fileVoice, strictPunctuation: raw === 'favilla' };
  const fallback = BUILTIN_VOICES[0];
  return {
    id: fallback.id,
    text: fallback.asset ? readPromptFile(fallback.asset) : null,
    strictPunctuation: fallback.strictPunctuation,
  };
}

export interface ComposeStyleOptions {
  family: string;
  voice?: string;
  answerFormat?: AnswerFormat;
  hasPersona?: boolean;
  voiceWithPersona?: PersonaVoicePolicy;
}

/**
 * Composes the writing-style instructions cleanly from orthogonal layers:
 *   1) Shared craft & breathable rhythm (`style-craft.md`)
 *   2) Chosen layout (`answer-natural.md` / `answer-structured.md` / `answer-plain.md`)
 *   3) Chosen speaking voice (`voices/<builtin>.md` or custom user voice)
 *   4) Model-family habit guard (`style-<family>.md`, skipping strict tone/punctuation suppressors when they would clash)
 *
 * When an AI persona is active:
 *   - `yield` (default): omits built-in speaking voice & conflicting punctuation/opener bans completely so the character
 *     card never fights Favilla's default colleague voice, while preserving honesty and airy multi-paragraph readability.
 *   - `off`: returns `null` so the persona owns 100% of prose expression.
 *   - `blend`: keeps the chosen voice & layout and notes that the character card leads voice and temper.
 */
export function composeAnswerStyle(opts: ComposeStyleOptions): string | null {
  const format = normalizeAnswerFormat(opts.answerFormat);
  const policy = normalizePersonaVoicePolicy(opts.voiceWithPersona);
  const hasPersona = !!opts.hasPersona;

  if (hasPersona && policy === 'off') return null;

  if (hasPersona && policy === 'yield') {
    const parts = [readPromptFile('style-persona-yield')];
    if (format === 'plain') {
      parts.push('Layout note: keep replies to short, separated paragraphs without tables or headings unless explicitly requested.');
    }
    return parts.join('\n\n');
  }

  const resolved = resolveVoiceBody(opts.voice);
  const parts: string[] = [];
  if (resolved.text) parts.push(resolved.text);
  parts.push(readPromptFile(layoutAssetName(format)));
  parts.push(readPromptFile('style-craft'));

  // Family habit guards: DeepSeek's strict punctuation/opener bans only apply to the strict `favilla` colleague voice
  // so they never sabotage conversational expression, kaomoji, or custom voices.
  const familyStyle = optionalPromptFile(`style-${opts.family}`);
  if (familyStyle && (opts.family !== 'deepseek' || resolved.strictPunctuation)) {
    parts.push(familyStyle);
  }

  return parts.join('\n\n');
}

export function voicesView(
  current: { voice?: string; answerFormat?: string; voiceWithPersona?: string },
  report?: LibraryReport,
) {
  const activeVoice = current.voice?.trim() || DEFAULT_VOICE;
  const answerFormat = normalizeAnswerFormat(current.answerFormat);
  const voiceWithPersona = normalizePersonaVoicePolicy(current.voiceWithPersona);
  const builtin: VoiceSummary[] = BUILTIN_VOICES.map((b) => ({
    id: b.id,
    name: b.name,
    builtin: true,
    description: b.description,
    instructions: b.asset ? readPromptFile(b.asset) : '',
  }));
  const custom: VoiceSummary[] = listCustomVoices(report).map((v) => ({
    id: v.name,
    name: v.name,
    builtin: false,
    description: v.description,
    instructions: v.instructions,
    created: v.created,
    updated: v.updated,
    basis: settingBasis(v, [[], ['name'], ['description'], ['instructions']]),
  }));
  return {
    dir: voicesDir(),
    active: activeVoice,
    answerFormat,
    voiceWithPersona,
    builtin,
    custom,
    previewNormal: composeAnswerStyle({
      family: 'generic',
      voice: activeVoice,
      answerFormat,
      hasPersona: false,
      voiceWithPersona,
    }),
    previewWithPersona: composeAnswerStyle({
      family: 'generic',
      voice: activeVoice,
      answerFormat,
      hasPersona: true,
      voiceWithPersona,
    }),
  };
}
