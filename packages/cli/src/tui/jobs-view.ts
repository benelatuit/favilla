import { useEffect } from 'react';
import type { Message, Session } from '@favilla/core';
import type { Picker } from './views';
import { t } from './i18n';

export function shellWakeBanner(message: Message): string | undefined {
  if (message.role !== 'user' || message.origin !== 'harness') return;
  for (const part of message.parts) {
    const id = part.type === 'text' && part.text.startsWith('<harness-note>') &&
      /(?:^<harness-note>|\n\n)The background command (job_[\w-]+)\b/.exec(part.text)?.[1];
    if (id) return t('── Background shell {id} returned · continuing ──', { id: `(${id})` });
  }
}

type Refresh = () => Promise<string[] | null>;
export interface PagerPage { title: string; lines: string[]; start: 'top' | 'end'; refresh?: Refresh }
export type OpenPager = (title: string, lines: string[], start?: PagerPage['start'], refresh?: Refresh) => void;

/** Only one outstanding read. A closed/replaced pager ignores late output. */
export function useJobOutput(refresh: Refresh | undefined, update: React.Dispatch<React.SetStateAction<PagerPage | null>>) {
  useEffect(() => {
    if (!refresh) return;
    let closed = false;
    let timer: NodeJS.Timeout;
    async function tick() {
      try {
        const lines = await refresh!();
        if (closed || !lines) return;
        update(page => page?.refresh === refresh && page ? { ...page, lines } : page);
        timer = setTimeout(tick, 750);
      } catch (error) {
        if (!closed) update(page => page?.refresh === refresh && page ? { ...page, lines: [...page.lines, String(error)], refresh: undefined } : page);
      }
    }
    timer = setTimeout(tick, 750);
    return () => { closed = true; clearTimeout(timer); };
  }, [refresh, update]);
}

export function openJobs(session: Session, pick: (picker: Picker) => void, pager: OpenPager, notice: (level: 'info' | 'warn', text: string) => void) {
  const jobs = session.shellJobs();
  if (!jobs.length) return notice('info', t('No background shell jobs.'));
  pick({ title: t('Background shell jobs'), options: jobs.map((j, i) => ({ label: `${j.jobId} · ${j.command ?? j.lastLine}`, detail: t(j.state), value: String(i) })), onPick: index => {
    const job = jobs[Number(index)];
    const { ownerSessionId: owner, jobId: id } = job;
    pick({ title: `${id} · ${job.command ?? job.lastLine}`, options: [{ label: t('View output'), value: 'output' },
      ...(job.state === 'running' ? [{ label: t('Stop command'), value: 'stop' }] : [])], onPick: async action => {
      if (action === 'stop') {
        const status = session.stopShellJob(owner, id);
        notice(status === 'accepted' ? 'info' : 'warn', status === 'accepted' ? t('Stop requested.') : t('This command is no longer running.'));
        return;
      }
      let ended = false;
      const read = async () => {
        if (ended) return null;
        const tail = await session.shellJobOutput(owner, id, 250, 65536);
        ended = tail?.state !== 'running';
        return [job.command ?? id, t(tail?.state ?? 'unavailable'), '', ...(tail?.output || t('No output yet.')).split(/\r?\n/)];
      };
      try { pager(id, await read() ?? [], 'end', ended ? undefined : read); }
      catch (error) { notice('warn', String(error)); }
    } });
  } });
}
