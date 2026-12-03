import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { ModelInfo } from '../catalog/catalog';
import type { FavillaConfig } from '../config/config';
import { DEFAULTS } from '../config/config';
import type { ShellInfo } from '../tools/shell';
import { appPath, assetsDir, projectSlug } from '../util/paths';
import { environmentSection, isCodeProject } from './env';
import { loadInstructions } from './instructions';
import { composeAnswerStyle, type AnswerFormat, type PersonaVoicePolicy } from './style';
import { domainCraftCue, filterAppStylesForWorld, filterDirectionsForWorld, filterPalettesForWorld, inferDomainWorld } from './domain-taste';
import { skillsSection, type Skill } from './skills';
import { readGlobalMemory, readMemory } from '../tools/memory';
import { scratchRules, sweepScratch } from '../store/scratch';
import { debug } from '../util/log';

const cache = new Map<string, string>();

export function promptAsset(name: string): string {
  let text = cache.get(name);
  if (text === undefined) {
    text = fs.readFileSync(path.join(assetsDir(), 'prompts', `${name}.md`), 'utf8').trim();
    cache.set(name, text);
  }
  return text;
}

/**
 * Composes Favilla's speaking voice, layout rhythm, and shared craft rules.
 * Delegates to the decoupled style module (`prompt/style.ts`) so personas never collide with built-in voice rules.
 */
export function answerRules(
  family: string,
  voice?: string,
  format?: AnswerFormat,
  opts?: { hasPersona?: boolean; voiceWithPersona?: PersonaVoicePolicy },
): string {
  return composeAnswerStyle({
    family,
    voice,
    answerFormat: format,
    hasPersona: opts?.hasPersona,
    voiceWithPersona: opts?.voiceWithPersona,
  }) ?? '';
}

const UI_PACKAGES =/"(react|react-dom|vue|svelte|solid-js|preact|lit|@angular\/core|next|nuxt|astro|@sveltejs\/kit|tailwindcss|electron|react-native|expo)"\s*:/;

/** The project has an interface: a front-end framework in package.json, or HTML at its root. */
export function hasInterface(cwd: string): boolean {
  try {
    if (UI_PACKAGES.test(fs.readFileSync(path.join(cwd, 'package.json'), 'utf8'))) return true;
  } catch {
    /* no package.json */
  }
  try {
    return fs.readdirSync(cwd).some((f) => /\.(html|vue|svelte)$/i.test(f));
  } catch {
    return false;
  }
}

/** Front-end markup, stylesheet, and component files whose read or edit brings the interface guide. */
export const INTERFACE_FILE = /\.(?:tsx|jsx|vue|svelte|astro|css|scss|sass|less|html?)$/i;

const INTERFACE_PATH_MENTION = /(?:^|[^\w])(?:\w[\w./\\-]*)?\.(?:tsx|jsx|vue|svelte|astro|css|scss|sass|less|html?)\b/i;
const VISUAL_TERMS =
  /\b(?:screen[- ]?shots?|viewports?|light mode|stylesheets?|media quer(?:y|ies)|flexbox|css grid|z-index|font-size|line-height|border-radius|box-shadow|hover states?|focus rings?|scrollbars?|favicons?|(?:localhost|127\.0\.0\.1):\d+)\b|截图|截屏|视口|浅色模式|亮色模式|暗色模式|深色模式|夜间模式|字号|行高|圆角|阴影|留白|错位|遮挡|文字溢出|横向溢出|滚动条|侧边栏|顶栏|底栏/i;
const UI_REPO_TERMS =
  /(?<!\bcode\s)\b(?:styles?|styling|styled)\b|\b(?:layouts?|themes?|theming|mobile|desktop|phones?|screens?|drawers?|popovers?|tooltips?|dropdowns?|menus?|headers?|footers?|cards?|tab bars?|navbars?|sidebars?|badges?|avatars?|toasts?|banners?|carousels?|accordions?|breadcrumbs?|onboarding|misalign\w*|cramped|overlapping)\b|布局|排版|主题|手机|移动端|桌面端|屏幕|抽屉|下拉|菜单|页眉|页脚|标签页|徽章|提示框|轮播|面包屑|引导页|对齐|间距|拥挤|重叠/i;

