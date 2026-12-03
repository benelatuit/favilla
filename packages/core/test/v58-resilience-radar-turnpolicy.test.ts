import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { isInspectionOrPlanQuestion, shouldNudgeToContinue } from '../src/agent/turn-policy';
import { checkBrokenReferences } from '../src/tools/diagnostics';
import { promptAsset } from '../src/prompt/system';

describe('v58 universal resilience, multi-language contract radar & turn-policy guardrails', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) {
      try {
        fs.rmSync(d, { recursive: true, force: true });
      } catch {}
    }
  });

  it('distinguishes pure inspection/plan questions from mid-build stalls in shouldNudgeToContinue', () => {
    expect(isInspectionOrPlanQuestion('下个版本，有啥开发计划吗？目前还有啥没做的吗')).toBe(true);
    expect(isInspectionOrPlanQuestion("What's next on the roadmap?")).toBe(true);
    expect(isInspectionOrPlanQuestion('直接修改并推进落地，好吗？')).toBe(false);
    expect(isInspectionOrPlanQuestion('那就继续吧。避免特调。确保通用提升')).toBe(false);

    // Read-only inspection answering a roadmap question and offering to start must NOT falsely auto-nudge.
    expect(
      shouldNudgeToContinue({
        tail: '弟弟觉得这套计划怎么样，要不要我直接开干 (｡･ω･｡)',
        userPrompt: '下个版本，有啥开发计划吗？目前还有啥没做的吗',
        mutatedInTurn: false,
        hasOpenCriteria: false,
      }),
    ).toBe(false);

    // Imperative build turns, turns that already mutated files, or SAYS_NEXT announcements MUST still nudge.
    expect(
      shouldNudgeToContinue({
        tail: '我已经改了一半，要不要我继续改完？',
        userPrompt: '下个版本，有啥开发计划吗？目前还有啥没做的吗',
        mutatedInTurn: true,
        hasOpenCriteria: false,
      }),
    ).toBe(true);

    expect(
      shouldNudgeToContinue({
        tail: '我已经看完了文件，要不要我继续开始写代码？',
        userPrompt: '那就继续吧。避免特调。确保通用提升',
        mutatedInTurn: false,
        hasOpenCriteria: false,
      }),
    ).toBe(true);

    expect(
      shouldNudgeToContinue({
        tail: '接下来我会修改 session.ts 并运行测试。',
        userPrompt: '下个版本，有啥开发计划吗？',
        mutatedInTurn: false,
        hasOpenCriteria: false,
      }),
    ).toBe(true);

    expect(
      shouldNudgeToContinue({
        tail: 'A 模块改好了，要我继续改 B 模块吗？',
        userPrompt: '把 A 和 B 都改一下。',
        mutatedInTurn: true,
        hasOpenCriteria: false,
      }),
    ).toBe(true);
  });

  it('does not send spurious continue nudges after normally finished turns, approval gates, conditional offers, or code quotes', () => {
    const cases: Parameters<typeof shouldNudgeToContinue>[0][] = [
      // Completed work + polite optional follow-up offer
      {
        tail: '已经全部修好并通过测试了！要不要我顺便帮你打包一个新版本？',
        userPrompt: '修一下这个 bug',
        mutatedInTurn: true,
        hasOpenCriteria: false,
      },
      {
        tail: '1.2.79 已经打包完成。如果后面还要跑一轮评测，我可以接着帮你测。',
        userPrompt: '打包新版本',
        mutatedInTurn: true,
        hasOpenCriteria: false,
      },
      {
        tail: 'All tests pass and the fix is complete. Would you like me to also update the changelog?',
        userPrompt: 'Fix the parser bug',
        mutatedInTurn: true,
        hasOpenCriteria: false,
      },
      // Approval-gated external/irreversible actions (obeying base.md)
      {
        tail: '改动已验证通过，等你确认后我再提交并推送到远端。',
        userPrompt: '修一下并准备提交',
        mutatedInTurn: true,
        hasOpenCriteria: false,
      },
      {
        tail: '邮件草稿已经写好了，要不要我帮你发送？',
        userPrompt: '帮我起草一封回复邮件',
        mutatedInTurn: false,
        hasOpenCriteria: false,
      },
      {
        tail: 'The email draft is ready. Would you like me to send it?',
        userPrompt: 'Draft a reply email',
        mutatedInTurn: false,
        hasOpenCriteria: false,
      },
      {
        tail: 'Changes are verified and ready. Shall I commit and push these changes?',
        userPrompt: 'Fix the issue and prepare a commit',
        mutatedInTurn: true,
        hasOpenCriteria: false,
      },
      // Conditional / user-triggered future statements matching SAYS_NEXT
      {
        tail: '装好后你可以试试，等你装好重启后，接下来我会继续帮你排查！',
        userPrompt: '打包新版本',
        mutatedInTurn: true,
        hasOpenCriteria: false,
      },
      {
        tail: 'Once you confirm, I will then push the tag and publish the release.',
        userPrompt: 'Prepare the release',
        mutatedInTurn: true,
        hasOpenCriteria: false,
      },
      // Code quotes mentioning stall phrases
      {
        tail: '排查发现是正则误匹配了 `要不要我` 或 `接下来我会` 导致的。',
        userPrompt: '查下为什么会多发一次继续命令',
        mutatedInTurn: true,
        hasOpenCriteria: false,
      },
      // Completed tracked criteria goal
      {
        tail: '全部检查通过了。需要我继续看别的地方吗？',
        userPrompt: '修一下这个问题',
        mutatedInTurn: true,
        hasOpenCriteria: false,
        hasCompletedGoal: true,
      },
      // Active roleplay/writing preset without file edits or open criteria
      {
        tail: '晚饭已经热好了，要不要我先给你盛一碗？',
        userPrompt: '我回来了',
        mutatedInTurn: false,
        hasOpenCriteria: false,
        hasPreset: true,
      },
    ];
    for (const c of cases) {
      expect(shouldNudgeToContinue(c), JSON.stringify(c)).toBe(false);
    }
  });

  it('detects Go receiver-method arity tightening and Go/Rust struct field ripple across files', async () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'favilla-v58-radar-'));
    dirs.push(cwd);

    // 1. Go receiver method + exported struct field ripple
    fs.mkdirSync(path.join(cwd, 'mvcc'), { recursive: true });
    fs.mkdirSync(path.join(cwd, 'batch'), { recursive: true });
    const dbGo = path.join(cwd, 'mvcc/db.go');
    const runnerGo = path.join(cwd, 'batch/runner.go');

    const beforeGo = [
      'package mvcc',
      'type TxOptions struct {',
      '  ReadOnly bool',
      '  SavepointLimit int',
      '}',
      'type Tx struct{}',
      'func (t *Tx) RollbackTo(name string) error { return nil }',
    ].join('\n');

    const afterGo = [
      'package mvcc',
      'type TxOptions struct {',
      '  ReadOnly bool',
      '}',
      'type Tx struct{}',
      'func (t *Tx) RollbackTo(name string, force bool) error { return nil }',
    ].join('\n');

    fs.writeFileSync(dbGo, afterGo, 'utf8');
    fs.writeFileSync(
      runnerGo,
      [
        'package batch',
        'import "mvcc"',
        'func Run(tx *mvcc.Tx) {',
        '  opts := mvcc.TxOptions{ReadOnly: false, SavepointLimit: 4}',
        '  _ = opts',
        '  _ = tx.RollbackTo("sp1")',
        '}',
      ].join('\n'),
      'utf8',
    );

    const goNotes = await checkBrokenReferences(cwd, dbGo, beforeGo, afterGo);
    expect(goNotes).toContain('Signature-arity check');
    expect(goNotes).toContain('RollbackTo');
    expect(goNotes).toContain('batch/runner.go:6');
    expect(goNotes).toContain('Contract-field ripple');
    expect(goNotes).toContain('TxOptions.SavepointLimit');

    // 2. Rust pub struct field ripple
    const libRs = path.join(cwd, 'lib.rs');
    const mainRs = path.join(cwd, 'main.rs');
    const beforeRs = 'pub struct LedgerConfig {\n  pub epoch_ms: u64,\n  pub strict_quorum: bool,\n}\n';
    const afterRs = 'pub struct LedgerConfig {\n  pub epoch_ms: u64,\n}\n';
    fs.writeFileSync(libRs, afterRs, 'utf8');
    fs.writeFileSync(mainRs, 'fn boot(c: LedgerConfig) -> bool { c.strict_quorum }\n', 'utf8');

    const rsNotes = await checkBrokenReferences(cwd, libRs, beforeRs, afterRs);
    expect(rsNotes).toContain('Contract-field ripple');
    expect(rsNotes).toContain('LedgerConfig.strict_quorum');
  });

  it('includes inline figure placement guidance in base and documents prompt assets', () => {
    const base = promptAsset('base');
    const docs = promptAsset('documents');
    expect(base).toContain('![caption](path)');
    expect(base).toContain('![before](a.png) ![after](b.png)');
    expect(docs).toContain('![caption](path)');
  });
});
