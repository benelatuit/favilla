import { HttpError, readBody, scratch, windowOverrides, visionOverrides, send } from './http-protocol';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { DEFAULTS, globalConfigPath, updateGlobalConfig, type ApiKind, type FavillaConfig } from '../config/config';
import { DEFAULT_THEME } from '../config/theme';
import { checkSettings, settingAt, settingBasis, SettingsConflict, type SettingBasis, type SettingPath } from '../config/document';
import { editSetting, settingChanges } from '../config/edit';
import { addressView, keepProxyPassword, keepSavedAddress, redactSecrets } from '../net/address';
import { rulesView, writeRule, type RuleKind } from '../config/rules';
import { deletePersona, duplicatePersona, exportPersonaCard, importPersona, personaAvatar, personasView, setFolderChoice as setPersonaFolderChoice, setFolderUserChoice as setUserPersonaFolderChoice, setGlobalChoice as setPersonaGlobalChoice, setGlobalUserChoice as setUserPersonaGlobalChoice, writePersona } from '../prompt/persona';
import { DEFAULT_VOICE, deleteCustomVoice, duplicateVoice, normalizeAnswerFormat, normalizePersonaVoicePolicy, voicesView, writeCustomVoice } from '../prompt/style';
import { copyPreset, deletePreset, importPreset, moveToLibrary, presetsView, setGlobalChoice, setWorkspaceChoice, updatePreset, type PresetScope, type WorkspaceChoice } from '../prompt/preset';
import { readUiState, writeUiState } from '../config/ui-state';
import { changeMailAccount, checkMailAccount, usableMailAccounts, presetFor, PRESETS, type MailAccountSettings, type MailServer, type MailSettings } from '../mail/accounts';
import { envProxy } from '../net/http';
import { isBuiltinProvider } from '../catalog/catalog';
import { keyView, providerState, TroubleBook } from './provider-state';
import { authPath, readAuthFile, updateAuthFile } from '../auth/store';
import { detectShell } from '../tools/shell';
import { dirExists } from '../util/paths';
import { findBrowser } from '../tools/browser';
import { mcpConfigFrom, mcpConfigsIn, type McpServerConfig } from '../mcp/hub';
import { extensionInfo, extensionSettingKeys, extensionSettingValue, loadExtensions } from '../extensions/registry';
import pkg from '../../package.json';

import type { ServerOptions } from './server';

export const configResources = new Set(['mcp', 'info', 'config', 'mail', 'providers', 'ui-state', 'rules', 'presets', 'personas', 'voices']);

