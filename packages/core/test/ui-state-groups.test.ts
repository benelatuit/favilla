import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { readUiState, writeUiState } from '../src/config/ui-state';

describe('ui-state sessionGroups persistence', () => {
  let prevHome: string | undefined;
  let tmpHome: string;

  beforeEach(() => {
    prevHome = process.env.FAVILLA_HOME;
    tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'favilla-ui-groups-'));
    process.env.FAVILLA_HOME = tmpHome;
  });

  afterEach(() => {
    if (prevHome === undefined) delete process.env.FAVILLA_HOME;
    else process.env.FAVILLA_HOME = prevHome;
    fs.rmSync(tmpHome, { recursive: true, force: true });
  });

  it('persists, deduplicates, and sanitizes partial session fold-groups', () => {
    const saved = writeUiState({
      folder: 'C:/work/alpha',
      sessionGroups: [
        {
          id: 'sg_1',
          folder: 'c:/work/alpha',
          title: '  音频重构实验  ',
          sessionIds: ['s1', 's2', 's1', ''],
          folded: true,
          created: 1700000000000,
        },
        {
          id: 'sg_empty',
          folder: 'c:/work/alpha',
          sessionIds: [],
          folded: true,
          created: 1700000000001,
        },
        { id: '', folder: 'c:/work/alpha', sessionIds: ['s3'], folded: false, created: 1 },
      ],
    });

    expect(saved.sessionGroups).toEqual([
      {
        id: 'sg_1',
        folder: 'c:/work/alpha',
        title: '音频重构实验',
        sessionIds: ['s1', 's2'],
        folded: true,
        created: 1700000000000,
      },
    ]);
    expect(readUiState().sessionGroups).toEqual(saved.sessionGroups);
  });
});