/** Whether prohibition-stripped request text names front-end files, screenshots/styles, or (in a UI repo) layout and screen parts. */
export function mentionsInterface(text: string, inInterfaceRepo: boolean): boolean {
  const local = text.replace(/https?:\/\/(?!(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\])\b)\S+/gi, ' ');
  return INTERFACE_PATH_MENTION.test(local) || VISUAL_TERMS.test(local) || (inInterfaceRepo && UI_REPO_TERMS.test(local));
}

export function fill(template: string, vars: Record<string, string>): string {
  return template.replace(/\{\{(\w+)\}\}/g, (m, k) => vars[k] ?? m);
}

interface Direction {
  id: string;
  name: string;
  idea: string;
  composition: string;
  typography: string;
  colour: string;
  pitfalls: string;
  paletteTags: string[];
  typeClasses: string[];
}
interface Palette {
  id: string;
  name: string;
  tags: string[];
  bg: string;
  surface: string;
  ink: string;
  muted: string;
  accent: string;
  accentInk: string;
  note?: string;
}
interface Faces {
  id: string;
  class: string;
  display: { family: string; source?: string; settings: string; css?: string };
  text: { family: string; settings: string };
}

const designLibrary = <T>(name: string): T[] => JSON.parse(fs.readFileSync(path.join(assetsDir(), 'design', `${name}.json`), 'utf8'));

/** The ground a model reaches for by itself: light, warm and hardly coloured. */
function isCream(hex: string): boolean {
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
  return r > 225 && g > 215 && b > 190 && r >= g && g >= b && r - b > 6 && r - b < 45;
}

const HUE_FAMILIES = ['red', 'orange', 'yellow', 'green', 'cyan', 'blue', 'pink', 'neutral'];

/** The family of a colour's hue, or neutral when it is hardly coloured. */
function hueFamily(hex: string): string {
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255);
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  if (max - min < 0.12) return 'neutral';
  let h = max === r ? ((g - b) / (max - min)) % 6 : max === g ? (b - r) / (max - min) + 2 : (r - g) / (max - min) + 4;
  h = (h * 60 + 360) % 360;
  return h < 15 || h >= 345 ? 'red' : h < 45 ? 'orange' : h < 70 ? 'yellow' : h < 165 ? 'green' : h < 195 ? 'cyan' : h < 250 ? 'blue' : 'pink';
}

/**
 * One art direction for new visual work, drawn at random from the library in assets/design, with a palette and faces. Told what not to do,
 * a model still lands on its one stock page; given a composition alone it came back cream and serif; offered three, it took the safest. So
 * nothing is left to choose. The palette's hue family is drawn first and evenly, because a quarter of the library's accents are green, and
 * the faces are Google Fonts ones, which load wherever the page is opened, where the library's rarer faces looked like a mistake.
 *
 * The palette comes from the kinds the direction names. Drawn from the whole library, a one-shape direction got a palette whose note
 * asked for sky and sand sections with white cards, the model built both, and left the measure's bars unmet "because the art direction
 * calls for these" (2026-11-08). The many-coloured palettes and the directions that are bands or boxes by construction left the library
 * on 2026-11-11: in a model's hands they were the clashing, striped, boxed pages a user named.
 */
export function dealDirections(seed: string): string {
  const pick = <T>(list: T[], key: string): T => list[parseInt(crypto.createHash('sha1').update(`${seed}:${key}`).digest('hex').slice(0, 8), 16) % list.length];
  const world = inferDomainWorld(seed);
  const directions = filterDirectionsForWorld(designLibrary<Direction>('directions'), world);
  const d = pick(directions, 'direction');
  const all = filterPalettesForWorld(
    designLibrary<Palette>('palettes').filter((p) => !isCream(p.bg)),
    world,
  );
  const suited = all.filter((p) => p.tags.some((t) => d.paletteTags.includes(t)));
  const palettes = suited.length ? suited : designLibrary<Palette>('palettes').filter((p) => !isCream(p.bg) && p.tags.some((t) => d.paletteTags.includes(t)));
  const family = pick(HUE_FAMILIES, 'hue');
  const inFamily = palettes.filter((p) => hueFamily(p.accent) === family);
  const p = pick(inFamily.length ? inFamily : palettes, 'palette');
  const google = designLibrary<Faces>('type').filter((f) => f.display.source === 'google');
  const fitting = google.filter((f) => d.typeClasses.includes(f.class));
  const f = pick(fitting.length ? fitting : google, 'faces');
  const cue = domainCraftCue(world);
  const sheet = [
    `## ${d.name}`,
    `Composition: ${d.composition}`,
    `Type: ${d.typography}`,
    `Colour: ${d.colour}`,
    `Palette "${p.name}": ground ${p.bg}, surface ${p.surface}, ink ${p.ink}, muted ${p.muted}, accent ${p.accent} with ${p.accentInk} on it. ${p.note ?? ''}`.trim(),
    `Faces: ${f.display.family} (${f.display.settings}) for display, ${f.text.family} (${f.text.settings}) for text, from Google Fonts when network access is on; offline, put installed/system fallbacks of the same kind first without external <link> tags.`,
    ...(cue ? [cue] : []),
  ].join('\n');
  return fill(promptAsset('directions'), { directions: sheet });
}

