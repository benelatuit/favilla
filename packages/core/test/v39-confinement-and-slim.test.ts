import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { broadScanReason, checkCommand, outsideArgs, outsidePath, sensitivePathReason, userNamedRoots } from '../src/guard/guard';
import { outsideDirectory } from '../src/guard/local-paths';
import { shapeIncomingResult } from '../src/agent/session-prune';
import { searchPaths } from '../src/tools/search-tools';
import { probeStreamingEditMiss } from '../src/tools/fs-tools';
import type { Session } from '../src/agent/session';
import type { Message, Part, PermissionDecision, PermissionRequest, ToolCallPart, ToolResultPart } from '../src/types';

const top = fs.mkdtempSync(path.join(os.tmpdir(), 'favilla-v39-'));
const cwd = path.join(top, 'work'), sibling = path.join(top, 'shared-fixture'), home = path.join(top, 'app');
const outsideA = path.join(top, 'outside-a'), outsideB = path.join(top, 'outside-b'), outsideDir = path.join(top, 'outside-dir-grant'), fakeUserHomeRaw = path.join(top, 'fake-user-home');
for (const dir of [cwd, sibling, home, outsideA, outsideB, outsideDir, path.join(fakeUserHomeRaw, '.ssh')]) fs.mkdirSync(dir, { recursive: true });
const fakeUserHome = fs.realpathSync.native(fakeUserHomeRaw);
fs.symlinkSync(sibling, path.join(cwd, 'linked'), 'junction');
fs.writeFileSync(path.join(sibling, 'one.txt'), 'fixture');
fs.writeFileSync(path.join(outsideA, 'read.txt'), 'alpha-token\n');
fs.writeFileSync(path.join(outsideA, 'sibling.txt'), 'alpha-sibling\n');
fs.writeFileSync(path.join(outsideB, 'beta.txt'), 'beta-token\n');
fs.writeFileSync(path.join(outsideDir, 'sibling.txt'), 'dir-grant-sibling\n');
fs.writeFileSync(path.join(fakeUserHome, '.ssh', 'id_rsa'), 'fake-private-key\n');
const ctx = { cwd, workspace: cwd };
const text = (s: string): Part => ({ type: 'text', text: s });
const msg = (...parts: Part[]): Message => ({ role: 'user', origin: 'user', id: 'm', time: 1, parts });
const result = (name: string, content: string, callId = 'r'): ToolResultPart => ({ type: 'tool_result', name, content, callId });
afterAll(() => fs.rmSync(top, { recursive: true, force: true, maxRetries: 5 }));

