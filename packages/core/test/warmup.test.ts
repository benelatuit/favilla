import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { expect, it, vi } from 'vitest';
import { warmOrigin, resetWarmOriginsForTest } from '../src/net/http';
import { startServer } from '../src/server/server';
import { OpenAIChatAdapter } from '../src/providers/openai-chat';
import * as code from '../src/tools/codesearch';
import { draftSessionFixture, usage } from './draft-session-fixture';

it('warms only the provider origin and shares pre-session leads with a live session until a file changes', async () => {
  const heads: string[] = [];
  const remote = http.createServer((req,res) => { if (req.method === 'HEAD') heads.push(req.url!); res.writeHead(405).end(); });
  await new Promise<void>(r => remote.listen(0,'127.0.0.1',r));
  const url = `http://127.0.0.1:${(remote.address() as AddressInfo).port}/v1`;
  const f = draftSessionFixture(url);
  const api = await startServer({runtime:f.rt, token:'draft'});
  const search = vi.spyOn(code,'searchCode');
  vi.spyOn(OpenAIChatAdapter.prototype,'stream').mockResolvedValue({stop:'end',usage,parts:[{type:'text',text:'Done.'}]});
  const text = 'Find the function draftLookup in parser.ts';
  const file = path.join(f.cwd,'parser.ts');
  const post = async (body: object) => {
    const res = await fetch(`${api.url}api/warmup`,{method:'POST',headers:{Authorization:'Bearer draft','Content-Type':'application/json'},body:JSON.stringify(body)});
    expect(res.status).toBe(200); return await res.json();
  };
  try {
    resetWarmOriginsForTest();
    expect(await warmOrigin(url,false)).toBe(true);
    expect(await warmOrigin(url+'/models',false)).toBe(false);
    expect(heads).toEqual(['/']); resetWarmOriginsForTest();
    fs.writeFileSync(file,'export function draftLookup() { return 1; }\n');
    expect(await post({cwd:f.cwd,model:'fake/m1',text})).toEqual({ok:true,indexWarmed:true,lookAheadCached:true,originWarmed:true});
    const session = await f.rt.start({cwd:f.cwd});
    expect(await post({sessionId:session.id,text})).toEqual({ok:true,indexWarmed:true,lookAheadCached:true,originWarmed:false});
    await session.send(text);
    expect(JSON.stringify(session.messages)).toContain("Where this request's words appear");
    expect(search).toHaveBeenCalledTimes(1);
    fs.writeFileSync(file,'export function draftLookup() { return 12345; }\n');
    fs.utimesSync(file,new Date(),new Date(Date.now()+2000));
    await session.warmupDraft(text); expect(search).toHaveBeenCalledTimes(2);
    expect(await post({cwd:path.join(f.cwd,'missing'),model:'missing/x',text})).toEqual({ok:true,indexWarmed:false,lookAheadCached:false,originWarmed:false});
  } finally { vi.restoreAllMocks(); await api.close(); await f.close(); remote.closeAllConnections(); await new Promise<void>(r=>remote.close(()=>r())); }
}, 20_000);