export function configRoutes(opts: ServerOptions, trouble: TroubleBook, broadcast: (event: unknown) => void,
  checkDiscovery: () => void, publishDiscovery: () => void, keysReady: () => Promise<unknown> | undefined) {
  const rt = opts.runtime;
  /**
   * The window's state as it was left; with nothing saved yet (a first start, or an update from a version that
   * kept it only in the page), the folders of the most recent sessions stand in for the recent folders, so the
   * sessions show up again where they were.
   */
  const uiState = async () => {
    const ui = readUiState();
    if (ui.recent?.length) return ui;
    await keysReady();
    const recent: string[] = [];
    for (const m of rt.store.list({ limit: 300 })) {
      if (m.parentId || !m.cwd || recent.some((r) => r.toLowerCase() === m.cwd.toLowerCase()) || !dirExists(m.cwd) || scratch(m.cwd)) continue;
      recent.push(m.cwd);
      if (recent.length >= 8) break;
    }
    return recent.length ? { ...ui, folder: ui.folder ?? recent[0], recent } : ui;
  };

  const configFields = ['model', 'effort', 'language', 'theme', 'proxy', 'smallModel', 'subagents', 'subagentModel', 'shadowTests.model', 'guard.mode', 'voice', 'answerFormat', 'voiceWithPersona', 'maxSteps', 'bashTimeoutMs', 'webSearch', 'skills', 'browserPath', 'shell', 'tools', 'context.compactAt', 'computer', 'browser.visible', 'browser.keepLogins', 'browser.use', 'desktop.hardwareAcceleration', 'storage.encrypt', 'updates.check'];
  const providerFields = ['baseUrl', 'proxy', 'enabled', 'credentials', 'keyFile', 'slots', 'hideModels'];
  const providerBasis = (id: string, models: string[], credentials: unknown) => {
    const p = ['providers', id];
    return {
      ...settingBasis(rt.globalSettings, [p, ...providerFields.map((k) => [...p, k]), ...models.flatMap((m) => {
        const at = [...p, 'models', m];
        return [at, [...at, 'contextWindow'], [...at, 'vision']];
      })]),
      ...settingBasis(credentials, [['keys', id]]),
    };
  };
  const mcpBasis = (name: string) => {
    const p = ['mcpServers', name];
    const raw = settingAt(rt.globalSettings, p);
    return settingBasis(rt.globalSettings, [p, ...['url', 'command', 'args', 'cwd', 'enabled'].map((k) => [...p, k]), ...['headers', 'env'].flatMap((k) => Object.keys(settingAt(raw, [k]) ?? {}).map((name) => [...p, k, name]))]);
  };
  const providersView = () => {
    const own = rt.config.providers ?? {};
    let credentials = rt.credentials;
    const auth = readAuthFile(undefined, 'reload', (raw) => { credentials = raw; });
    return rt.catalog.providers(auth).map((p) => {
      const { configured, models, error, fetched } = rt.catalog.providerListing(p);
      const fetching = rt.catalog.discovering(p.id);
      const mine = own[p.id]?.models ?? {};
      return {
        id: p.id,
        name: p.name,
        description: p.description,
        api: p.api,
        auth: p.auth,
        local: p.local,
        serial: p.serial,
        baseUrl: addressView(p.baseUrl, true).address,
        basis: providerBasis(p.id, Object.keys(mine), credentials),
        configured,
        custom: !isBuiltinProvider(p.id),
        keys: p.keys.length,
        // The key in use and the one saved in Favilla, by their last characters and where they are kept.
        ...keyView(p.keys, p.keyFrom),
        error,
        enabled: p.enabled,
        // Whether the server is asked for its models (a refresh means something), when it last was, and whether it is now.
        lists: !!p.discover,
        fetched,
        fetching,
        trouble: trouble.get(p.id),
        state: providerState({
          enabled: p.enabled,
          auth: p.auth,
          keys: p.keys.length,
          builtin: isBuiltinProvider(p.id),
          local: p.local,
          models: models.length,
          error,
          fetching,
          trouble: trouble.get(p.id),
        }),
        models: configured ? models : [],
        // Added by hand in the settings: in the user's own file and not among what the server lists.
        added: models
          .filter((m) => !m.discovered && Object.prototype.hasOwnProperty.call(mine, m.id))
          .map((m) => ({ id: m.id, contextWindow: m.contextWindow })),
      };
    });
  };

  const infoView = async () => {
    const cfg = rt.config;
    const proxy = addressView(cfg.proxy ?? '', true);
    const [, ui] = await Promise.all([loadExtensions(), uiState()]);
    return {
      version: opts.version ?? pkg.version,
      cwd: rt.cwd,
      home: os.homedir(),
      platform: process.platform,
      desktop: !!opts.pickFolder,
      deltaViews: true,
      config: { model: cfg.model, effort: cfg.effort, language: cfg.language ?? 'auto', theme: cfg.theme ?? DEFAULT_THEME, proxy: proxy.address, proxyPasswordSaved: proxy.passwordSaved, smallModel: cfg.smallModel ?? '', subagents: cfg.subagents === 'auto' || cfg.subagents === 'off' ? cfg.subagents : 'explicit', subagentModel: cfg.subagentModel ?? '', shadowModel: cfg.shadowTests?.model ?? '', guard: cfg.guard?.mode ?? 'confirm', webSearch: cfg.webSearch ?? true, skills: cfg.skills !== false, shell: cfg.shell ?? 'bash', voice: cfg.voice?.trim() || DEFAULT_VOICE, answerFormat: normalizeAnswerFormat(cfg.answerFormat), voiceWithPersona: normalizePersonaVoicePolicy(cfg.voiceWithPersona), tools: cfg.tools ?? DEFAULTS.tools, globalConfig: globalConfigPath(), compactAt: cfg.context?.compactAt ?? DEFAULTS.context.compactAt, windows: windowOverrides(cfg), visions: visionOverrides(cfg), computer: !!cfg.computer, lowMemory: cfg.desktop?.hardwareAcceleration === false, browser: cfg.browser?.use === 'edge' || cfg.browser?.use === 'chrome' ? cfg.browser.use : cfg.browser?.visible ? 'visible' : cfg.browser?.keepLogins ? 'keep' : 'fresh', browserPath: cfg.browserPath ?? '', browserFound: !!findBrowser(cfg.browserPath) },
      shell: (({ name, path, fallback }) => ({ name, path, fallback }))(detectShell(cfg.shell)),
      ui,
      settingsNotices: rt.settingsNotices,
      basis: settingBasis(rt.globalSettings, [...configFields, ...extensionSettingKeys()].map((k) => k.split('.'))),
      extensions: extensionInfo(cfg),
    };
  };

  const handle = async (req: http.IncomingMessage, res: http.ServerResponse, url: URL, parts: string[]): Promise<void> => {
    const [a, b, c] = parts;
    const method = req.method ?? 'GET';
    if (a === 'mcp') {
      // MCP servers for the settings page: their state and settings, with the names of env vars and headers but
      // never their values, which stay in the global config file.
      const view = () => {
        const configs = rt.mcp.configs();
        return rt.mcp.status().map((s) => {
          const c = configs[s.name];
          const config = !c ? null : 'url' in c ? { url: addressView(c.url, true).address, headers: Object.keys(c.headers ?? {}), enabled: c.enabled !== false } : { command: c.command, args: c.args ?? [], env: Object.keys(c.env ?? {}), cwd: c.cwd ?? '', enabled: c.enabled !== false };
          return { ...s, config, basis: mcpBasis(s.name) };
        });
      };
      if (!b && method === 'GET') return send(res, 200, view());
      if (method === 'POST') {
        const body = await readBody(req);
        const name = String(body.name ?? '').trim();
        const write = (prepare: (current: FavillaConfig) => [SettingPath, unknown][], basis?: SettingBasis) => {
          const paths: [SettingPath, unknown][] = [];
          updateGlobalConfig((current) => { paths.push(...prepare(current)); return {}; }, paths, basis);
          rt.reload();
          broadcast({ type: 'server.config' });
        };
        if (b === 'save') {
          const from = String(body.from ?? name);
          const p = ['mcpServers', from];
          const to = ['mcpServers', name];
          if (!/^[\w.-]{1,40}$/.test(name)) throw new HttpError(400, 'A server name is letters, digits, dots, dashes or underscores, at most 40.');
          const opened = rt.mcp.configs()[from];
          // Blank saved values identify fields the form kept. Compare the form's two versions independently of the disk.
          const masked = (input: Record<string, unknown>, before?: McpServerConfig) => mcpConfigFrom({
            ...input, ...Object.fromEntries(['headers', 'env'].flatMap((key) => Array.isArray(input[key])
              ? [[key, input[key].map(({ name, value }) => ({ name, value: value ?? (!before || settingAt(before, [key, name]) !== undefined ? '' : undefined) }))]] : [])),
          });
          const shown = (c: McpServerConfig) => 'url' in c
            ? { ...c, url: addressView(c.url, true).address, kind: 'url', headers: Object.keys(c.headers ?? {}).map((name) => ({ name })) }
            : { ...c, kind: 'command', env: Object.keys(c.env ?? {}).map((name) => ({ name })) };
          const before = body.before === undefined ? opened && masked(shown(opened)) : body.before && masked(body.before);
          const after = before ? masked(body.config, before) : mcpConfigFrom(body.config);
          const basis = body.basis ?? mcpBasis(from);
          write((current) => {
            const old = settingAt(current, p) as McpServerConfig | undefined;
            if (!before || !old) {
              checkSettings(globalConfigPath(), basis, current, [p, to]);
              if (body.from || before || settingAt(current, to) !== undefined) throw new SettingsConflict(globalConfigPath());
              return [[to, after]];
            }
            const edits = settingChanges(before, after, p);
            checkSettings(globalConfigPath(), basis, current, edits.map(([at]) => at));
            if (from === name) return edits;
            if (settingAt(current, to) !== undefined) throw new SettingsConflict(globalConfigPath());
            let moved = JSON.stringify(old);
            for (const [at, value] of edits) moved = editSetting(moved, at.slice(p.length), value);
            return [[p, undefined], [to, JSON.parse(moved)]];
          });
          return send(res, 200, view());
        }
        if (b === 'import') {
          const found = mcpConfigsIn(String(body.text ?? ''));
          if (!found.length) throw new HttpError(400, 'No MCP server found in that text: paste the "mcpServers" block of a README, or one server with a command or a url.');
          write((current) => found.flatMap(([n, cfg]) => {
            const p = ['mcpServers', n || name || 'server'];
            const old = settingAt(current, p);
            if (old === undefined) return [[p, cfg]];
            const other = 'url' in cfg ? 'command' : 'url';
            const fields = settingChanges(undefined, cfg, p);
            if (settingAt(old, [other]) !== undefined) fields.push([[...p, other], undefined]);
            return fields;
          }), body.basis);
          return send(res, 200, view());
        }
        if (b === 'delete') {
          write(() => [[['mcpServers', name], undefined]], body.basis);
          return send(res, 200, view());
        }
        if (b === 'restart') {
          await rt.mcp.restart(name);
          return send(res, 200, view());
        }
      }
    }
    if (a === 'info' && method === 'GET') {
      return send(res, 200, await infoView());
    }

    if (a === 'config' && method === 'PUT') {
      const body = await readBody(req);
      const changes: Record<string, unknown> = {};
      for (const k of configFields) if (k in body) changes[k] = body[k] === '' ? undefined : body[k];
      await loadExtensions();
      for (const k of extensionSettingKeys()) if (k in body) changes[k] = extensionSettingValue(k, body[k]);
      const paths: [string[], unknown][] = [];
      // A model's context window, set or (null) back to what the provider reports: "provider/model-id", where the id may hold dots and slashes.
      for (const w of Array.isArray(body.windows) ? (body.windows as { ref: string; contextWindow: number | null }[]) : []) {
        const cut = String(w.ref).indexOf('/');
        if (cut <= 0) continue;
        const n = Number(w.contextWindow);
        paths.push([['providers', w.ref.slice(0, cut), 'models', w.ref.slice(cut + 1), 'contextWindow'], w.contextWindow === null || !(n >= 4096) ? undefined : Math.round(n)]);
      }
      // Whether a model reads pictures, set by hand where the provider and the catalogue say nothing or are wrong.
      for (const v of Array.isArray(body.visions) ? (body.visions as { ref: string; vision: boolean | null }[]) : []) {
        const cut = String(v.ref).indexOf('/');
        if (cut <= 0) continue;
        paths.push([['providers', v.ref.slice(0, cut), 'models', v.ref.slice(cut + 1), 'vision'], typeof v.vision === 'boolean' ? v.vision : undefined]);
      }
      updateGlobalConfig((current) => {
        if (typeof changes.proxy === 'string') changes.proxy = keepProxyPassword(changes.proxy, current.proxy);
        if (body.providers && typeof body.providers === 'object') {
          for (const [pid, ps] of Object.entries(body.providers as Record<string, Record<string, unknown>>)) {
            trouble.clear(pid);
            for (const [k, v] of Object.entries(ps)) {
              if (!providerFields.includes(k)) continue;
              const prior = current.providers?.[pid];
              const value = k === 'baseUrl' && typeof v === 'string' ? keepSavedAddress(v, prior?.baseUrl) : v;
              paths.push([['providers', pid, k], value === '' ? undefined : value]);
            }
          }
        }
        return changes;
      }, paths, body.basis);
      rt.reload();
      broadcast({ type: 'server.config' });
      return send(res, 200, { ok: true });
    }

    if (a === 'mail') {
      const settings = () => (rt.config as { mail?: MailSettings }).mail ?? {};
      const passwordOf = (address: string) => settingAt(rt.credentials, ['mail', address.toLowerCase()]);
      // Mail accounts for Settings: never their passwords, only whether one is saved.
      const view = () => {
        const s = settings();
        const accounts = usableMailAccounts(s);
        const raw = settingAt(rt.globalSettings, ['mail', 'accounts']);
        const byAddress = { accounts: Object.fromEntries((Array.isArray(raw) ? raw : []).filter((a) => typeof a?.address === 'string').map((a) => [a.address.toLowerCase(), a])) };
        return {
          basis: {
            ...settingBasis(rt.globalSettings, [['mail', 'default'], ['mail', 'sendWithoutAsking']]),
            ...settingBasis(byAddress, Object.keys(byAddress.accounts).flatMap((id) => {
              const p = ['accounts', id];
              return [p, [...p, 'name'], [...p, 'user'], ...['imap', 'smtp'].flatMap((k) => ['host', 'port', 'secure'].map((v) => [...p, k, v]))];
            })),
            ...settingBasis(rt.credentials, accounts.map(({ address }) => ['mail', address.toLowerCase()])),
          },
          accounts: accounts.map(({ address, name, user, provider, imap, smtp }) => ({
            address, name, user, provider, hasPassword: !!passwordOf(address),
            imap: { host: imap.host, port: imap.port, secure: imap.secure },
            smtp: { host: smtp.host, port: smtp.port, secure: smtp.secure },
          })),
          default: s.default ?? accounts[0]?.address ?? null,
          sendWithoutAsking: !!s.sendWithoutAsking,
          presets: PRESETS.map((p) => ({ provider: p.provider, passwords: p.passwords })),
        };
      };
      if (!b && method === 'GET') return send(res, 200, view());
      if (!b && method === 'PUT') {
        const body = await readBody(req);
        const changes: [string[], unknown][] = [];
        if ('default' in body) changes.push([['mail', 'default'], body.default || undefined]);
        if ('sendWithoutAsking' in body) changes.push([['mail', 'sendWithoutAsking'], body.sendWithoutAsking ? true : undefined]);
        updateGlobalConfig({}, changes, body.basis);
        rt.reload();
        broadcast({ type: 'server.config' });
        return send(res, 200, view());
      }
      if (b === 'accounts' && method === 'POST') {
        // An account added or changed: servers from the provider when not given, then a sign-in to both before it is kept.
        const body = await readBody(req);
        const address = String(body.address ?? '').trim();
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(address)) throw new HttpError(400, 'Give an email address.');
        const id = address.toLowerCase();
        rt.refreshSettings();
        const touched: SettingPath[] = [
          ...['name', 'user'].filter((k) => typeof body[k] === 'string').map((k) => [k]),
          ...['imap', 'smtp'].flatMap((k) => ['host', 'port', 'secure'].filter((v) => body[k]?.host && Object.hasOwn(body[k], v)).map((v) => [k, v])),
        ];
        // Report a stale form before trying a password. Check again under the writer's lock.
        checkMailAccount(id, rt.globalSettings, touched, body.basis);
        const known = usableMailAccounts(settings()).find((x) => x.address.toLowerCase() === id);
        const preset = presetFor(address);
        const server = (v: unknown, fallback?: MailServer): MailServer | undefined => {
          const o = (v ?? {}) as Partial<MailServer>;
          if (!o.host) return fallback;
          const secure = typeof o.secure === 'boolean' ? o.secure : fallback?.secure ?? true;
          return { host: String(o.host).trim(), port: Number(o.port) || fallback?.port || (secure ? 993 : 587), secure };
        };
        const imap = server(body.imap, known?.imap ?? preset?.imap);
        const smtp = server(body.smtp, known?.smtp ?? preset?.smtp);
        if (!imap || !smtp) throw new HttpError(400, 'This provider is not known: give its IMAP and SMTP servers.');
        const user = typeof body.user === 'string' ? body.user : known?.user;
        const account: MailAccountSettings = { address, ...(body.name ? { name: String(body.name) } : known?.name ? { name: known.name } : {}), ...(user ? { user } : {}), provider: preset?.provider ?? known?.provider ?? 'imap', imap, smtp };
        const fields: [SettingPath, unknown][] = touched.map((at) => [at, at.length === 1 && body[at[0]] === '' ? undefined : settingAt(account, at)]);
        const typedPassword = typeof body.password === 'string' && body.password ? body.password.replace(/\s+/g, '') : undefined;
        if (typedPassword !== undefined) checkSettings(authPath(), body.basis, rt.credentials, [['mail', id]]);
        const password = typedPassword ?? passwordOf(address);
        if (typeof password !== 'string' || !password) throw new HttpError(400, 'Give the app password for this account.');
        try {
          const { MailClient } = await import('../mail/client');
          await new MailClient(account, password, rt.config.proxy ?? envProxy() ?? false).test();
        } catch (e) {
          throw new HttpError(400, `Could not sign in: ${redactSecrets((e as Error & { responseText?: string }).responseText ?? (e as Error).message, [password])}`);
        }
        changeMailAccount(id, account, fields, typedPassword, body.basis);
        rt.reload();
        broadcast({ type: 'server.config' });
        return send(res, 200, view());
      }
      if (b === 'accounts' && c && method === 'DELETE') {
        const { basis } = await readBody(req);
        changeMailAccount(decodeURIComponent(c).toLowerCase(), undefined, [], undefined, basis);
        rt.reload();
        broadcast({ type: 'server.config' });
        return send(res, 200, view());
      }
    }

    if (a === 'providers') {
      if (!b && method === 'GET') {
        checkDiscovery();
        return send(res, 200, providersView());
      }
      if (!b && method === 'POST') {
        // A provider of the user's own: a name, the request format it speaks, its address, a key, and model ids when it lists none.
        const body = await readBody(req);
        const name = String(body.name ?? '').trim();
        const kind = String(body.api ?? '') as ApiKind;
        const baseUrl = String(body.baseUrl ?? '').trim().replace(/\/+$/, '');
        if (!name) throw new HttpError(400, 'Give the provider a name.');
        if (!['openai-chat', 'openai-responses', 'anthropic', 'gemini'].includes(kind)) throw new HttpError(400, `Unknown request format "${kind}".`);
        if (!/^https?:\/\/[^\s/]+/.test(baseUrl)) throw new HttpError(400, 'The base URL must start with http:// or https://.');
        const stem = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'custom';
        let id = stem;
        const key = String(body.key ?? '').trim();
        const local = /^https?:\/\/(localhost|127\.|\[::1\]|0\.0\.0\.0)/i.test(baseUrl);
        const models = Array.isArray(body.models) ? Object.fromEntries((body.models as unknown[]).map((m) => [String(m).trim(), {}]).filter(([m]) => m)) : {};
        const settings = {
          name,
          api: kind,
          baseUrl,
          discover: kind === 'anthropic' ? 'anthropic' : kind === 'gemini' ? 'gemini' : 'openai',
          ...(local ? { local: true } : {}),
          ...(local && !key ? { auth: 'none' } : {}),
          ...(Object.keys(models).length ? { models } : {}),
        };
        const write = (keys?: Record<string, string>) => {
          const paths: [SettingPath, unknown][] = [];
          updateGlobalConfig((current) => {
            for (let n = 2; isBuiltinProvider(id) || Object.hasOwn(current.providers ?? {}, id) || Object.hasOwn(keys ?? {}, id); n++) id = `${stem}-${n}`;
            paths.push([['providers', id], settings]);
            return {};
          }, paths);
        };
        if (key) updateAuthFile((f) => {
          write(f.keys);
          return { ...f, keys: { ...f.keys, [id]: key } };
        });
        else write();
        rt.reload();
        await rt.catalog.discover(id, true).catch(() => {});
        broadcast({ type: 'server.config' });
        return send(res, 200, providersView().find((p) => p.id === id));
      }
      if (b && !c && method === 'DELETE') {
        if (isBuiltinProvider(b)) throw new HttpError(400, 'Built-in providers can be turned off, not removed.');
        const { basis } = await readBody(req);
        updateAuthFile((f) => {
          checkSettings(authPath(), basis, f, [['keys', b]]);
          updateGlobalConfig({}, [[['providers', b], undefined]], basis);
          trouble.clear(b);
          const keys = { ...f.keys };
          delete keys[b];
          return { ...f, keys };
        });
        rt.reload();
        broadcast({ type: 'server.config' });
        return send(res, 200, { ok: true });
      }
      if (b && c === 'discover' && method === 'POST') {
        await rt.catalog.discover(b, true);
        trouble.noteListing(b, rt.catalog.discoveryError(b));
        publishDiscovery();
        return send(res, 200, providersView().find((p) => p.id === b));
      }
      if (b && c === 'key' && method === 'POST') {
        const { key, basis } = await readBody(req);
        updateAuthFile((f) => {
          checkSettings(authPath(), basis, f, [['keys', b]]);
          rt.refreshSettings();
          if (basis && !isBuiltinProvider(b) && !Object.hasOwn(rt.globalSettings.providers ?? {}, b)) throw new SettingsConflict(globalConfigPath());
          const keys = { ...f.keys };
          if (key) keys[b] = String(key).trim();
          else delete keys[b];
          return { ...f, keys };
        });
        trouble.clear(b);
        // A server on this computer added without a key is set to need none, so a key saved for it later was never
        // sent: a gateway that asked for one could only be removed and added again. A key turns its requests to keyed
        // ones, and taking the last key away turns them back, as adding it without one would have; one still named in
        // the config or the environment keeps them keyed.
        const own = (rt.globalSettings.providers as Record<string, { local?: boolean; auth?: string }> | undefined)?.[b];
        if (own?.local && !isBuiltinProvider(b) && (key ? own.auth === 'none' : (own.auth ?? 'key') === 'key' && !rt.catalog.provider(b).keys.length)) {
          updateGlobalConfig({}, [[['providers', b, 'auth'], key ? undefined : 'none']]);
          rt.reload();
          broadcast({ type: 'server.config' });
        }
        await rt.catalog.discover(b, true).catch(() => {});
        return send(res, 200, providersView().find((p) => p.id === b));
      }
      if (b && c === 'models' && (method === 'POST' || method === 'DELETE')) {
        // A model the server does not list, added or removed by hand. The id goes in the body: it may hold slashes and dots.
        const body = await readBody(req);
        const id = String(body.id ?? '').trim();
        if (!id || /\s/.test(id)) throw new HttpError(400, 'Give the model id as the provider names it, without spaces.');
        if (!rt.catalog.providers().some((p) => p.id === b)) {
          if (body.basis) throw new SettingsConflict(globalConfigPath());
          throw new HttpError(404, `Unknown provider "${b}".`);
        }
        if (method === 'DELETE') updateGlobalConfig({}, [[['providers', b, 'models', id], undefined]], body.basis);
        else {
          const n = Number(body.contextWindow);
          const paths: [string[], unknown][] = [];
          updateGlobalConfig((current) => {
            const kept = current.providers?.[b]?.models?.[id] ?? {};
            paths.push([['providers', b, 'models', id], { ...kept, ...(n >= 4096 ? { contextWindow: Math.round(n) } : {}) }]);
            return {};
          }, paths, body.basis);
        }
        rt.reload();
        broadcast({ type: 'server.config' });
        return send(res, 200, providersView().find((p) => p.id === b));
      }
    }

    if (a === 'ui-state') {
      if (method === 'GET') return send(res, 200, readUiState());
      if (method === 'PUT' || method === 'PATCH') return send(res, 200, writeUiState(await readBody(req)));
    }

    if (a === 'rules') {
      // The window of the default model sizes how much of the instruction files a new session takes in.
      const windowOf = () => {
        try {
          return rt.catalog.resolve(rt.config.model).contextWindow;
        } catch {
          return 200_000;
        }
      };
      if (method === 'GET') return send(res, 200, rulesView(url.searchParams.get('cwd') || rt.cwd, rt.config, windowOf()));
      if (method === 'PUT') {
        const body = await readBody(req);
        const kind = String(body.which) as RuleKind;
        if (!['global', 'project', 'memory', 'globalMemory'].includes(kind)) throw new HttpError(400, `Unknown rules "${kind}".`);
        const cwd = body.cwd && dirExists(body.cwd) ? String(body.cwd) : rt.cwd;
        writeRule(kind, cwd, String(body.content ?? ''), rt.config, body.basis);
        return send(res, 200, rulesView(cwd, rt.config, windowOf()));
      }
    }

    if (a === 'presets') {
      if (method === 'GET') return send(res, 200, presetsView(url.searchParams.get('cwd') || rt.cwd, rt.reportLibrary));
      if (method === 'POST') {
        const body = await readBody(req);
        const cwd = body.cwd && dirExists(body.cwd) ? String(body.cwd) : rt.cwd;
        const scope: PresetScope = body.scope === 'workspace' ? 'workspace' : 'global';
        const name = String(body.name ?? '');
        switch (b) {
          case 'import': {
            const { report } = importPreset(scope, cwd, String(body.text ?? ''), name);
            return send(res, 200, { ...presetsView(cwd, rt.reportLibrary), report });
          }
          case 'use':
            if (scope === 'global') setGlobalChoice(name || null, body.basis);
            else setWorkspaceChoice(cwd, body.use === 'own' || body.use === 'library' ? { use: body.use, name } : ({ use: body.use === 'none' ? 'none' : 'global' } as WorkspaceChoice), body.basis);
            return send(res, 200, presetsView(cwd, rt.reportLibrary));
          case 'move':
            moveToLibrary(cwd, name);
            return send(res, 200, presetsView(cwd, rt.reportLibrary));
          case 'update':
            updatePreset(scope, cwd, name, body.patch ?? {}, body.basis);
            return send(res, 200, presetsView(cwd, rt.reportLibrary));
          case 'copy':
            copyPreset(scope, cwd, name);
            return send(res, 200, presetsView(cwd, rt.reportLibrary));
          case 'delete':
            deletePreset(scope, cwd, name, body.basis);
            return send(res, 200, presetsView(cwd, rt.reportLibrary));
        }
      }
    }

    if (a === 'personas') {
      if (method === 'GET' && b === 'avatar') {
        const data = personaAvatar(url.searchParams.get('name') ?? '');
        if (!data) throw new HttpError(404, 'No such picture');
        res.writeHead(200, { 'Content-Type': 'image/png', 'Content-Length': data.length, 'Cache-Control': 'no-cache', 'X-Content-Type-Options': 'nosniff' });
        res.end(data);
        return;
      }
      if (b === 'export' && method === 'GET') {
        const name = url.searchParams.get('name') ?? '';
        const card = exportPersonaCard(name);
        const safe = (name.replace(/[\\/:*?"<>|]/g, '_').trim() || 'persona') + '.json';
        res.writeHead(200, {
          'Content-Type': 'application/json; charset=utf-8',
          'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(safe)}`,
          'Cache-Control': 'no-cache',
        });
        res.end(`${JSON.stringify(card, null, 2)}\n`);
        return;
      }
      if (method === 'GET') return send(res, 200, personasView(url.searchParams.get('cwd') || rt.cwd, rt.reportLibrary));
      if (method === 'POST') {
        const body = await readBody(req);
        const cwd = body.cwd && dirExists(body.cwd) ? String(body.cwd) : rt.cwd;
        const name = String(body.name ?? '');
        const role = body.role === 'user' ? 'user' : body.role === 'ai' ? 'ai' : undefined;
        switch (b) {
          case 'import': {
            // A card is a picture or JSON: it comes as base64, the way a browser reads a file it is given.
            const { persona, report } = importPersona(Buffer.from(String(body.data ?? ''), 'base64'), name, role);
            return send(res, 200, { ...personasView(cwd, rt.reportLibrary), imported: persona.name, report });
          }
          case 'write': {
            const p = writePersona(body.old ? String(body.old) : null, body.patch ?? {}, body.basis);
            return send(res, 200, { ...personasView(cwd, rt.reportLibrary), written: p.name });
          }
          case 'duplicate': {
            const copy = duplicatePersona(name);
            return send(res, 200, { ...personasView(cwd, rt.reportLibrary), duplicated: copy.name });
          }
          case 'use': {
            const isUser = role === 'user';
            if (body.scope === 'folder') {
              const choice = body.use === 'library' && name ? { use: 'library' as const, name } : { use: body.use === 'none' ? ('none' as const) : ('global' as const) };
              if (isUser) setUserPersonaFolderChoice(cwd, choice, body.basis);
              else setPersonaFolderChoice(cwd, choice, body.basis);
            } else {
              if (isUser) setUserPersonaGlobalChoice(name || null, body.basis);
              else setPersonaGlobalChoice(name || null, body.basis);
            }
            return send(res, 200, personasView(cwd, rt.reportLibrary));
          }
          case 'delete':
            deletePersona(name, body.basis);
            return send(res, 200, personasView(cwd, rt.reportLibrary));
        }
      }
    }

    if (a === 'voices') {
      const currentStyle = () => ({
        voice: rt.config.voice,
        answerFormat: rt.config.answerFormat,
        voiceWithPersona: rt.config.voiceWithPersona,
      });
      if (method === 'GET') return send(res, 200, voicesView(currentStyle(), rt.reportLibrary));
      if (method === 'POST') {
        const body = await readBody(req);
        const name = String(body.name ?? '');
        switch (b) {
          case 'write': {
            const v = writeCustomVoice(body.old ? String(body.old) : null, body.patch ?? {}, body.basis);
            if (body.old && String(body.old) !== v.name && rt.config.voice === String(body.old)) {
              updateGlobalConfig({ voice: v.name }, []);
              rt.reload();
              broadcast({ type: 'server.config' });
            }
            return send(res, 200, { ...voicesView(currentStyle(), rt.reportLibrary), written: v.name });
          }
          case 'duplicate': {
            const copy = duplicateVoice(name);
            return send(res, 200, { ...voicesView(currentStyle(), rt.reportLibrary), duplicated: copy.name });
          }
          case 'delete': {
            deleteCustomVoice(name, body.basis);
            if (rt.config.voice === name) {
              updateGlobalConfig({ voice: DEFAULT_VOICE }, []);
              rt.reload();
              broadcast({ type: 'server.config' });
            }
            return send(res, 200, voicesView(currentStyle(), rt.reportLibrary));
          }
        }
      }
    }

    throw new HttpError(404, `No route for ${method} ${url.pathname}`);
  };
  return Object.assign(handle, {
    infoView,
    providersView: () => {
      checkDiscovery();
      return providersView();
    },
  });
}