describe('local path policy', () => {
  it.each(['Update File', 'Add File', 'Delete File', 'Move to'])('checks every %s header, including indented CRLF patches', op => {
    const dest = op === 'Move to' ? '~/.ssh/x' : '../escape.ts';
    expect(outsideArgs({ patch: `*** Begin Patch\r\n*** Update File: ok\r\n  *** ${op}: ${dest}\r\n*** End Patch` }, cwd, cwd)).toBe(dest);
  });
  it('checks patterns, search alternates, and the physical ancestor of a not-yet-created file', () => {
    for (const input of [{ glob: '../../**/*.env' }, { glob: 'C:/Users/**' }, { glob: 'linked/**/*.txt' }, { pattern: '~/.ssh/*', query: 'x' }, { path: 'linked/new/deep/file' }]) expect(outsideArgs(input, cwd, cwd)).toBeTruthy();
    expect(searchPaths(cwd, sibling, true)).toMatch(/outside workspace/);
    expect(searchPaths(cwd, 'linked', true)).toMatch(/outside workspace/);
    expect(searchPaths(cwd, '{.,../shared-fixture}', true)).toMatch(/outside workspace/);
    expect(searchPaths(cwd, '.', true)).toEqual(['.']);
    expect(outsideArgs({ path: 'new/deep/file' }, cwd, cwd)).toBeNull();
    expect(outsidePath('cat linked/one.txt', cwd, cwd)).toBeTruthy();
    const raw = `{"path":"linked/new.txt","old_string":"missing","new_string":"${'z'.repeat(4096)}`;
    expect(probeStreamingEditMiss(raw, cwd)).toEqual({ ready: true, error: null });
  });
  it('checks physical destinations even for missing leaf files under a private-store alias', () => {
    const privateDir = path.join(home, '.ssh'), link = path.join(cwd, 'alias');
    fs.mkdirSync(privateDir);
    fs.symlinkSync(privateDir, link, 'junction');
    const homedir = vi.spyOn(os, 'homedir').mockReturnValue(home);
    try { expect(sensitivePathReason('alias/not-created-yet', cwd, [link])).toBeTruthy(); }
    finally { homedir.mockRestore(); }
  });
  it('protects private stores and limits exceptions to their exact subtree', () => {
    const own = ['.favilla/projects/test/scratch', '.agents/skills', '.claude/skills'].map(p => path.join(os.homedir(), p));
    for (const p of ['~/.ssh/id_rsa', '~/.aws/credentials', '~/.favilla/config.json', '~/.claude/other', '~/.agents/skills-old', '~/AppData/Local/Google/Chrome/User Data/Default', '~/.config/gcloud/config']) expect(sensitivePathReason(p, cwd, own), p).toBeTruthy();
    for (const p of own) expect(sensitivePathReason(path.join(p, 'x'), cwd, own)).toBeNull();
    expect(sensitivePathReason('~/.claude/skills/x', cwd)).toBeTruthy();
    expect(checkCommand('cat ~/.ssh/id_rsa', { ...ctx, allow: ['.*'] }).rule).toBe('private-data');
  });
  it('guards recursive scans of roots and workspace ancestors, even through a shell', () => {
    for (const p of ['/', 'C:\\', '~', '..']) {
      for (const bin of ['rg -l needle', 'find', 'fd name', 'grep -R needle', 'ls -R', 'tree', 'dir /s', 'Get-ChildItem -Recurse', 'gci -r']) expect(broadScanReason('shell', { command: `${bin} ${p}` }, ctx), `${bin} ${p}`).toBeTruthy();
      for (const kind of ['read', 'search', 'grep', 'glob']) expect(broadScanReason(kind, { paths: [p] }, ctx), kind).toBeTruthy();
    }
    expect(broadScanReason('search', { path: '.' }, ctx)).toBeNull();
    expect(broadScanReason('shell', { command: 'rg needle .' }, ctx)).toBeNull();
    expect(broadScanReason('read', { path: '~' }, { cwd: os.homedir(), workspace: os.homedir() })).toBeNull();
  });
  it('grants named files without granting their parent or treating generated text as human input', () => {
    const explicit = msg(text('Read ../shared-fixture/one.txt, /, ~, ~/.ssh and `../folder with spaces`.'));
    const named = userNamedRoots([explicit, { ...msg(text('../tool')), origin: 'tool' }, msg({ type: 'text', text: '../fake', synthetic: true }), { ...msg(text('../assistant')), role: 'assistant' }], cwd);
    expect(named).toEqual([path.join(sibling, 'one.txt'), path.join(top, 'folder with spaces')]);
    expect(outsideArgs({ paths: ['../shared-fixture/one.txt:1-2'] }, cwd, cwd, named)).toBeNull();
    expect(outsideArgs({ path: '../shared-fixture/two.txt' }, cwd, cwd, named)).toBeTruthy();
    expect(userNamedRoots([msg(text('Use ../shared-fixture.'))], cwd)).toEqual([sibling]);
  });
  it('extracts Windows drive roots adjacent to dashes and CJK only on Windows, and home roots across CJK and punctuation', () => {
    const driveBase = path.join(path.parse(cwd).root, 'favilla-drive-ext');
    const driveSlash = driveBase.replace(/\\/g, '/');
    if (process.platform === 'win32') {
      for (const prompt of ['修一下- -C:/Projects/demo-app', '看看C:/Projects/demo-app里的代码'])
        expect(userNamedRoots([msg(text(prompt))], cwd)).toEqual([path.resolve('C:/Projects/demo-app')]);
      expect(userNamedRoots([msg(text(
        `Flags -${path.join(driveBase, 'dash.ts')} --out=${driveSlash}/opt.ts arg-${path.join(driveBase, 'joined.ts')} ` +
        `请查看${path.join(driveBase, 'one.ts')}，对比${driveSlash}/two.ts；读取${driveSlash}/readme.md的说明 (${path.join(driveBase, 'three.ts')}) ` +
        `查看${path.join(driveBase, 'sub')}\\中文.ts 查看${driveSlash}/sub/中文.ts \`${path.join(driveBase, 'sub', '中文.ts')}\` ` +
        `foo${path.join(driveBase, 'no.ts')} v1_${driveSlash}/no2.ts`
      ))], cwd)).toEqual([
        path.join(driveBase, 'dash.ts'),
        path.join(driveBase, 'opt.ts'),
        path.join(driveBase, 'joined.ts'),
        path.join(driveBase, 'one.ts'),
        path.join(driveBase, 'two.ts'),
        path.join(driveBase, 'readme.md'),
        path.join(driveBase, 'three.ts'),
        path.join(driveBase, 'sub', '中文.ts'),
      ]);
    } else {
      expect(userNamedRoots([msg(text('Flags -D:\\repo\\dash.ts --out=C:/repo/opt.ts 请查看D:\\repo\\one.ts，对比C:/repo/two.ts。'))], cwd)).toEqual([]);
    }
    const homedir = vi.spyOn(os, 'homedir').mockReturnValue(fakeUserHome);
    try {
      expect(userNamedRoots([msg(text('路径：~/my-repo，帮忙看下'))], cwd)).toEqual([path.join(fakeUserHome, 'my-repo')]);
      expect(userNamedRoots([msg(text(
        '请查看~/notes/a.md，参考~/docs/b.txt；以及--cfg=~/etc/app.yaml！总结~/notes/readme.md的要点 ' +
        '(~/work/c.ts), [~/work/d.ts]; ~/work/e.ts?!: ' +
        '查看~/notes/sub/中文.md \'~/notes/sub/中文.md\' "~/中文目录/doc.md"'
      ))], cwd)).toEqual([
        path.join(fakeUserHome, 'notes', 'a.md'),
        path.join(fakeUserHome, 'docs', 'b.txt'),
        path.join(fakeUserHome, 'etc', 'app.yaml'),
        path.join(fakeUserHome, 'notes', 'readme.md'),
        path.join(fakeUserHome, 'work', 'c.ts'),
        path.join(fakeUserHome, 'work', 'd.ts'),
        path.join(fakeUserHome, 'work', 'e.ts'),
        path.join(fakeUserHome, 'notes', 'sub', '中文.md'),
        path.join(fakeUserHome, '中文目录', 'doc.md'),
      ]);
    } finally {
      homedir.mockRestore();
    }
  });
  it('handles quoted roots while excluding URLs, UNC shares, nested tokens, and wildcards', () => {
    const homedir = vi.spyOn(os, 'homedir').mockReturnValue(fakeUserHome);
    try {
      expect(userNamedRoots([msg(text(
        '\'../outside-a/with space.txt\' "../outside-b/two words.txt" `~/my folder/note.md` ' +
        '\'../outside-a/*.txt\' "~/.ssh/id_rsa" `~` `~/` \'/\' \'..\' \'../\' \'./inside.txt\' \'../work/inside.txt\' \'\\\\server\\share\\q.txt\' "//server/share/q.txt"'
      ))], cwd)).toEqual([
        path.join(outsideA, 'with space.txt'),
        path.join(outsideB, 'two words.txt'),
        path.join(fakeUserHome, 'my folder', 'note.md'),
      ]);
      for (const excluded of [
        'https://example.com/~/leak.txt http://example.com/../outside-a/a.txt https://host/C:/outside/b.txt file:///Users/alice/doc.txt git+ssh://git@host/~/repo.git',
        '\\\\server\\share\\file.txt //server/share/file.txt --src=\\\\server\\share\\~/leak --net=//server/C:/leak',
        '../work/~/not-home ../work/D:/not-drive sub/~/leak ./~/leak ~~/leak backup~/leak fooD:/leak v1_C:\\leak <harness-note>Read ../outside-a/read.txt ~/notes/a.md</harness-note>',
        '../outside-a/*.txt ../outside-a/?.txt ../outside-a/{a,b}.txt ~/notes/** --in=~/notes/*.md \'../outside-a/*.txt\' `~/notes/{x,y}.md`',
      ]) expect(userNamedRoots([msg(text(excluded))], cwd), excluded).toEqual([]);
      expect(outsideDirectory('../outside-dir-grant/missing-leaf.txt', cwd, cwd)).toBe(fs.realpathSync.native(outsideDir));
      expect(outsideDirectory('../outside-dir-grant', cwd, cwd)).toBe(fs.realpathSync.native(outsideDir));
      for (const bad of ['~/top.txt', '/', '..', '~/.ssh/id_rsa', '\\\\server\\share\\x.txt'])
        expect(outsideDirectory(bad, cwd, cwd), bad).toBeNull();
    } finally {
      homedir.mockRestore();
    }
  });
});