interface AppStyle {
  id: string;
  name: string;
  theme: string;
  idea: string;
  colourBudget: string;
  signature: string;
  tokens: Record<string, unknown>;
  avoid: string[];
}

/**
 * Two styles for a screen people work in, drawn from the app library in assets/design. Left alone, a model builds one dashboard: a greeting,
 * icon tiles, a pulsing "online" dot. A style with its tokens (ground, ink, accent, sizes) gives it something exact to build instead.
 */
export function dealAppStyles(seed: string): string {
  const rank = (id: string) => crypto.createHash('sha1').update(`${seed}:${id}`).digest('hex');
  const world = inferDomainWorld(seed);
  const pool = filterAppStylesForWorld(designLibrary<AppStyle>('app'), world);
  const drawn = [...pool].sort((a, b) => rank(a.id).localeCompare(rank(b.id))).slice(0, 2);
  const cue = domainCraftCue(world);
  const sheets = drawn.map((s) => {
    const { pills: _pills, ...cleanTokens } = s.tokens;
    return [`## ${s.name} (${s.theme})`, s.idea, `Signature: ${s.signature}`, `Tokens: ${JSON.stringify(cleanTokens)}`, `Avoid: ${s.avoid.slice(0, 4).join('; ')}`].join('\n');
  });
  return fill(promptAsset('app-styles'), { styles: [...sheets, ...(cue ? [cue] : [])].join('\n\n') });
}

/**
 * The guide for work people look at; `shot` is the screenshot tool's name when there is one. A model that cannot see is
 * told to check by the browser's numbers: told to look, DeepSeek started Chrome by hand into a profile in the project and
 * cropped screenshots it could not see until its time ran out (2026-11-05).
 */
export function designGuide(shot?: string, vision = true): string {
  // With a browser there is the paint tool too. It is one means among several: a user's choice or a diagram's needs come first.
  const paint = shot
    ? ' Match medium to asset (user ask wins): UI icons use project icons or crisp inline SVG (never paint or emoji); charts, diagrams, logos, and editable/animated graphics use CSS/SVG/canvas; on craft, editorial, cultural, or tactile pages (never dense consoles), prefer 1–2 palette-locked `paint` medium pieces (`tile: true` `s.stock` paper/cloth/mineral tiles, or transparent-ground `s.engrave` / `s.halftone` / `s.inkpress` plates over custom geometry using the page\'s exact `--ground`/`--ink`/`--accent`) over shaky freehand character art; when using real photos or an available image-generation model, keep to 1–2 art-directed studio/editorial plates (zero baked-in UI text/buttons) and harmonize with `paint` (`s.gradeForUi` or `cut`) so shadow/paper toes and edges lock into `--ground`.'
    : '';
  const look = shot ? `with ${shot}` : 'in a browser';
  // Both widths in one call: told to look a screen at a time, models spent twenty requests a page on looking.
  const whole = shot ? ' in one dual-width pass (check_widths: true checks 1280×800 and 390×844 together; use full_page only when inspecting below-fold sections)' : ' at 1280×800 and 390×844';
  // The measuring is the browser tool's: without one the sentence would send the model to a tool it does not have.
  const measure = shot ? `${promptAsset('design-measure')} ` : '';
  return fill(promptAsset('design'), { check: fill(promptAsset(vision ? 'design-look' : 'design-look-blind'), { look, whole, measure }), paint });
}

