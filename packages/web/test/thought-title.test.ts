import { expect, it } from 'vitest';
import { liveThoughtHeadline, thoughtStreamText, thoughtTitle } from '../src/components/timeline/ThoughtBlock';

it('keeps the underscores inside a name and drops only emphasis marks', () => {
  expect(thoughtTitle('Checking MONTH_DAYS against leap years')).toBe('Checking MONTH_DAYS against leap years');
  expect(thoughtTitle('**Fixing parse_date** first')).toBe('Fixing parse_date');
  expect(thoughtTitle('This is _really_ the __last__ one')).toBe('This is really the last one');
  expect(thoughtTitle('snake_case and __dunder__ names')).toBe('snake_case and dunder names');
  expect(thoughtTitle('a *b* and **c** and ***d***')).toBe('a b and c and d');
});

it('keeps code spans as written, without their backticks', () => {
  expect(thoughtTitle('Reading `MONTH_DAYS[2]` and `__init__`')).toBe('Reading MONTH_DAYS[2] and __init__');
  expect(thoughtTitle('Use ``a `b` c`` here')).toBe('Use a `b` c here');
});

it('drops heading and quote marks and folds lines', () => {
  expect(thoughtTitle('## Plan\n> check the_end\nthen go')).toBe('Plan check the_end then go');
  expect(thoughtTitle('a stray ` backtick')).toBe('a stray backtick');
});

it('shortens a long thought to 140 characters', () => {
  const title = thoughtTitle('x'.repeat(200));
  expect(title).toHaveLength(141);
  expect(title.endsWith('…')).toBe(true);
});

it('tracks the latest bold section or paragraph in liveThoughtHeadline without flickering mid-heading', () => {
  const headed1 = liveThoughtHeadline('**Inspecting CSS**\nchecking margins\n\n**Fixing wrapping**\nadding wbr');
  const headed2 = liveThoughtHeadline('**Inspecting CSS**\nchecking margins\n\n**Fixing wrapping**\nadding wbr and testing');
  expect(headed1.title).toBe('Fixing wrapping');
  expect(headed1.phase).toBe(headed2.phase);

  const plain1 = liveThoughtHeadline('第一段先看文件结构。\n\n第二段排查长路径为什么换行留白');
  const plain2 = liveThoughtHeadline('第一段先看文件结构。\n\n第二段排查长路径为什么换行留白，顺便检查移动端');
  expect(plain1.title).toBe('第二段排查长路径为什么换行留白');
  expect(plain1.phase).toBe(plain2.phase);
});

it('formats a clean line-broken tail in thoughtStreamText for smooth scrolling', () => {
  const tail = thoughtStreamText('**Step 1**\nCheck `markdown.ts`.\n\n**Step 2**\nVerify _mobile_ and desktop.');
  expect(tail).toBe('Step 1\nCheck markdown.ts.\nStep 2\nVerify mobile and desktop.');
});