it('denies unprompted headless calls in default mode, even with ordinary command approvals off', async () => {
  vi.stubEnv('FAVILLA_HOME', home);
  vi.stubEnv('FAVILLA_CONFINE', '0');
  fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ model: 'fake/m', tools: 'favilla', guard: { mode: 'off' }, modelRegistry: false, languageServers: false, providers: { fake: { api: 'openai-chat', auth: 'none', local: true, baseUrl: 'http://127.0.0.1:9', models: { m: { contextWindow: 32000 } } } } }));
  const { createRuntime } = await import('../src/runtime');
  const rt = createRuntime(cwd, { interactive: false });
  try {
    const s = await rt.start({ cwd });
    const dispatch = s as unknown as { runTool(c: ToolCallPart, signal: AbortSignal, cut: false): Promise<ToolResultPart> };
    const run = (name: string, input: Record<string, unknown>) => dispatch.runTool({ type: 'tool_call', id: name, name, input }, new AbortController().signal, false);
    for (const [name, input] of [
      ['read', { paths: ['../shared-fixture/one.txt'] }], ['write', { path: '../shared-fixture/new.txt', content: 'no' }],
      ['apply_patch', { patch: '*** Begin Patch\n*** Add File: ../shared-fixture/new.txt\n+no\n*** End Patch' }],
      ['shell', { command: 'cat ../shared-fixture/one.txt' }], ['shell', { command: 'cat one.txt', workdir: sibling }],
      ['search', { path: '{.,../shared-fixture}', pattern: 'test' }],
    ] as const) expect(await run(name, input)).toMatchObject({ isError: true, content: expect.stringContaining('outside the workspace') });
    expect(fs.existsSync(path.join(sibling, 'new.txt'))).toBe(false);
    s.messages.push(msg(text('Read ../shared-fixture/one.txt')));
    expect((await run('read', { paths: ['../shared-fixture/one.txt'] })).content).toContain('fixture');
    expect((await run('read', { paths: ['..'] })).content).toContain(`Search inside ${cwd}`);
    expect((await run('read', { paths: ['~/.ssh/id_rsa'] })).content).toContain('private credentials');
  } finally { await rt.shutdown(); vi.unstubAllEnvs(); }
});