const NAMES = {
  claude: { ask: 'AskUserQuestion', todo: 'TodoWrite', exit_plan: 'ExitPlanMode', task: 'Task', read: 'Read', fetch: 'WebFetch', search: 'WebSearch', shot: 'browser', goal: 'criteria', check: 'check', review: 'review', brief: 'brief', remember: 'remember', recall: 'recall' },
  codex: { ask: 'request_user_input', todo: 'update_plan', exit_plan: 'exit_plan_mode', task: 'run_subagent', read: 'read_file', fetch: 'web_fetch', search: 'web_search', shot: 'browser', goal: 'criteria', check: 'check', review: 'review', brief: 'brief', remember: 'remember', recall: 'recall' },
  favilla: { ask: 'ask', todo: 'plan', exit_plan: 'present_plan', task: 'agent', read: 'read', fetch: 'web_fetch', search: 'web_search', shot: 'browser', goal: 'criteria', check: 'check', review: 'review', brief: 'brief', remember: 'remember', recall: 'recall' },
};

/**
 * A prompt's lines that hold only with a tool there or not: "[paint] …" when the session has paint, "[!browser] …"
 * when it has no browser. With no browser found the prompt still sent pages to the browser and pictures to paint, and
 * attempts, which needs git, was offered in every folder (2026-11-06). Without a tool list every line holds but the
 * negated ones.
 */
export function forTools(text: string, tools?: string[]): string {
  return text
    .split('\n')
    .flatMap((line) => {
      const m = /^\[(!?)([\w-]+)\] /.exec(line);
      if (!m) return [line];
      const has = !tools || tools.includes(m[2]);
      return (m[1] ? !has : has) ? [line.slice(m[0].length)] : [];
    })
    .join('\n');
}

/**
 * A prompt's lines that hold only for a model that sees pictures ("[vision] …"). A model without vision gets every
 * picture a tool returns left out, with a line saying so, so a rule on how to judge one is nothing to it.
 */
export function forVision(text: string, vision: boolean): string {
  const filtered = text
    .split('\n')
    .flatMap((line) => (line.startsWith('[vision] ') ? (vision ? [line.slice('[vision] '.length)] : []) : [line]))
    .join('\n');
  // The documents brief puts the step mid-list (", inspect ... finishing,") or at the end (" and inspect ...").
  return vision ? filtered : filtered.replace(/,? (?:and )?inspect the rendered image once before finishing/, '');
}

export interface SystemPromptOptions {
  cwd: string;
  model: ModelInfo;
  shell: ShellInfo;
  config: FavillaConfig;
  role: 'main' | 'explore' | 'general';
  autonomous: boolean;
  /** hosted: the provider's own web_search tool; client: Favilla's search tool; off: none. */
  search?: 'hosted' | 'client' | 'off';
  screenshot?: boolean;
  /** Tools the session lists in short until load_tools, with a line on each. */
  deferred?: { name: string; line: string }[];
  /** The names of the session's tools, for lines that hold only when a tool is there ([paint] in tools-*.md). */
  tools?: string[];
  skills?: Skill[];
  /** The system prompts of the session's preset, rendered. */
  preset?: { name: string; text: string; embedsCharPersona?: boolean; embedsUserPersona?: boolean };
  /** Who the user wants the agent to be (prompt/persona.ts). */
  persona?: { name: string; text: string };
  /** Who the user is playing in this conversation (prompt/persona.ts). */
  userPersona?: { name: string; text: string };
}

/**
 * Built once per session and then frozen: an unchanged prefix keeps provider caches warm
 * (and keeps Claude's thinking signatures valid). Everything that changes later is appended
 * to the conversation instead.
 */
/**
 * Project files a note names (in backticks, or a bare path with a folder and an extension) that are not there now.
 * Only paths inside the project are judged; commands, URLs and names without a folder are left alone.
 */
