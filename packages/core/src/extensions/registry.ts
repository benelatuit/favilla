import type { FavillaConfig } from '../config/config';
import type { ToolBinding } from '../tools/types';
import { installedExtensions } from './installed';
import { settingOf, type CallPrepareFacts, type CallPreparePatch, type Extension, type ExtensionSetting, type MessageFacts } from './types';

const loaded: Extension[] = [];
let loading: Promise<readonly Extension[]> | null = null;

/** Loads the extensions once, before the first session builds its tools; later calls wait for the same load. */
export function loadExtensions(): Promise<readonly Extension[]> {
  loading ??= installedExtensions().then((list) => {
    const excluded = new Set((process.env.FAVILLA_EXCLUDE_EXTENSIONS ?? '').split(',').map(s => s.trim()));
    if (!excluded.has('*') && !excluded.has('all')) for (const e of list) if (!excluded.has(e.name)) registerExtension(e);
    return loaded;
  });
  return loading;
}

/** An extension made in code (a test's own); one of the same name replaces the one before. */
export function registerExtension(e: Extension): void {
  const at = loaded.findIndex((x) => x.name === e.name);
  if (at >= 0) loaded[at] = e;
  else loaded.push(e);
}

/** Removes a registered extension by name (used by tests). */
export function unregisterExtension(name: string): void {
  const at = loaded.findIndex((x) => x.name === name);
  if (at >= 0) loaded.splice(at, 1);
}

export function extensions(): readonly Extension[] {
  return loaded;
}

/** The main agent's tools with the extensions' put in: each after the tool it names, or at the end. */
export function withExtensionTools(tools: ToolBinding[]): ToolBinding[] {
  const out = [...tools];
  for (const e of loaded)
    for (const t of e.tools ?? []) {
      if (out.some((b) => b.spec.name === t.binding.spec.name)) continue;
      const after = t.after ? out.findIndex((b) => b.spec.name === t.after) : -1;
      out.splice(after >= 0 ? after + 1 : out.length, 0, t.binding);
    }
  return out;
}

/** Whether an extension's tool of this name is listed in short until it is needed. */
export function deferredByExtension(name: string): boolean {
  return loaded.some((e) => e.tools?.some((t) => t.deferred && t.binding.spec.name === name));
}

/** What the extensions make of a message to the main agent: the tools to load with it and the notes to send. */
export function extensionMessage(m: MessageFacts): { load: string[]; notes: string[] } {
  const load: string[] = [];
  const notes: string[] = [];
  for (const e of loaded) {
    const r = e.onMessage?.(m);
    if (r?.load) load.push(...r.load);
    if (r?.notes) notes.push(...r.notes);
  }
  return { load, notes };
}

/** The extensions' settings with their values, and their words, for the settings page and the cards. */
export function extensionInfo(config: FavillaConfig): { name: string; title?: string; note?: string; settings: (ExtensionSetting & { current: string })[]; strings: Record<string, Record<string, string>> }[] {
  return loaded.map((e) => ({
    name: e.name,
    ...(e.title ? { title: e.title } : {}),
    ...(e.note ? { note: e.note } : {}),
    settings: (e.settings ?? []).map((s) => {
      const v = settingOf(config, s.key);
      return { ...s, current: v === undefined || v === null ? s.value : String(v) };
    }),
    strings: e.strings ?? {},
  }));
}

/** The config keys the extensions' settings keep, which the settings page may write. */
export function extensionSettingKeys(): string[] {
  return loaded.flatMap((e) => (e.settings ?? []).map((s) => s.key));
}

/** A setting's value as the config should keep it. */
export function extensionSettingValue(key: string, value: unknown): unknown {
  const s = loaded.flatMap((e) => e.settings ?? []).find((x) => x.key === key);
  if (!s || value === undefined || value === null || value === '') return undefined;
  return s.number ? Number(value) : String(value);
}

/** Applies installed extensions' outbound request hooks in registration order without mutating stored messages. */
export function extensionPrepareCall(facts: CallPrepareFacts): CallPreparePatch {
  let system = facts.system;
  let messages = facts.messages;
  let turnStartDelta = 0;
  let maxOutputTokens = facts.maxOutputTokens;
  let options = facts.options;
  let touched = false;
  for (const e of loaded) {
    if (!e.prepareCall) continue;
    const patch = e.prepareCall({ ...facts, system, messages, maxOutputTokens, options });
    if (!patch) continue;
    touched = true;
    if (patch.system !== undefined) system = patch.system;
    if (patch.messages !== undefined) messages = patch.messages;
    if (patch.turnStartDelta) turnStartDelta += patch.turnStartDelta;
    if (patch.maxOutputTokens !== undefined) maxOutputTokens = patch.maxOutputTokens;
    if (patch.options !== undefined) {
      options = {
        ...options,
        ...patch.options,
        ...(patch.options.extraBody !== undefined
          ? { extraBody: patch.options.extraBody }
          : options?.extraBody
            ? { extraBody: options.extraBody }
            : {}),
      };
    }
  }
  return touched ? { system, messages, ...(turnStartDelta ? { turnStartDelta } : {}), maxOutputTokens, options } : {};
}

/** An extension's word in a language, for front ends that do not hold it themselves. */
export function extensionString(lang: string, key: string): string | undefined {
  const base = lang.includes('-') ? lang.split('-')[0] : undefined;
  for (const e of loaded) {
    const s = e.strings?.[lang]?.[key] ?? (base ? e.strings?.[base]?.[key] : undefined);
    if (s !== undefined) return s;
  }
  return undefined;
}