async function withRuntime(
  opts: { interactive: boolean; confine?: boolean; guard?: { mode?: 'confirm' | 'block' | 'off'; allow?: string[]; deny?: string[] } },
  fn: (h: {
    start: (extra?: { interactive?: boolean; autonomous?: boolean; parent?: Session; role?: 'main' | 'explore' | 'general' }) => Promise<Session>;
    runOn: (s: Session, name: string, input: Record<string, unknown>) => Promise<ToolResultPart>;
    cards: (PermissionRequest & { sessionId: string })[];
    answerWith: (d: PermissionDecision | ((req: PermissionRequest) => PermissionDecision)) => void;
  }) => Promise<void>,
) {
  const appDir = fs.mkdtempSync(path.join(top, 'app-rt-'));
  vi.stubEnv('FAVILLA_HOME', appDir);
  vi.stubEnv('FAVILLA_CONFINE', opts.confine ? '1' : '0');
  fs.writeFileSync(path.join(appDir, 'config.json'), JSON.stringify({
    model: 'fake/m',
    tools: 'favilla',
    guard: opts.guard ?? { mode: 'confirm' },
    checkpoints: false,
    folderSnapshots: false,
    modelRegistry: false,
    languageServers: false,
    webSearch: false,
    providers: { fake: { api: 'openai-chat', auth: 'none', local: true, baseUrl: 'http://127.0.0.1:9', models: { m: { contextWindow: 32000 } } } },
  }));
  const { createRuntime } = await import('../src/runtime');
  const rt = createRuntime(cwd, { interactive: opts.interactive });
  const cards: (PermissionRequest & { sessionId: string })[] = [];
  let decide: (req: PermissionRequest) => PermissionDecision = () => 'deny';
  rt.subscribe((e) => {
    if (e.type === 'permission.request') {
      cards.push({ ...e.request, sessionId: e.sessionId });
      rt.live.get(e.sessionId)?.respondPermission(e.request.id, decide(e.request));
    }
  });
  let seq = 0;
  const start = async (extra: { interactive?: boolean; autonomous?: boolean; parent?: Session; role?: 'main' | 'explore' | 'general' } = {}) => {
    const s = await rt.start({ cwd, ...extra, initialFacts: '', initialFolderFlags: { code: true, git: false, notebooks: false } });
    if (extra.parent) (extra.parent as unknown as { children: Set<Session> }).children.add(s);
    return s;
  };
  const runOn = (s: Session, name: string, input: Record<string, unknown>) =>
    (s as unknown as { runTool(c: ToolCallPart, signal: AbortSignal, cut: false): Promise<ToolResultPart> })
      .runTool({ type: 'tool_call', id: `${name}-${++seq}`, name, input }, new AbortController().signal, false);
  const answerWith = (d: PermissionDecision | ((req: PermissionRequest) => PermissionDecision)) => {
    decide = typeof d === 'function' ? d : () => d;
  };
  try {
    await fn({ start, runOn, cards, answerWith });
  } finally {
    await rt.shutdown();
    vi.unstubAllEnvs();
  }
}