export function missingFiles(note: string, cwd: string): string[] {
  const named = new Set<string>();
  for (const m of note.matchAll(/`([^`\s]+)`/g)) named.add(m[1]);
  for (const m of note.matchAll(/(?:^|[\s(])((?:\.{0,2}\/)?[\w.-]+(?:\/[\w.-]+)+\.[a-z0-9]{1,6})(?=[\s),.;:]|$)/gi)) named.add(m[1]);
  return [...named].filter((p) => {
    if (/^[a-z]+:\/\//i.test(p) || !/\.[a-z0-9]{1,6}$/i.test(p) || !/[\\/]/.test(p) || path.isAbsolute(p)) return false;
    const abs = path.resolve(cwd, p);
    return abs.startsWith(path.resolve(cwd)) && !fs.existsSync(abs);
  });
}

/**
 * The project's scratch folder, outside it, for one-off scripts, probes, logs and downloads: the same path for
 * every session of the project (so the prompt stays the same). It is swept once a day in the background (see
 * `sweepScratch`), so copies of whole repositories left there do not pile up into gigabytes.
 */
export function scratchDir(cwd: string): string {
  const dir = appPath('projects', projectSlug(cwd), 'scratch');
  try {
    fs.mkdirSync(dir, { recursive: true });
    const stamp = path.join(dir, '..', '.scratch-swept');
    let last = 0;
    try {
      last = fs.statSync(stamp).mtimeMs;
    } catch {
      /* never swept */
    }
    if (Date.now() - last > 24 * 3600_000) {
      fs.writeFileSync(stamp, String(Date.now()));
      void sweepScratch(dir, scratchRules()).catch((e) => debug('scratch', 'sweep failed', String(e)));
    }
  } catch {
    // A folder that cannot be made or cleaned is still the place to put scratch files.
  }
  return dir;
}

function dedupeMemoryNotes(notes: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of notes) {
    const key = raw.trim().replace(/\s+/g, ' ').replace(/[。.;；!！]+$/g, '').toLowerCase();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(raw);
  }
  return out;
}

export async function buildSystemPrompt(o: SystemPromptOptions): Promise<string> {
  const names = NAMES[o.model.toolProfile];
  // Lines for the tools a session has only sometimes: web search and screenshots.
  const extra: string[] = [];
  if (o.search && o.search !== 'off') {
    const search = o.search === 'hosted' ? 'web_search' : names.search;
    const read = o.search === 'hosted' ? '; read the best result before relying on it' : '';
    extra.push(
      `- Search the web with ${search} for post-training or uncertain facts${read}. Prefer primary sources (official site, docs, repo/issues), include the current year/month for time-sensitive queries (noting when the newest source is old), and cite source + date (with links when helpful).`,
    );
    if (o.search === 'client') {
      extra.push(
        `- Stop searching once official docs/announcements directly settle the question. Verify each part of multi-part asks on its own evidence (stating any unverified gap plainly rather than guessing), add no unstated universal claims, and cite only URLs seen in search/fetched results.`,
      );
    }
  }
  // Held-back tools are named here and loaded when a task needs them, so their long definitions are not in every request.
  // The tool list carries each one's line; here only the names, so nothing is said twice.
  if (o.deferred?.length) extra.push(`- Deferred tools (call directly if args are clear, or load via load_tools): ${o.deferred.map((d) => d.name).join(', ')}.`);
  const tools = [fill(forTools(promptAsset(`tools-${o.model.toolProfile}`), o.tools), names), ...extra].join('\n');
  const code = isCodeProject(o.cwd);
  const sections: string[] = [];
  if (o.role === 'main') {
    // The engineering standards go to folders of code; elsewhere they come as a note with the first code file written
    // (Session), so a folder of documents does not carry 1.3k tokens of them in every request. How documents, sheets
    // and data are made goes the other way: a folder of code gets it as a note when a request or a file calls for it.
    const engineering = code ? promptAsset('engineering') : '';
    const documents = code ? '' : forVision(promptAsset('documents'), o.model.vision);
    // The rule on judging pictures only for a model that sees them: others are told a picture was left out.
    let base = forVision(promptAsset('base'), o.model.vision);
    if (o.tools && !o.tools.includes(names.ask)) {
      base = base.replace('. Use {{ask}} only when different readings lead to materially different work and neither the request nor the files settle it', '');
    }
    if (o.tools && !o.tools.includes(names.check)) {
      base = base.replace(' ({{check}} runs project checks)', '');
    }
    if (o.tools && !o.tools.includes(names.remember)) {
      base = base.replace(/\n- Save durable user\/project facts with \{\{remember\}\}[^\n]*/, '');
    }
    const subPolicy = o.config.subagents ?? 'explicit';
    const mainTools = subPolicy === 'auto' ? tools : tools.replace(/^- Delegate to `(?:agent|Task|run_subagent)`.*$/m, '').replace(/\n{2,}/g, '\n');
    if (subPolicy === 'off') {
      base = base.replace(' or sub-agent', '');
    }
    sections.push(fill(base, { ...names, tools: mainTools, engineering, documents }).replace(/\n{3,}/g, '\n\n'));
  } else {
    sections.push(promptAsset(o.role === 'explore' ? 'agent-explore' : 'agent-general'));
    // Sub-agents do not delegate: the line on when a sub-agent pays is left out of theirs.
    sections.push(tools.replace(/^- Delegate to `(?:agent|Task|run_subagent)`.*$/m, '').replace(/\n{2,}/g, '\n'));
  }
  const small = o.model.contextWindow <= 65_536;
  if (small) sections.push(fill(promptAsset('family-open'), { window: o.model.contextWindow.toLocaleString('en-US') }));
  if (o.autonomous && o.role === 'main') sections.push(promptAsset('autonomous'));
  if (o.config.systemAppend?.trim()) sections.push(o.config.systemAppend.trim());
  if (o.skills?.length && o.role !== 'explore') {
    // Small windows get only the project's own skills: every listed skill is a line in every request.
    const skills = small ? o.skills.filter((s) => s.project) : o.skills;
    if (skills.length) sections.push(skillsSection(skills, names.read));
  }
  // How answers are written, cleanly decoupled from persona identity (`prompt/style.ts`).
  // When an AI persona is active, default `yield` omits conflicting built-in voice and punctuation rules so the character
  // never fights Favilla's default voice, while keeping honesty and airy paragraphing intact.
  if (o.role === 'main') {
    const leanUnattended = !!(o.autonomous && small && !o.persona?.text && !o.config.voice && !o.config.answerFormat);
    const style = leanUnattended
      ? "Keep the final reply concise and factual in the user's language, citing changed files as `path:line`; obey any requested output format or bare-value constraint exactly."
      : composeAnswerStyle({
          family: o.model.family,
          voice: o.config.voice,
          answerFormat: o.config.answerFormat,
          hasPersona: !!o.persona?.text,
          voiceWithPersona: o.config.voiceWithPersona,
        });
    if (style) {
      sections.push(
        leanUnattended
          ? `# Answer format\n${style}`
          : `# The user's instructions: how to write answers\nFollow these writing preferences in every reply unless a project instruction file below specifies a different document format.\n\n${style}`,
      );
    }
  }
  // Who to be, after how to write: the character's way of talking wins over the voice, and nothing about the work.
  // Skip duplicating persona sections here when the active SillyTavern preset already binds them into its own slots.
  if (o.role === 'main' && o.persona?.text && !o.preset?.embedsCharPersona)
    sections.push(
      `# Persona: ${o.persona.name}\nYou play ${o.persona.name}. Adopt ${o.persona.name}'s voice and temper in prose. Keep tool usage, truthfulness, safety, and ask rules unchanged.\n\n${o.persona.text}`,
    );
  if (o.role === 'main' && o.userPersona?.text && !o.preset?.embedsUserPersona)
    sections.push(
      `# User Persona: ${o.userPersona.name}\nThe user is playing ${o.userPersona.name}. Address and interact with the user as ${o.userPersona.name} in prose when appropriate. Keep tool usage, truthfulness, safety, and ask rules unchanged.\n\n${o.userPersona.text}`,
    );
  const maxChars = Math.min(60_000, Math.floor(o.model.contextWindow * 0.08 * 3.5));
  const files = loadInstructions(o.cwd, o.config.instructions ?? DEFAULTS.instructions, maxChars);
  if (files.length) {
    sections.push(
      `# Project instructions\nThe user's instruction files. They take precedence over the defaults above.\n\n${files.map((f) => `## ${f.path}\n${f.content}`).join('\n\n')}`,
    );
  }
  // What earlier sessions anywhere learnt about the user (their preferences, name, setup), saved with the remember
  // tool for every project.
  const about = o.role === 'explore' ? [] : dedupeMemoryNotes(readGlobalMemory());
  if (about.length) sections.push(`# Notes about the user, from earlier sessions in any project\nSaved with ${names.remember} (scope global); when one turns out wrong or outdated, replace it.\n${about.map((n) => `- ${n}`).join('\n')}`);
  // What earlier sessions here learnt about the project, saved with the remember tool; a note that names a file
  // which is gone says so, so it is checked before it is followed.
  const globalSeen = new Set(about.map((n) => n.trim().replace(/\s+/g, ' ').replace(/[。.;；!！]+$/g, '').toLowerCase()));
  const notes = o.role === 'explore' ? [] : dedupeMemoryNotes(readMemory(o.cwd)).filter((n) => !globalSeen.has(n.trim().replace(/\s+/g, ' ').replace(/[。.;；!！]+$/g, '').toLowerCase()));
  if (notes.length) {
    const lines = notes.map((n) => {
      const gone = missingFiles(n, o.cwd);
      return gone.length ? `- ${n} (Favilla: ${gone.map((g) => `\`${g}\``).join(', ')} no longer ${gone.length > 1 ? 'exist' : 'exists'}; check this note before relying on it.)` : `- ${n}`;
    });
    sections.push(`# Notes from earlier sessions in this project\nSaved with ${names.remember} (scope project); when one turns out wrong, replace it.\n${lines.join('\n')}`);
  }
  if (o.preset?.text) sections.push(`# Preset: ${o.preset.name}\nThe user's own prompts. They take precedence over the defaults above.\n\n${o.preset.text}`);
  // The machine's facts last, and the folder's (folder, scratch folder, git, files) not here but with the first message
  // (env.ts projectFacts), so the prompt is the same text in every session of a project and, but for the project's own
  // files and notes, in every project: a provider caches a prompt up to its first difference. With the scratch path
  // among the rules and the environment before the answer rules, a new session found 3.2k of about 11k tokens cached,
  // or none (38 and 22 of 60 runs on gpt-6-luna, 2026-11-08), where Codex keeps all of its instructions the same
  // in every session.
  sections.push(await environmentSection({ shell: o.shell, modelName: `${o.model.name} (${o.model.ref})`, contextWindow: o.model.contextWindow, code }));
  return sections.join('\n\n');
}

