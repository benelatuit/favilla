import { settingBasis, SettingsConflict, SettingsError } from '@favilla/core/config/document';
import { LANGUAGE_NAMES, LANGUAGES, settingText } from '@favilla/core/i18n';
import type { Runtime, Session } from '@favilla/core';
import { VERSION, appPath, homePath, updateGlobalConfig, voicesView } from '@favilla/core';
import { cleanCliPath } from './path-display';
import { fmtTokens } from './format';
import { bold, paint } from './theme';
import { language, setLanguage, t } from './i18n';
import { clip, padEnd } from './text';
import { type Picker } from './views';

export interface SettingsContext {
  rt: Runtime;
  session: Session;
  width: number;
  setPicker: (picker: Picker) => void;
  notice: (level: 'info' | 'warn' | 'error', text: string) => void;
  setLang: (lang: ReturnType<typeof language>) => void;
}

export function settingsCommands({ rt, session, width, setPicker, notice, setLang }: SettingsContext) {

  async function save(opened: Runtime['globalSettings'], patch: Record<string, unknown>, reopen: () => void) {
    try {
      updateGlobalConfig(patch, [], settingBasis(opened, Object.keys(patch).map(k => k.split('.'))));
      if (!rt.reload()) return;
      if (typeof patch.language === 'string') setLang(setLanguage(patch.language));
      session.applySettings();
      if (patch.voice || patch.answerFormat) await session.reloadRules();
      reopen();
    } catch (e) {
      notice('warn', e instanceof SettingsConflict ? `${settingText(e.problem, t)} ${t('Open /settings again to load the file’s values.')}` : e instanceof SettingsError ? settingText(e.problem, t) : String(e));
    }
  }

  function rename(title: string) {
    if (!title.trim()) return notice('warn', t('Usage: /rename TITLE'));
    session.setTitle(title, false);
    notice('info', session.meta.title);
  }

  function openVoice() {
    rt.refreshSettings();
    const opened = rt.globalSettings;
    const voices = voicesView(rt.config, rt.reportLibrary);
    setPicker({
      title: t('Voice and answer format'),
      options: [
        ...(['natural', 'structured', 'plain'] as const).map(value => ({
          label: t(value === 'plain' ? 'prose' : value), detail: voices.answerFormat === value ? '✓' : t('Answer format'), value: `format:${value}`,
        })),
        ...[...voices.builtin, ...voices.custom].map(v => ({ label: v.name, detail: v.id === voices.active ? '✓' : v.description, value: `voice:${v.id}` })),
      ],
      onPick: value => save(opened, value.startsWith('voice:') ? { voice: value.slice(6) } : { answerFormat: value.slice(7) }, openVoice),
    });
  }

  function openSettings(): void {
    rt.refreshSettings();
    const cfg = rt.config;
    const opened = rt.globalSettings;
    const on = (b: boolean | undefined, dflt: boolean) => ((b ?? dflt) ? t('on') : t('off'));
    const langNames: Record<string, string> = { auto: t('follow the system'), ...LANGUAGE_NAMES };
    setPicker({
      title: t('Settings'),
      hint: t('enter changes · esc closes · the rest is in {n}', { n: homePath(appPath('config.json')) }),
      options: [
        { label: t('Voice and answer format'), detail: cfg.voice, value: 'voice' },
        { label: t('Language'), detail: langNames[cfg.language ?? 'auto'], value: 'language' },
        { label: t('Approvals for risky commands'), detail: { confirm: t('ask'), block: t('refuse'), off: t('run without asking') }[cfg.guard?.mode ?? 'confirm'], value: 'guard' },
        { label: t('Web search'), detail: on(cfg.webSearch !== false, true), value: 'webSearch' },
        { label: t('Agent browser window'), detail: cfg.browser?.visible ? t('on screen') : t('hidden'), value: 'browser' },
        { label: t('Language servers'), detail: on(cfg.languageServers, true), value: 'languageServers' },
      ],
      onPick: (key) => {
        const next: Record<string, unknown> = {};
        if (key === 'voice') return openVoice();
        if (key === 'language') {
          // Ten languages are too many to step through: they are listed, each under its own name.
          setPicker({
            title: t('Language'),
            hint: t('enter changes · esc closes · the rest is in {n}', { n: homePath(appPath('config.json')) }),
            options: ['auto', ...LANGUAGES].map((v) => ({ label: langNames[v], detail: v === (cfg.language ?? 'auto') ? '✓' : undefined, value: v })),
            onPick: (v) => save(opened, { language: v }, openSettings),
          });
          return;
        } else if (key === 'guard') {
          const order = ['confirm', 'block', 'off'] as const;
          next['guard.mode'] = order[(order.indexOf(cfg.guard?.mode ?? 'confirm') + 1) % order.length];
        } else if (key === 'webSearch') next.webSearch = cfg.webSearch === false;
        else if (key === 'browser') next['browser.visible'] = !cfg.browser?.visible;
        else if (key === 'languageServers') next.languageServers = cfg.languageServers === false;
        void save(opened, next, openSettings);
      },
    });

  }

  function statusLines(): string[] {
    const { usage, meta } = session;
    const m = session.modelInfo;
    const plans = (usage.plan?.windows ?? []).map(
      (w) => `${w.minutes === 10080 ? t('week') : w.minutes === 300 ? t('5 h') : `${Math.round(w.minutes / 60)} h`} ${Math.round(Math.max(0, 100 - w.usedPercent))}% ${t('left')}${w.resetAt ? paint('faint', ` · ${t('resets {n}', { n: new Date(w.resetAt).toLocaleString() })}`) : ''}`,
    );
    const mcp = rt.mcp.status();
    const labelCol = width < 72 ? 8 : 10;
    const row = (k: string, v: string) => `  ${paint('muted', padEnd(k, labelCol))} ${v}`;
    const hit = usage.totalInput ? Math.round((usage.cacheRead / usage.totalInput) * 100) : 0;
    return [
      `${paint('blue', '◢')} ${bold('Favilla')} ${paint('faint', VERSION)}`,
      row(t('model'), `${m.name} ${paint('faint', `${m.ref} · ${fmtTokens(m.contextWindow)}`)}`),
      ...(m.efforts.length ? [row(t('effort'), `${meta.effort}${paint('faint', `  (${m.efforts.join(' ')})`)}`)] : []),
      row(t('mode'), meta.mode === 'plan' ? t('plan') : t('default')),
      row(t('folder'), clip(cleanCliPath(meta.cwd, ''), Math.max(20, width - labelCol - 4))),
      row(t('Voice and answer format'), `${rt.config.voice ?? 'conversational'} · ${t(rt.config.answerFormat === 'plain' ? 'prose' : rt.config.answerFormat ?? 'natural')}`),
      row(t('session'), `${meta.title || t('untitled')} ${paint('faint', session.id)}`),
      ...(meta.branchOf ? [row(t('branch of'), `${meta.branchOf.title} ${paint('faint', meta.branchOf.id)}`)] : []),
      ...plans.map((p, i) => row(i === 0 ? t('limits') : '', p)),
      row(t('approvals'), { confirm: t('ask'), block: t('refuse'), off: t('run without asking') }[rt.config.guard?.mode ?? 'confirm']),
      row(t('shell'), session.shell.name),
      row('MCP', mcp.length ? mcp.map((s) => `${s.name} ${s.state === 'ready' ? paint('green', `${s.tools.length}`) : paint('red', s.state)}`).join(', ') : t('none')),
      row(t('usage'), `${usage.requests} ${t('requests')} · ${t('in {n}', { n: fmtTokens(usage.totalInput) })} (${hit}% ${t('cached')}) · ${t('out {n}', { n: fmtTokens(usage.totalOutput) })}${usage.cost ? ` · $${usage.cost.toFixed(4)}` : ''}`),
    ];
  }
  return { openSettings, statusLines, openVoice, rename };
}