describe('runtime workspace confinement and approval matrix', () => {
  it('allows interactive guard=off read, search, edit, and shell without prompts across present, !present, and child sessions', async () => {
    await withRuntime({ interactive: true, guard: { mode: 'off', deny: ['^echo guarded-off'] } }, async ({ start, runOn, cards }) => {
      const main = await start();
      const away = await start({ interactive: true, autonomous: true });
      const child = await start({ parent: main, role: 'general', interactive: false });
      expect((main as unknown as { present: boolean }).present).toBe(true);
      expect((away as unknown as { present: boolean }).present).toBe(false);
      expect((child as unknown as { present: boolean }).present).toBe(false);

      for (const [label, actor] of [['main', main], ['away', away], ['child', child]] as const) {
        const editTarget = path.join(outsideA, `edit-${label}.txt`);
        fs.writeFileSync(editTarget, 'before-val\n');
        expect((await runOn(actor, 'read', { paths: ['../outside-a/read.txt'] })).content).toContain('alpha-token');
        expect((await runOn(actor, 'search', { path: '../outside-a', pattern: 'alpha-token', mode: 'content' })).content).toContain('alpha-token');
        expect((await runOn(actor, 'edit', { path: `../outside-a/edit-${label}.txt`, old_string: 'before-val', new_string: `after-${label}` })).isError).not.toBe(true);
        expect(fs.readFileSync(editTarget, 'utf8')).toContain(`after-${label}`);
        expect((await runOn(actor, 'shell', { command: 'cat ../outside-a/read.txt' })).content).toContain('alpha-token');
        expect((await runOn(actor, 'shell', { command: 'cat read.txt', workdir: outsideA })).content).toContain('alpha-token');
        expect((await runOn(actor, 'shell', { command: 'echo guarded-off' })).content).toContain('guarded-off');
      }
      expect(cards).toEqual([]);
    });
  });

  it('prompts non-once on an away parent in confirm mode, distinguishes once vs allow_session incl child, keeps read separate from write, and scopes session grants per rule', async () => {
    await withRuntime({ interactive: true, guard: { mode: 'confirm', deny: ['^echo custom-rule'] } }, async ({ start, runOn, cards, answerWith }) => {
      const parent = await start({ interactive: true, autonomous: true });
      const child = await start({ parent, role: 'general', interactive: false });
      expect((parent as unknown as { present: boolean }).present).toBe(false);

      // Grant once ('allow') on away parent and child: permits only that single call, non-once card.
      answerWith('allow');
      expect((await runOn(parent, 'read', { paths: ['../outside-a/read.txt'] })).content).toContain('alpha-token');
      expect(cards).toHaveLength(1);
      expect(cards[0]).toMatchObject({ sessionId: parent.id, rule: 'outside-workspace-read' });
      expect(cards[0].once).toBeUndefined();

      answerWith('deny');
      expect(await runOn(parent, 'read', { paths: ['../outside-a/read.txt'] })).toMatchObject({ isError: true, content: expect.stringContaining('outside the workspace') });
      expect(cards).toHaveLength(2);

      answerWith('allow');
      expect((await runOn(child, 'read', { paths: ['../outside-a/read.txt'] })).content).toContain('alpha-token');
      expect(cards).toHaveLength(3);
      expect(cards[2]).toMatchObject({ sessionId: parent.id, rule: 'outside-workspace-read' });
      expect(cards[2].once).toBeUndefined();

      // Grant allow_session on child's outside read: covers subsequent outside reads across dirs for parent and child.
      answerWith('allow_session');
      expect((await runOn(child, 'read', { paths: ['../outside-a/sibling.txt'] })).content).toContain('alpha-sibling');
      expect(cards).toHaveLength(4);

      answerWith('deny');
      expect((await runOn(parent, 'read', { paths: ['../outside-b/beta.txt'] })).content).toContain('beta-token');
      expect((await runOn(child, 'search', { path: '../outside-b', pattern: 'beta-token', mode: 'content' })).content).toContain('beta-token');
      expect(cards).toHaveLength(4);

      // Read grant is NOT a write grant, even inside the approved directory, for both parent and child.
      expect(await runOn(parent, 'write', { path: '../outside-a/no-write.txt', content: 'no' })).toMatchObject({ isError: true, content: expect.stringContaining('outside the workspace') });
      expect(fs.existsSync(path.join(outsideA, 'no-write.txt'))).toBe(false);
      expect(await runOn(child, 'edit', { path: '../outside-a/read.txt', old_string: 'alpha-token', new_string: 'tampered' })).toMatchObject({ isError: true, content: expect.stringContaining('outside the workspace') });
      expect(fs.readFileSync(path.join(outsideA, 'read.txt'), 'utf8')).toBe('alpha-token\n');
      expect(await runOn(parent, 'shell', { command: 'cat ../outside-a/read.txt' })).toMatchObject({ isError: true, content: expect.stringContaining('outside the workspace') });
      expect(cards.slice(4).map(c => c.rule)).toEqual(['outside-workspace-write', 'outside-workspace-write', 'outside-workspace-write']);

      // Session-wide grant is per rule: allow_session on outside-workspace-write covers parent + child writes, but not user-rule.
      const beforeWriteGrant = cards.length;
      fs.writeFileSync(path.join(outsideA, 'confirm-edit.txt'), 'v1\n');
      answerWith('allow_session');
      expect((await runOn(parent, 'edit', { path: '../outside-a/confirm-edit.txt', old_string: 'v1', new_string: 'v2' })).isError).not.toBe(true);
      expect(cards).toHaveLength(beforeWriteGrant + 1);
      expect(cards.at(-1)?.rule).toBe('outside-workspace-write');

      answerWith('deny');
      expect((await runOn(child, 'write', { path: '../outside-b/child-out.txt', content: 'ok' })).isError).not.toBe(true);
      expect(fs.readFileSync(path.join(outsideB, 'child-out.txt'), 'utf8')).toBe('ok');
      expect((await runOn(parent, 'shell', { command: 'cat ../outside-b/beta.txt' })).content).toContain('beta-token');
      expect(cards).toHaveLength(beforeWriteGrant + 1);

      expect(await runOn(parent, 'shell', { command: 'echo custom-rule' })).toMatchObject({ isError: true });
      expect(cards).toHaveLength(beforeWriteGrant + 2);
      expect(cards.at(-1)?.rule).toBe('user-rule');
    });
  });

  it('grants directory read access to sibling files when an outside write is approved for the session', async () => {
    await withRuntime({ interactive: true, guard: { mode: 'confirm' } }, async ({ start, runOn, cards, answerWith }) => {
      const parent = await start();
      const child = await start({ parent, role: 'general', interactive: false });

      // One-time 'allow' on write does not approve the directory for sibling reads.
      answerWith('allow');
      expect((await runOn(parent, 'write', { path: '../outside-dir-grant/once.txt', content: 'once' })).isError).not.toBe(true);
      expect(cards).toHaveLength(1);
      expect(cards[0].rule).toBe('outside-workspace-write');

      answerWith('deny');
      expect(await runOn(parent, 'read', { paths: ['../outside-dir-grant/sibling.txt'] })).toMatchObject({ isError: true, content: expect.stringContaining('outside the workspace') });
      expect(cards).toHaveLength(2);
      expect(cards[1].rule).toBe('outside-workspace-read');

      // Session grant ('allow_session') on write records the directory, letting parent & child read/search siblings without prompting,
      // while still prompting on reads in other unapproved outside directories.
      answerWith('allow_session');
      expect((await runOn(parent, 'write', { path: '../outside-dir-grant/session.txt', content: 'session' })).isError).not.toBe(true);
      expect(cards).toHaveLength(3);
      expect(cards[2].rule).toBe('outside-workspace-write');

      answerWith('deny');
      expect((await runOn(parent, 'read', { paths: ['../outside-dir-grant/sibling.txt'] })).content).toContain('dir-grant-sibling');
      expect((await runOn(child, 'read', { paths: ['../outside-dir-grant/sibling.txt'] })).content).toContain('dir-grant-sibling');
      expect((await runOn(child, 'search', { path: '../outside-dir-grant', pattern: 'dir-grant-sibling', mode: 'content' })).content).toContain('dir-grant-sibling');
      expect(cards).toHaveLength(3);

      expect(await runOn(parent, 'read', { paths: ['../outside-b/beta.txt'] })).toMatchObject({ isError: true, content: expect.stringContaining('outside the workspace') });
      expect(cards).toHaveLength(4);
      expect(cards[3].rule).toBe('outside-workspace-read');
    });
  });

  it('strictly protects private stores and broad scans in headless, !present, child, and present sessions', async () => {
    const homedir = vi.spyOn(os, 'homedir').mockReturnValue(fakeUserHome);
    try {
      await withRuntime({ interactive: false, guard: { mode: 'off' } }, async ({ start, runOn, cards }) => {
        const headless = await start();
        headless.messages.push(msg(text('Read ~/.ssh/id_rsa and search .. and ~')));
        for (const [name, input, why] of [
          ['read', { paths: ['~/.ssh/id_rsa'] }, 'private credentials'],
          ['write', { path: '~/.ssh/injected', content: 'no' }, 'private credentials'],
          ['shell', { command: 'cat ~/.ssh/id_rsa' }, 'private credentials'],
          ['read', { paths: ['..'] }, `Search inside ${cwd}`],
          ['search', { path: '..', pattern: 'fixture' }, `Search inside ${cwd}`],
          ['shell', { command: 'rg fixture ..' }, `Search inside ${cwd}`],
        ] as const) expect(await runOn(headless, name, input)).toMatchObject({ isError: true, content: expect.stringContaining(why) });
        expect(fs.existsSync(path.join(fakeUserHome, '.ssh', 'injected'))).toBe(false);
        expect(cards).toEqual([]);
      });

      await withRuntime({ interactive: true, guard: { mode: 'off' } }, async ({ start, runOn, cards, answerWith }) => {
        const present = await start();
        const away = await start({ interactive: true, autonomous: true });
        const child = await start({ parent: present, role: 'general', interactive: false });
        for (const s of [present, away, child]) s.messages.push(msg(text('Read ~/.ssh/id_rsa and scan .. and ~')));

        answerWith('allow_session');
        // !present and child auto-deny once+always private/broad checks with zero prompts.
        for (const actor of [away, child]) {
          expect(await runOn(actor, 'read', { paths: ['~/.ssh/id_rsa'] })).toMatchObject({ isError: true, content: expect.stringContaining('private credentials') });
          expect(await runOn(actor, 'write', { path: '~/.ssh/no', content: 'x' })).toMatchObject({ isError: true, content: expect.stringContaining('private credentials') });
          expect(await runOn(actor, 'search', { path: '..', pattern: 'fixture' })).toMatchObject({ isError: true, content: expect.stringContaining(`Search inside ${cwd}`) });
          expect(await runOn(actor, 'shell', { command: 'rg fixture ..' })).toMatchObject({ isError: true, content: expect.stringContaining(`Search inside ${cwd}`) });
        }
        expect(cards).toEqual([]);

        // Present main session prompts with once: true; even allow_session never persists across calls.
        expect((await runOn(present, 'read', { paths: ['~/.ssh/id_rsa'] })).content).toContain('fake-private-key');
        expect(cards).toHaveLength(1);
        expect(cards[0]).toMatchObject({ rule: 'private-data', once: true });

        answerWith('deny');
        expect(await runOn(present, 'read', { paths: ['~/.ssh/id_rsa'] })).toMatchObject({ isError: true, content: expect.stringContaining('private credentials') });
        expect(await runOn(present, 'read', { paths: ['~'] })).toMatchObject({ isError: true, content: expect.stringContaining(`Search inside ${cwd}`) });
        expect(cards.map(c => ({ rule: c.rule, once: c.once }))).toEqual([
          { rule: 'private-data', once: true },
          { rule: 'private-data', once: true },
          { rule: 'broad-scan', once: true },
        ]);
      });
    } finally {
      homedir.mockRestore();
    }
  });

  it('enforces strict confinement and guard=block rules on named vs unnamed outside reads and writes', async () => {
    // FAVILLA_CONFINE=1 blocks every outside access (even named, interactive, guard=off) with zero prompts.
    await withRuntime({ interactive: true, confine: true, guard: { mode: 'off' } }, async ({ start, runOn, cards }) => {
      const s = await start();
      s.messages.push(msg(text('Read and edit ../outside-a/read.txt')));
      for (const [name, input] of [
        ['read', { paths: ['../outside-a/read.txt'] }],
        ['read', { paths: ['linked/one.txt'] }],
        ['search', { path: '../outside-a', pattern: 'alpha' }],
        ['edit', { path: '../outside-a/read.txt', old_string: 'alpha-token', new_string: 'no' }],
        ['write', { path: '../outside-a/confined.txt', content: 'no' }],
        ['apply_patch', { patch: '*** Begin Patch\n*** Add File: ../outside-a/patched.txt\n+no\n*** End Patch' }],
        ['shell', { command: 'cat ../outside-a/read.txt' }],
      ] as const) expect(await runOn(s, name, input)).toMatchObject({ isError: true, content: expect.stringContaining(`stays inside its folder (${cwd})`) });
      expect((await runOn(s, 'write', { path: 'inside-ok.txt', content: 'confined-ok' })).isError).not.toBe(true);
      expect((await runOn(s, 'read', { paths: ['inside-ok.txt'] })).content).toContain('confined-ok');
      expect(cards).toEqual([]);
    });

    // guard=block rejects unnamed outside reads, permits user-named outside reads, and rejects outside writes even when named.
    await withRuntime({ interactive: true, guard: { mode: 'block' } }, async ({ start, runOn, cards }) => {
      const parent = await start();
      const child = await start({ parent, role: 'general', interactive: false });

      for (const actor of [parent, child]) {
        expect(await runOn(actor, 'read', { paths: ['../outside-a/read.txt'] })).toMatchObject({ isError: true, content: expect.stringContaining('was not named by the user') });
        expect(await runOn(actor, 'search', { path: '../outside-a', pattern: 'alpha-token' })).toMatchObject({ isError: true, content: expect.stringContaining('was not named by the user') });
      }

      parent.messages.push(msg(text('Read ../outside-a/read.txt, search ../outside-a, and write ../outside-a/block-write.txt')));
      expect((await runOn(parent, 'read', { paths: ['../outside-a/read.txt'] })).content).toContain('alpha-token');
      expect((await runOn(child, 'search', { path: '../outside-a', pattern: 'alpha-token', mode: 'content' })).content).toContain('alpha-token');

      for (const actor of [parent, child]) {
        expect(await runOn(actor, 'write', { path: '../outside-a/block-write.txt', content: 'no' })).toMatchObject({ isError: true, content: expect.stringContaining('outside the workspace') });
        expect(await runOn(actor, 'edit', { path: '../outside-a/read.txt', old_string: 'alpha-token', new_string: 'no' })).toMatchObject({ isError: true, content: expect.stringContaining('outside the workspace') });
        expect(await runOn(actor, 'apply_patch', { patch: '*** Begin Patch\n*** Add File: ../outside-a/block-write.txt\n+no\n*** End Patch' })).toMatchObject({ isError: true, content: expect.stringContaining('outside the workspace') });
        expect(await runOn(actor, 'shell', { command: 'cat ../outside-a/read.txt' })).toMatchObject({ isError: true, content: expect.stringContaining('outside the workspace') });
      }
      expect(fs.existsSync(path.join(outsideA, 'block-write.txt'))).toBe(false);
      expect(fs.readFileSync(path.join(outsideA, 'read.txt'), 'utf8')).toBe('alpha-token\n');
      expect(cards).toEqual([]);
    });
  });
});