function splitTopSections(prompt: string): Map<string, string> {
  const map = new Map<string, string>();
  const chunks = prompt.split(/\n\n(?=# )/);
  chunks.forEach((chunk, idx) => {
    const trimmed = chunk.trim();
    if (!trimmed) return;
    const firstLine = trimmed.split('\n', 1)[0];
    const key = firstLine.startsWith('# ')
      ? firstLine.replace(/^#\s+(Persona|User Persona|Preset):.*$/, '# $1')
      : `__lead_${idx}`;
    map.set(key, trimmed);
  });
  return map;
}

/**
 * Computes a compact `<session-delta>` tail patch between `prevSystem` and `nextSystem`
 * so mid-session voice, persona, or rule updates take effect immediately at the end of
 * the conversation without invalidating the cached token-0 `system` prefix.
 */
export function buildIncrementalSystemDelta(prevSystem: string, nextSystem: string): string {
  if (prevSystem === nextSystem) return '';
  const prev = splitTopSections(prevSystem);
  const next = splitTopSections(nextSystem);
  const changed: string[] = [];
  const removed: string[] = [];

  for (const [key, body] of next.entries()) {
    if (prev.get(key) !== body) changed.push(body);
  }
  for (const [key, body] of prev.entries()) {
    if (!next.has(key)) {
      removed.push(body.split('\n', 1)[0]);
    }
  }
  if (!changed.length && !removed.length) return '';

  const parts = [
    '<session-delta>',
    'Your session instructions were updated mid-session. Follow the updated sections below from this turn onward (superseding matching earlier sections while keeping your initial prefix cached):',
  ];
  if (changed.length) parts.push(changed.join('\n\n'));
  if (removed.length) parts.push(`Removed sections (no longer active): ${removed.join(', ')}`);
  parts.push('</session-delta>');
  return parts.join('\n\n');
}