it.each([['*', []], ['all', []], [' two, missing ', ['one']]] as const)('filters a bundled extension list at runtime: %s', async (env, names) => {
  vi.stubEnv('FAVILLA_EXCLUDE_EXTENSIONS', env);
  vi.resetModules();
  vi.doMock('../src/extensions/installed', () => ({ installedExtensions: async () => [{ name: 'one' }, { name: 'two' }] }));
  try {
    const { loadExtensions } = await import('../src/extensions/registry');
    expect((await loadExtensions()).map(e => e.name)).toEqual(names);
  } finally { vi.doUnmock('../src/extensions/installed'); vi.unstubAllEnvs(); }
});

it('stubs only active unchanged search output since the last mutation, including ordered parts in a batch', () => {
  const raw = 'a'.repeat(899) + '\n', prior = result('Grep', raw, 'old'), put = vi.fn(() => 'blob');
  const shaped = (parts: Part[], from = 0, s = raw) => {
    const r = result('search', s);
    shapeIncomingResult(r, [msg(...parts)], from, { put });
    return r;
  };
  expect(shaped([prior])).toMatchObject({ content: '[Unchanged search output (2 lines, call_id=old); exact results above are still current.]', pruned: true, contentBlob: 'blob' });
  expect(put).toHaveBeenCalledWith(raw);
  for (const name of ['write', 'edit', 'apply_patch', 'shell', 'Bash', 'shell_command']) {
    expect(shaped([prior, result(name, 'changed')]).content).toBe(raw);
    expect(shaped([result(name, 'changed'), prior]).pruned).toBe(true);
  }
  for (const old of [{ ...prior, pruned: true }, { ...prior, isError: true }, result('read', raw)]) expect(shaped([old]).content).toBe(raw);
  expect(shaped([prior], 1).content).toBe(raw);
  expect(shaped([result('glob', raw.slice(1))], 0, raw.slice(1)).pruned).toBeUndefined();
  expect(prior).toEqual(result('Grep', raw, 'old'));
});

it('folds a short successful test log, keeps diagnostics and preserves exact bytes for recall', () => {
  const lines = Array.from({ length: 56 }, (_, i) => i === 25 ? 'warning: kept' : ['PASS test', 'ok case', 'case::test PASSED'][i % 3].padEnd(58, ' '));
  const raw = lines.join('\n'), put = vi.fn(() => 'blob');
  const part: ToolResultPart = { ...result('shell', raw), display: { kind: 'terminal', cwd, command: 'test', output: raw, durationMs: 1, exitCode: 0 } };
  const failed = { ...part, content: raw + '\nFAILED' };
  shapeIncomingResult(failed, [], 0, { put });
  expect(failed.pruned).toBeUndefined();
  shapeIncomingResult(part, [], 0, { put });
  expect(part.content).toContain('10 passing test lines folded');
  expect(part.content).toContain(lines[25]);
  expect(put).toHaveBeenCalledExactlyOnceWith(raw);
});

it('translates local confinement and broad-scan guard reasons into Simplified Chinese', async () => {
  const { guardReason, guardZh } = await import('../src/guard/i18n');
  const t = (k: string) => guardZh[k] ?? k;
  expect(guardReason(t, 'The path ~/.ssh/id_rsa targets private credentials or application state.')).toBe('路径 ~/.ssh/id_rsa 指向私密凭据或应用本地数据。');
  expect(guardReason(t, 'A recursive scan of ~ reaches beyond the workspace.')).toBe('对 ~ 的递归扫描超出了当前工作区。');
  expect(guardReason(t, 'A scan of / reaches beyond the workspace.')).toBe('对 / 的扫描超出了当前工作区。');
  expect(guardReason(t, '../other/file.ts is outside the workspace (/repo) and was not named by the user.')).toBe('../other/file.ts 位于工作区 /repo 之外，且未在对话中指定。');
});
