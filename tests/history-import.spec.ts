import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, appendFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { Session } from '@deepseek-ai/dsh-session-store'
import { checkSessionLog, type SessionEvent, type SessionHeader, type SessionId } from '@deepseek-ai/dsh-session'
import { ArraySessionData } from '@deepseek-ai/dsh-session-data'

function createSession(id: SessionId, events?: SessionEvent[], header?: SessionHeader) {
  const log = checkSessionLog(id, header, events, undefined, 'snapshot')
  return Session.fromData(new ArraySessionData(log, {} as never), { mode: events ? 'restore' : 'create' })
}
import { NativeHistoryReader, readLines, decodeRecord, HISTORY_LINE_LIMIT } from '../data/build/dist/host/cli-adapters/native-history-reader.js'
import { appendHistoryPage } from '../data/build/dist/host/cli-adapters/history-native-projection.js'
import { HistoryImportService } from '../data/build/dist/host/cli-adapters/history-import.js'

const row=(id:string,text:string)=>({type:'user',uuid:id,sessionId:'claude-original',cwd:'/tmp',timestamp:'2026-11-15',message:{role:'user',content:[{type:'text',text}]}})
async function fixture() {
 const root=await mkdtemp(join(tmpdir(),'codingns-history-'))
 await mkdir(join(root,'projects','project'),{recursive:true});await mkdir(join(root,'sessions','2026'),{recursive:true})
 const file=join(root,'projects','project','old.jsonl')
 await writeFile(file,JSON.stringify(row('u1','remember marker'))+'\n'+JSON.stringify({type:'assistant',uuid:'a1',sessionId:'claude-original',cwd:'/tmp',message:{role:'assistant',content:[{type:'tool_use',id:'t1',name:'Bash',input:{command:'touch NEVER_EXECUTE'}}]}})+'\n')
 const reader=new NativeHistoryReader({'claude-code':root,codex:root})
 return {root,file,reader}
}
test('bounded reader preserves partial tails and rejects malformed and oversized records',async()=>{
 const f=await fixture();try{
  let page=await readLines(f.file,0);const end=page.offset
  await appendFile(f.file,'{"type":"user"');page=await readLines(f.file,end);assert.equal(page.offset,end);assert.equal(page.partial,true)
  await appendFile(f.file,'}\n');page=await readLines(f.file,end);assert.equal(page.lines.length,1)
  await writeFile(f.file,'bad\n');await assert.rejects(readLines(f.file,0),/损坏 JSON/)
  await writeFile(f.file,'x'.repeat(HISTORY_LINE_LIMIT+1));await assert.rejects(readLines(f.file,0),/32 MiB/)
 }finally{await rm(f.root,{recursive:true,force:true})}
})
test('Claude and Codex discovery and canonical history never emit executable tool calls',async()=>{
 const f=await fixture();try{
  await writeFile(join(f.root,'sessions','2026','rollout.jsonl'),[
   {type:'session_meta',payload:{id:'codex-original',cwd:'/tmp'}},
   {type:'event_msg',payload:{type:'user_message',message:'duplicate'}},
   {type:'response_item',payload:{type:'message',role:'user',content:[{type:'input_text',text:'hello'}]}},
   {type:'response_item',payload:{type:'function_call',call_id:'call1',name:'exec_command',arguments:'rm -rf DO_NOT_RUN'}},
  ].map(JSON.stringify).join('\n')+'\n')
  for(const agent of ['claude-code','codex'] as const){const discovery=await f.reader.discover(agent);assert.equal(discovery.candidates.length,1);const page=await f.reader.page(discovery.candidates[0]!,0);assert.equal(page.messages.length,2);const s=createSession(`history-${agent}` as never);assert.equal(appendHistoryPage(s as never,'source',agent,page.messages),2);assert.equal(appendHistoryPage(s as never,'source',agent,page.messages),0)
   assert.equal(Array.from({length:s.seq},(_,i)=>s.eventAt(i as never)!).filter(e=>e.type === 'step/start').length,0)
   for(let i=0;i<s.seq;i++){const e=s.eventAt(i as never)!;assert.ok(!['tool/call','tool/result'].includes(e.type));assert.ok(!JSON.stringify(e).includes('"type":"tool-call"'))}
   const events=Array.from({length:s.seq},(_,i)=>s.eventAt(i as never)!);const restored=createSession(s.id,events,s.header);assert.equal(restored.seq,s.seq+1);assert.equal(appendHistoryPage(restored as never,'source',agent,page.messages),0)
  }
  assert.equal(decodeRecord('claude-code',{...row('side','skip'),isSidechain:true},0).length,0)
 }finally{await rm(f.root,{recursive:true,force:true})}
})
test('durable import deduplicates, syncs increments, rejects rewrites and binds native resume identity',async()=>{
 const f=await fixture();let service:HistoryImportService|undefined
 try{
  const session=createSession('dsh-target' as never), bindings=new Map<string,any>();let flushFail=false,locked=false
  const registry={releaseHistorySession:()=>{},providerHistoryOwner:(agent:string,pid:string,except:string)=>[...bindings].find(([id,v])=>id!==except&&v.adapterId===agent&&v.providerSessionId===pid)?.[0],getSession:(id:string)=>bindings.get(id)??{adapterId:'dsh'},setSession:(id:string,value:any)=>bindings.set(id,value),flushSessionBindings:async()=>{},listSessions:async()=>[...bindings].map(([dshSessionId,v])=>({dshSessionId,...v})),withHistoryImport:async(_id:string,task:()=>Promise<any>)=>{if(locked)throw new Error('busy');locked=true;try{return await task()}finally{locked=false}}}
  const native={maintainHistory:async(_id:string,task:()=>Promise<any>)=>task(),ensure:async(id:string)=>id,get:()=>session,formatVersion:()=>4,flush:async()=>{if(flushFail)throw new Error('flush failed')}}
  const make=()=>new HistoryImportService(native as never,registry as never,f.reader,join(f.root,'state'))
  service=make();const source=(await service.discover('claude-code')).sessions[0]!
  flushFail=true;await assert.rejects(service.sync(source.key,'dsh-target'),/flush failed/);const seq=session.seq
  flushFail=false;let result=await service.sync(source.key,'dsh-target');assert.equal(session.seq,seq);assert.equal(result.imported,0);assert.equal(result.complete,true)
  assert.equal(bindings.get('dsh-target').providerSessionId,'claude-original')
  await assert.rejects(service.sync(source.key,'another-target'),/已导入/)
  service.close();service=make();assert.equal(service.binding('dsh-target')?.providerSessionId,'claude-original');assert.equal((await service.sync(source.key,'dsh-target')).imported,0)
  await appendFile(f.file,JSON.stringify(row('u2','new'))+'\n');await assert.rejects(service.beforeTurn('dsh-target'),/有变化/)
  result=await service.sync(source.key,'dsh-target');assert.equal(result.imported,1)
  await service.beforeTurn('dsh-target');await assert.rejects(service.sync(source.key,'dsh-target'),/正在续接/);assert.equal((await service.discover('claude-code')).sessions[0]?.targetSessionId,'dsh-target');await appendFile(f.file,JSON.stringify(row('u3','live already displayed'))+'\n');service.driverFinished('dsh-target',true);await service.afterTurn('dsh-target');assert.equal((await service.sync(source.key,'dsh-target')).imported,0)
  await service.beforeTurn('dsh-target');service.close();service=make();await appendFile(f.file,JSON.stringify(row('u4','unseen after crash'))+'\n');await assert.rejects(service.beforeTurn('dsh-target'),/先完成/);await service.afterTurn('dsh-target');assert.equal(service.status('dsh-target')?.dirty,1);await assert.rejects(service.sync(source.key,'dsh-target'),/中断/)
  service.close();await rm(join(f.root,'state'),{recursive:true,force:true});service=make();await service.discover('claude-code');await service.sync(source.key,'dsh-target')
  const content=(await import('node:fs/promises')).readFile;await writeFile(f.file,(await content(f.file,'utf8')).replace('remember marker','rewritten markr'));await assert.rejects(service.sync(source.key,'dsh-target'),/前缀已改变/)
 }finally{service?.close();await rm(f.root,{recursive:true,force:true})}
})

for (const version of ['0.3.0-rc.1','0.3.0-rc.2','0.3.0-rc.3','0.3.0-rc.4','0.3.0-rc.5', '0.4.0-rc.1']) test('maintenance reconciles cached turns on '+version,async()=>{
 const {maintainNativeHistory}=await import('../data/build/dist/host/cli-adapters/history-maintenance.js')
 const session=createSession('maintenance-test' as never)
 const agent={session,phase:{kind:'idle',lastTurn:0},async runMaintenance<T>(job:(signal:AbortSignal)=>Promise<T>){const reserved={kind:'maintenance',lastTurn:this.phase.lastTurn};this.phase=reserved;try{return await job(new AbortController().signal)}finally{this.phase={kind:'idle',lastTurn:reserved.lastTurn}}}}
 for (const unsupported of [undefined,'0.2.2-rc.4','0.3.0-rc.6']) await assert.rejects(maintainNativeHistory(agent,unsupported,async()=>assert.fail()),/禁止写入/)
 await assert.rejects(maintainNativeHistory(agent,version,async()=>{appendHistoryPage(session as never,'k','codex',[{id:'old',role:'user',text:'old',timestamp:''}]);throw new Error('flush')}),/flush/)
 assert.equal(agent.phase.lastTurn,1)
 await maintainNativeHistory(agent,version,async()=>{appendHistoryPage(session as never,'k','codex',[{id:'new',role:'assistant',text:'new',timestamp:''}])})
 assert.equal(agent.phase.lastTurn,1)
 agent.phase.lastTurn=99;await assert.rejects(maintainNativeHistory(agent,version,async()=>{}),/运行状态/)
})

test('Codex releases only idle imported session processes',async()=>{
 const {CodexAppServerDriver}=await import('../data/build/dist/host/cli-adapters/codex-driver.js')
 const driver=new CodexAppServerDriver();let disposed=0
 const rpc={async disposeAndWait(){disposed++}}, session={rpc,turnId:'active',pendingPermissions:new Map(),pendingQuestions:new Map()}
 const internal=driver as any;internal.sessions.set('imported',session);internal.processes.add(rpc)
 await assert.rejects(driver.releaseIdleSession('imported'),/尚未空闲/);assert.equal(disposed,0)
 session.turnId=null as any;await driver.releaseIdleSession('imported');assert.equal(disposed,1);assert.equal(internal.sessions.size,0);assert.equal(internal.processes.size,0);await driver.releaseIdleSession('imported');assert.equal(disposed,1)
})

test('history groups survive page splits and cold restore without fake execution turns',async()=>{
 const {createHistoryDefinition,historyTime}=await import('../data/build/dist/client/history-conversation.js')
 const {historyTitle}=await import('../data/build/dist/shared/contracts/history-display.js')
 const session=createSession('grouped-history' as never)
 const m=(id:string,role:'user'|'assistant',text:string)=>({id,role,text,timestamp:'2026-11-15T15:00:35.559Z'})
 appendHistoryPage(session as never,'source','codex',[m('u','user','分析这个项目'),m('a','assistant','开始分析')])
 const restored=createSession(session.id,Array.from({length:session.seq},(_,i)=>session.eventAt(i as never)!),session.header)
 appendHistoryPage(restored as never,'source','codex',[m('b','assistant','分析结果'),m('u2','user','继续'),m('c','assistant','好的')])
 const records=Array.from({length:restored.seq},(_,i)=>restored.eventAt(i as never)!).filter(e=>e.type==='plugin:codingns/history-message') as any[]
 assert.equal(records.length,5);assert.equal(records[0].data.group,records[2].data.group);assert.notEqual(records[2].data.group,records[3].data.group)
 const def=createHistoryDefinition(), first={event:records[0],role:'start',location:{kind:'session'}} as any
 let state=def.start({} as any,first,{} as any)
 for (const event of records.slice(1,3)) state=def.update({state} as any,{event} as any)
 const view=def.buildViewNode!({state,key:'test',id:'u',start:first,matches:[first]} as any) as any
 assert.equal(view.data.length,3);assert.equal(view.location.kind,'session');assert.equal(view.data[0].message.text,'分析这个项目')
 assert.equal(historyTitle('<environment_context>machine</environment_context>'),'')
 assert.equal(historyTitle('  分析\n这个项目  '),'分析 这个项目')
 assert.ok(historyTime('2026-11-15T15:00:35.559Z','zh-CN').includes('2026'));assert.equal(historyTime('invalid'),'')
 assert.ok(!records.some(e=>JSON.stringify(e.data.message.text).includes('[历史 ·')))
})


test('released DSH assembler accepts history admission and incremental records',async()=>{
 const {register}=await import('node:module')
 register('./dsh-conversation-source-loader.mjs',import.meta.url)
 const {ConversationNodeAssembler}=await import('@deepseek-ai/dsh-client-ui-conversation/src/client/conversation/assembler.ts')
 const {registerHistoryConversationUi}=await import('../data/build/dist/client/history-conversation.js')
 const definitions:any[]=[]
 const dispose=registerHistoryConversationUi({uiConversation:{events:{register(def:any){definitions.push(def);return()=>{}}}},slots:{entries:()=>[],inject:()=>()=>{}}} as any)
 const assembler=new ConversationNodeAssembler({entries:()=>definitions,fallbackEntry:()=>undefined} as any,{entries:()=>[]} as any)
 const session=createSession('assembler-history' as never)
 const message=(id:string,role:'user'|'assistant')=>({id,role,text:id,timestamp:'2026-11-15T15:00:35Z'})
 appendHistoryPage(session as never,'source','codex',[message('question','user'),message('answer','assistant')])
 const entries=()=>Array.from({length:session.seq},(_,i)=>({event:session.eventAt(i as never)!})) as any
 assembler.replaceWindow(entries(),false)
 assert.doesNotThrow(()=>assembler.flush())
 const oldSeq=session.seq
 appendHistoryPage(session as never,'source','codex',[message('followup','user')])
 for(const entry of entries().slice(oldSeq)) assembler.append(entry)
 assert.doesNotThrow(()=>assembler.flush())
 dispose()
})

test('source-first import creates in original cwd, retries one target, exposes binding and syncs increments',async()=>{
 for(const agent of ['claude-code','codex'] as const){
  const f=await fixture();let service:HistoryImportService|undefined
  try{
   const cwd=join(f.root,'original-project');await mkdir(cwd)
   const file=agent==='claude-code'?f.file:join(f.root,'sessions','2026','auto.jsonl')
   const record=(id:string,text:string)=>agent==='claude-code'?{...row(id,text),cwd}:{type:'response_item',timestamp:'2026-11-15',payload:{id,type:'message',role:'user',content:[{type:'input_text',text}]}}
   await writeFile(file,(agent==='codex'?JSON.stringify({type:'session_meta',payload:{id:'codex-auto',cwd}})+'\n':'')+JSON.stringify(record('u1','原始项目历史'))+'\n')
   const sessions=new Map<string,any>(),bindings=new Map<string,any>(),created:string[]=[],attached:string[]=[];let failAttach=true
   const registry={providerHistoryOwner:()=>undefined,getSession:(id:string)=>bindings.get(id)??{adapterId:'dsh'},setSession:(id:string,v:any)=>bindings.set(id,v),flushSessionBindings:async()=>{},withHistoryImport:async(_id:string,task:any)=>task()}
   const native={ensure:async(id:string,path:string)=>{assert.equal(path,cwd);if(!sessions.has(id)){sessions.set(id,createSession(id as never));created.push(id)}return id},get:(id:string)=>sessions.get(id),formatVersion:()=>4,maintainHistory:async(_id:string,task:any)=>task(),flush:async()=>{},attachHistoryWorkspace:async(id:string,path:string)=>{assert.equal(path,cwd);if(failAttach)throw Error('attach unavailable');attached.push(id)}}
   const make=()=>new HistoryImportService(native as never,registry as never,f.reader,join(f.root,'auto-state'))
   service=make();const source=(await service.discover(agent)).sessions[0]!
   assert.equal(source.targetSessionId,undefined)
   await assert.rejects(service.sync(source.key,undefined),/attach unavailable/)
   failAttach=false;service.close();service=make()
   const result=await service.sync(source.key,undefined)
   assert.equal(result.complete,true);assert.equal(created.length,1);assert.equal(attached[0],result.sessionId)
   assert.equal((await service.discover(agent)).sessions[0]!.targetSessionId,result.sessionId)
   assert.equal((await service.sync(source.key,undefined)).imported,0)
   await appendFile(file,JSON.stringify(record('u2','增量消息'))+'\n')
   assert.equal((await service.sync(source.key,undefined)).imported,1);assert.equal(created.length,1)
   const events=Array.from({length:sessions.get(result.sessionId).seq},(_,i)=>sessions.get(result.sessionId).eventAt(i))
   assert.equal(events.filter(e=>e.type==='plugin:codingns/history-message').length,2)
   assert.equal(events.filter(e=>e.type==='step/start'||e.type==='tool/call').length,0)
   // Pause between real persisted pages, then reopen the service without a new scan.
   await appendFile(file,Array.from({length:600},(_,i)=>JSON.stringify(record('bulk'+i,'批量历史 '+i))).join('\n')+'\n')
   let release!:()=>void, entered!:()=>void
   const gate=new Promise<void>(resolve=>{release=resolve}), firstPage=new Promise<void>(resolve=>{entered=resolve})
   const job=service.startSync(source.key,async()=>{entered();await gate})
   await firstPage
   assert.equal(service.startSync(source.key).id,job.id)
   assert.equal(service.imported().sessions[0]!.targetSessionId,result.sessionId)
   const committed=service.status(result.sessionId)!.offset
   service.pauseJob(job.id);release()
   const wait=async()=>{for(let i=0;i<1000&&service!.jobStatus()?.state==='running';i++)await new Promise(resolve=>setTimeout(resolve,1));return service!.jobStatus()!}
   assert.equal((await wait()).state,'paused');assert.equal(service.status(result.sessionId)!.offset,committed)
   service.close();service=make()
   assert.equal(service.imported().sessions[0]!.complete,false)
   service.startSync(source.key);assert.equal((await wait()).state,'complete')
   assert.equal(created.length,1)
   assert.equal(Array.from({length:sessions.get(result.sessionId).seq},(_,i)=>sessions.get(result.sessionId).eventAt(i)).filter(e=>e.type==='plugin:codingns/history-message').length,602)
   service.startSync(source.key);assert.equal((await wait()).imported,0)
   const bridge = native as any
   bridge.historyTargetDeleted=async()=>{throw Error('storage unavailable')}
   assert.equal((await service.discover(agent)).sessions[0]!.targetSessionId,result.sessionId)
   bridge.historyTargetDeleted=async()=>false
   assert.equal((await service.importedPage()).sessions.length,1)
   await service.beforeTurn(result.sessionId)
   service.close();service=make()
   sessions.delete(result.sessionId);bindings.delete(result.sessionId)
   bridge.historyTargetDeleted=async(id:string)=>!sessions.has(id)
   assert.equal((await service.importedPage()).sessions.length,0)
   await assert.rejects(service.sync(source.key,undefined),/已删除/)
   assert.equal(service.status(result.sessionId)?.dirty,1)
   assert.equal((await service.discover(agent)).sessions[0]!.targetSessionId,undefined)
   assert.equal(service.status(result.sessionId),null)
   failAttach=true
   await assert.rejects(service.sync(source.key,undefined),/attach unavailable/)
   assert.notEqual(created[1],result.sessionId)
   service.close();service=make();failAttach=false
   service.startSync(source.key);assert.equal((await wait()).state,'complete')
   assert.equal(service.imported().sessions[0]!.targetSessionId,created[1])
   const restored=sessions.get(created[1]!)
   assert.equal(Array.from({length:restored.seq},(_,i)=>restored.eventAt(i)).filter(e=>e.type==='plugin:codingns/history-message').length,602)
   assert.equal((await service.sync(source.key,undefined)).imported,0)
   assert.equal(created.length,2)
   await rm(cwd,{recursive:true})
   service.startSync(source.key);assert.equal((await wait()).state,'failed');assert.match(service.jobStatus()!.error!,/原始工作目录不存在/)
   assert.equal(created.length,2)
  }finally{service?.close();await rm(f.root,{recursive:true,force:true})}
 }
})

test('workspace grouping keeps identical names separate, supports filtering and condenses scan warnings',async()=>{
 const {historyWorkspaces,historyWarnings}=await import('../data/build/dist/client/history-workspaces.js')
 const row=(key:string,cwd:string,modifiedAt:number)=>({key,cwd,modifiedAt,agent:'codex' as const,title:'测试标题',providerSessionId:key})
 const rows=[row('old','/projects/a/app',1),row('other','/projects/b/app',2),row('new','/projects/a/app',3)]
 const groups=historyWorkspaces(rows)
 assert.equal(groups.length,2);assert.equal(groups[0].name,'app');assert.equal(groups[1].name,'app')
 assert.deepEqual(groups[0].rows.map(r=>r.key),['new','old'])
 assert.equal(historyWorkspaces(rows,'/projects/b').length,1)
 assert.deepEqual(historyWorkspaces(rows,'new')[0].rows.map(r=>r.key),['new'])
 assert.equal(rows[0].key,'old')
 assert.deepEqual(historyWarnings(['重复来源','重复来源','读取失败']),[{message:'重复来源',count:2},{message:'读取失败',count:1}])
})

test('injected Codex app events are not titles; discovery selects the following human prompt',async()=>{
 const {historyTitle,isHistoryContext}=await import('../data/build/dist/shared/contracts/history-display.js')
 const internal='<external_codex_apps_open_page>\n{"page_id":null}\n</external_codex_apps_open_page>'
 assert.equal(isHistoryContext(internal),true);assert.equal(historyTitle(internal),'')
 assert.equal(historyTitle('请解释 external_codex_apps_open_page 的作用'),'请解释 external_codex_apps_open_page 的作用')
 const f=await fixture();try{
  const file=join(f.root,'sessions','2026','title.jsonl')
  const msg=(text:string)=>({type:'response_item',payload:{type:'message',role:'user',content:[{type:'input_text',text}]}})
  await writeFile(file,[{type:'session_meta',payload:{id:'real-title',cwd:'/tmp'}},msg(internal),msg('分析这个项目的结构')].map(JSON.stringify).join('\n')+'\n')
  assert.equal((await f.reader.discover('codex')).candidates[0].title,'分析这个项目的结构')
 }finally{await rm(f.root,{recursive:true,force:true})}
})

test('automatic import reads all pages sequentially, pauses, and stops on incomplete tails',async()=>{
 const {runHistoryImport}=await import('../data/build/dist/shared/contracts/history-import-runner.js')
 const result=(offset:number,complete=false)=>({sessionId:'same',offset,sourceBytes:300,imported:1,complete})
 let calls=0,active=0,peak=0,total=0
 const run=()=>runHistoryImport({signal:new AbortController().signal,paused:()=>false,progress:(_r,n)=>{total=n},page:async()=>{active++;peak=Math.max(peak,active);await Promise.resolve();active--;return result(++calls*100,calls===3)}})
 assert.equal((await run()).state,'complete');assert.equal(calls,3);assert.equal(peak,1);assert.equal(total,3)
 let pause=false;calls=0
 assert.equal((await runHistoryImport({signal:new AbortController().signal,paused:()=>pause,progress:()=>{pause=true},page:async()=>{calls++;return result(100)}})).state,'paused');assert.equal(calls,1)
 calls=0
 assert.equal((await runHistoryImport({signal:new AbortController().signal,paused:()=>false,progress:()=>{},page:async()=>{calls++;return result(100)}})).state,'waiting');assert.equal(calls,2)
 const controller=new AbortController();controller.abort()
 await assert.rejects(runHistoryImport({signal:controller.signal,paused:()=>false,progress:()=>{},page:async()=>{throw Error('must not run')}}),{name:'AbortError'})
})

test('historical tools are grouped in one collapsed area per displayed turn',async()=>{
 const {HistoryView}=await import('../data/build/dist/client/history-conversation.js')
 const {createElement}=await import('react');const {renderToStaticMarkup}=await import('react-dom/server')
 const row=(id:string,text:string)=>({id,group:'turn1',agent:'codex',message:{id,role:'assistant' as const,text,timestamp:'2026-11-15T15:00:00Z'}})
 const html=renderToStaticMarkup(createElement(HistoryView,{node:{data:[row('a','正常回复'),row('t1','[历史工具记录 · 只读，不执行] read\narguments'),row('t2','[历史工具记录 · 只读，不执行] result\noutput')]}}))
 assert.equal((html.match(/data-codingns-history-tools/g)||[]).length,1)
 assert.ok(html.includes('工具记录 · 2 条'));assert.ok(!html.includes(' open='));assert.ok(html.includes('正常回复'))
})

test('imported assistant Markdown uses native bold, table, list and code rendering',async()=>{
 const {HistoryView}=await import('../data/build/dist/client/history-conversation.js')
 const {createElement}=await import('react');const {renderToStaticMarkup}=await import('react-dom/server')
 const text='已安装 **DSH App**。\n\n| Agent | 状态 |\n| --- | --- |\n| Codex | 完成 |\n\n- 第一项\n- 第二项\n\n```js\nconst ready = true;\n```\n\n[unsafe](javascript:alert(1))\n\n<script>alert(1)</script>'
 const html=renderToStaticMarkup(createElement(HistoryView,{node:{data:[{id:'md',group:'turn',agent:'codex',message:{id:'md',role:'assistant',text,timestamp:'2026-11-16T00:00:00Z'}}]},t:key=>key}))
 assert.ok(html.includes('<strong>DSH App</strong>'));assert.ok(html.includes('<table'));assert.ok(html.includes('<th'));assert.ok(html.includes('<li>'));assert.ok(html.includes('<pre'));assert.ok(html.includes('ready'))
 assert.ok(!html.includes('href="javascript:'));assert.ok(!html.includes('<script>'))
})

test('large records preserve exact UTF-8/CRLF cursors and leave incomplete tails for retry',async()=>{
 const f=await fixture();try{
  const first=JSON.stringify(row('unicode','中'.repeat(24000)))+'\r\n'
  const large=JSON.stringify({type:'response_item',payload:{type:'message',role:'user',content:[{type:'input_text',text:'图片后仍有历史'},{type:'input_image',image_url:'A'.repeat(6*1024*1024)}]}})+'\n'
  const tail=JSON.stringify(row('tail','下一步'))
  await writeFile(f.file,first+large+tail.slice(0,-1))
  const page=await readLines(f.file,0)
  assert.equal(page.lines.length,2);assert.equal(page.lines[0].end,Buffer.byteLength(first));assert.equal(page.offset,Buffer.byteLength(first+large))
  assert.equal(page.lines[0].value.message.content[0].text,'中'.repeat(24000))
  let next=await readLines(f.file,page.offset);assert.equal(next.offset,page.offset);assert.equal(next.partial,true)
  await appendFile(f.file,'}\n');next=await readLines(f.file,page.offset)
  assert.equal(next.lines.length,1);assert.equal(next.lines[0].value.uuid,'tail');assert.equal(next.offset,Buffer.byteLength(first+large+tail+'\n'))
 }finally{await rm(f.root,{recursive:true,force:true})}
})

test('Codex repairs a legacy binding from the indexed head and follows only the referenced prefix', async () => {
  const { DatabaseSync } = await import('node:sqlite')
  const { realpath } = await import('node:fs/promises')
  const f = await fixture()
  let service: HistoryImportService | undefined
  try {
    const root = await realpath(f.root), dir = join(root, 'sessions', '2026')
    const id = '11111111-1111-7111-8111-111111111111'
    const baseId = '22222222-2222-7222-8222-222222222222'
    const headId = '33333333-3333-7333-8333-333333333333'
    const old = join(dir, `rollout-2026-11-16T00-00-01-${id}.jsonl`)
    const base = join(dir, `rollout-2026-11-16T00-00-02-${id}_${baseId}.jsonl`)
    const head = join(dir, `rollout-2026-11-16T00-00-03-${id}_${headId}.jsonl`)
    const meta = (payload = {}) => JSON.stringify({ type: 'session_meta', payload: { id, cwd: root, history_mode: 'paginated', ...payload } }) + '\n'
    const msg = (id: string, text: string) => JSON.stringify({
      type: 'response_item', payload: { id, role: 'user', content: [{ type: 'input_text', text }] },
    }) + '\n'
    await writeFile(old, meta() + msg('same', 'already imported'))
    const session = createSession('original-target' as never)
    let binding: any = { adapterId: 'dsh' }
    const registry = {
      providerHistoryOwner: () => undefined,
      getSession: () => binding,
      setSession: (_id: string, value: unknown) => { binding = value },
      flushSessionBindings: async () => {},
      withHistoryImport: async (_id: string, task: () => Promise<unknown>) => task(),
      releaseHistorySession: async () => {},
    }
    const native = {
      ensure: async (id: string) => id, get: () => session, formatVersion: () => 4,
      maintainHistory: async (_id: string, task: () => Promise<unknown>) => task(), flush: async () => {},
    }
    service = new HistoryImportService(native as never, registry as never, f.reader, join(root, 'chain-state'))
    const { key } = (await service.discover('codex')).sessions[0]!
    assert.equal((await service.sync(key, 'original-target')).imported, 1)
    const prefix = meta() + msg('same', 'already imported') + msg('base', 'base message')
    await writeFile(base, prefix + msg('past-cut', 'discarded base suffix'))
    await writeFile(head, meta({ history_base: { thread_id: baseId, end_byte_offset: Buffer.byteLength(prefix), end_ordinal_exclusive: 3 } }) + msg('head', 'head message'))
    const index = new DatabaseSync(join(root, 'state_5.sqlite'))
    try {
      index.exec('CREATE TABLE threads(id TEXT PRIMARY KEY, rollout_path TEXT)')
      index.prepare('INSERT INTO threads VALUES(?,?)').run(id, head)
    } finally { index.close() }
    const found = await service.discover('codex')
    assert.equal(found.sessions.length, 1)
    assert.equal(found.sessions[0]!.targetSessionId, 'original-target')
    assert.equal(found.sessions[0]!.complete, false)
    await assert.rejects(service.beforeTurn('original-target'), /有变化/)
    assert.equal((await service.sync(key, 'original-target')).imported, 1)
    assert.equal((await service.sync(key, 'original-target')).imported, 1)
    assert.equal(binding.rawStoreRef, head)
    assert.equal(binding.providerSessionId, id)
    await service.beforeTurn('original-target')
    // A process failure that never changed the native log is safe to retry.
    await service.afterTurn('original-target')
    assert.equal(service.status('original-target')!.dirty, 0)
    await appendFile(head, msg('increment', 'external increment'))
    assert.equal((await service.sync(key, 'original-target')).imported, 1)
    assert.equal((await service.sync(key, 'original-target')).imported, 0)
    const events = Array.from({ length: session.seq }, (_, i) => session.eventAt(i as never))
    const records = events.filter(event => event?.type === 'plugin:codingns/history-message')
    assert.equal(records.length, 4)
    assert.ok(!JSON.stringify(records).includes('discarded base suffix'))
    // Codex can archive all segments while keeping the original path in SQLite.
    const {readFile,unlink} = await import('node:fs/promises')
    const {zstdCompressSync} = await import('node:zlib')
    const {CodexAppServerDriver} = await import('../data/build/dist/host/cli-adapters/codex-driver.js')
    const driver = new CodexAppServerDriver({codexHome:root})
    const plain = await readFile(head)
    for (const segment of [base,head]) {
      await writeFile(segment+'.zst',zstdCompressSync(await readFile(segment)))
      await unlink(segment)
    }
    assert.equal((await driver.probeSession({providerSessionId:id,rawStoreRef:head+'.zst'})).state,'available')
    await driver.dispose()
    assert.equal((await service.sync(key,'original-target')).imported,0)
    assert.equal(binding.rawStoreRef,head+'.zst')
    await service.beforeTurn('original-target')
    await service.afterTurn('original-target')
    assert.equal(service.status('original-target')?.dirty,0)
    await writeFile(head,Buffer.concat([plain,Buffer.from(msg('thawed','new reply'))]))
    await unlink(head+'.zst')
    assert.equal((await service.sync(key,'original-target')).imported,1)
    assert.equal((await service.sync(key,'original-target')).imported,0)
    await writeFile(base+'.zst',Buffer.from('corrupt archive'))
    await assert.rejects(service.sync(key,'original-target'))
    assert.equal((await readFile(head)).length,plain.length+Buffer.byteLength(msg('thawed','new reply')))
  } finally {
    service?.close()
    await rm(f.root, { recursive: true, force: true })
  }
})

test('incremental prefix hashing matches a full read across boundaries, rewinds and rewrites', async () => {
  const f = await fixture()
  try {
    const source = (await f.reader.discover('claude-code')).candidates[0]!
    const head = join(source.root,'head.jsonl')
    await writeFile(head,'a'.repeat(131073))
    const original = await f.reader.snapshot(source)
    const split = { ...source, file: head, bases: [{ file: source.file, end: original.size }] }
    const snapshot = await f.reader.snapshot(split)
    const cursor = {}
    for (const end of [0, 7, original.size, original.size + 1, snapshot.size, snapshot.size, 6, snapshot.size]) {
      assert.equal(await f.reader.prefix(snapshot,end,undefined,cursor), await f.reader.prefix(snapshot,end))
    }
    await writeFile(head,'b'.repeat(131073))
    const changed = await f.reader.snapshot(split)
    const {createHash} = await import('node:crypto')
    const {readFile} = await import('node:fs/promises')
    const hash = createHash('sha256').update(await readFile(source.file)).update(await readFile(head)).digest('hex')
    assert.equal(await f.reader.prefix(changed,changed.size,undefined,cursor), hash)
    await assert.rejects(f.reader.prefix(changed,changed.size,AbortSignal.abort(),cursor))
  } finally { await rm(f.root,{recursive:true,force:true}) }
})

test('history import excludes maintenance, archival and compaction and releases its lock on failure', async () => {
  const {CodingNsCliAdapterRegistry} = await import('../data/build/dist/host/cli-adapters/registry.js')
  const registry = new CodingNsCliAdapterRegistry([{
    descriptor: {id:'codex',name:'Codex'}, async detect() {return {installed:true,version:'1',command:'codex'}},
    async listModels(){ return {groups:[], currentModel:null,currentEffort:null} },
    async *executeTurn(){yield {type:'finish',reason:'stop'}}, async compact(){return {compacted:true}},
  }])
  const id = 'target'
  registry.setSession(id, {adapterId:'codex',providerSessionId:'native'})
  try {
    const release=registry.beginMaintenance('codex')
    await assert.rejects(registry.withHistoryImport(id,async()=>{}), /请稍后/)
    release()
    await assert.rejects(registry.withHistoryImport(id,async()=>{
      assert.throws(()=>registry.beginMaintenance('codex'), /Wait/)
      await assert.rejects(registry.compact(id, undefined,new AbortController().signal),/busy/)
      const internal=registry as any
      internal.sessionStore={get:()=>({status:'idle'})}
      try {await assert.rejects(registry.archiveSession(id),/不能归档/)} finally {internal.sessionStore=undefined}
      throw Error('fixture failure')
    }), /fixture failure/)
    assert.deepEqual(await registry.compact(id, undefined,new AbortController().signal),{compacted:true})
  } finally {registry.dispose()}
})

test('primary picker uses native names, hides archived and subagent rows and searches across pages', async () => {
  const { DatabaseSync } = await import('node:sqlite')
  const { realpath } = await import('node:fs/promises')
  const { historyWorkspaces } = await import('../data/build/dist/client/history-workspaces.js')
  const f=await fixture(),root=await realpath(f.root)
  const db=new DatabaseSync(join(root,'state_5.sqlite'))
  const service=new HistoryImportService(undefined,{} as never,f.reader,join(root,'picker'))
  try {
    db.exec('CREATE TABLE threads(id TEXT,rollout_path TEXT,source TEXT,archived INTEGER,updated_at INTEGER,title TEXT,name TEXT,first_user_message TEXT,cwd TEXT)')
    for(let i=0;i<44;i++){
      const id='11111111-1111-7111-8111-'+String(i).padStart(12,'0')
      const file=join(root,'sessions','rollout-2026-11-16T00-00-01-'+id+'.jsonl')
      if(i!==3)await writeFile(file,JSON.stringify({type:'session_meta',payload:{id,cwd:root}})+'\n')
      db.prepare('INSERT INTO threads VALUES(?,?,?,?,?,?,?,?,?)').run(id,file,i===0?'{"subagent":{}}':'vscode',Number(i===1),i,'fallback','项目 '+i,'keyword-example',root)
    }
    const first=await service.discover('codex',0,undefined,true)
    const last=await service.discover('codex',first.next!,undefined,true)
    const rows=[...first.sessions,...last.sessions]
    assert.equal(rows.length,42)
    assert.equal(rows[0]!.title,'项目 43')
    assert.equal(rows.filter(row=>row.unavailable).length,1)
    assert.equal(historyWorkspaces(rows,'项目 KEYWORD 000000000002')[0]?.rows.length,1)
    assert.equal(service.imported().sessions.length,0)
    assert.equal(JSON.stringify(rows).includes('rollout-'),false)
  } finally {db.close();service.close();await rm(root,{recursive:true,force:true})}
})

test('Codex 默认隐藏 Agent 创建的会话，保留未知来源，全量扫描更新已缓存的来源标记', async () => {
  const { DatabaseSync } = await import('node:sqlite')
  const { realpath } = await import('node:fs/promises')
  const f = await fixture(), root = await realpath(f.root)
  const db = new DatabaseSync(join(root, 'state_5.sqlite'))
  const service = new HistoryImportService(undefined, {} as never, f.reader, join(root, 'picker'))
  try {
    db.exec('CREATE TABLE threads(id TEXT,rollout_path TEXT,source TEXT,archived INTEGER,updated_at INTEGER,title TEXT,thread_source TEXT)')
    const sources = ['user', null, '', 'unknown', 'agent_created_thread', null]
    for (const [i, origin] of sources.entries()) {
      const id = '11111111-1111-7111-8111-' + String(i).padStart(12,'0')
      const file = join(root, 'sessions', 'rollout-2026-11-16T00-00-01-' + id + '.jsonl')
      const payload = { id, cwd:root, thread_source:i === 5 ? 'agent_created_thread' : undefined }
      await writeFile(file,JSON.stringify({type:'session_meta',payload})+'\n')
      db.prepare('INSERT INTO threads VALUES(?,?,?,?,?,?,?)').run(id,file,'vscode',0,i,'thread '+i,origin)
    }
    const discover = async (primary:boolean) => (await service.discover('codex',0,undefined,primary)).sessions
    const endings = (rows:Awaited<ReturnType<typeof discover>>) => rows.map(r=>r.providerSessionId.slice(-1)).sort().join('')
    assert.equal(endings(await discover(true)), '0123')
    const all = await discover(false)
    assert.equal(all.length,6)
    assert.equal(endings(all.filter(r=>r.agentCreated)), '45')
    db.exec("UPDATE threads SET thread_source='agent_created_thread' WHERE updated_at=0")
    assert.equal(endings((await discover(false)).filter(r=>r.agentCreated)), '045')
    db.exec('ALTER TABLE threads DROP COLUMN title')
    assert.equal(endings(await discover(true)), '123')
    db.exec('ALTER TABLE threads DROP COLUMN thread_source')
    assert.equal(endings(await discover(true)), '01234')
  } finally { db.close(); service.close(); await rm(root,{recursive:true,force:true}) }
})

test('Codex 项目迁移后刷新未绑定缓存，导入前复核，已绑定会话保持原目标', async () => {
  const { DatabaseSync } = await import('node:sqlite')
  const { realpath } = await import('node:fs/promises')
  const f = await fixture(), root = await realpath(f.root)
  const db = new DatabaseSync(join(root,'state_5.sqlite'))
  const settings = new DatabaseSync(join(root,'.codex-global-state.sqlite'))
  const id = '11111111-1111-7111-8111-000000000012'
  const file = join(root,'sessions','rollout-2026-11-16T00-00-01-'+id+'.jsonl')
  const old = join(root,'old'), current = join(root,'current')
  const session = createSession('move-test' as never)
  let binding = {adapterId:'dsh'}
  const paths:string[]=[]
  const workspacePaths:string[]=[]
  const native = {
    searchHistory:async(query:string,ids:string[])=>{
      assert.equal(query,'keyword')
      assert.equal(ids.length,1)
      return [...ids,...ids,'other-private-session']
    },
    ensureHistoryWorkspace:async(cwd:string)=>{workspacePaths.push(cwd)},
    ensure:async(target:string,cwd:string)=>{assert.deepEqual(workspacePaths,[current]);paths.push(cwd);return target},get:()=>session,
    formatVersion:()=>4,maintainHistory:async(_:string,job:any)=>job(),flush:async()=>{},
    attachHistoryWorkspace:async(_:string,cwd:string)=>{paths.push(cwd)},
  }
  const registry = {providerHistoryOwner:()=>undefined,getSession:()=>binding,setSession:(_:string,v:any)=>{binding=v},
    flushSessionBindings:async()=>{},withHistoryImport:async(_:string,job:any)=>job()}
  const service = new HistoryImportService(native as never,registry as never,f.reader,join(root,'move-state'))
  try {
    await mkdir(old);await mkdir(current)
    const msg = (text:string)=>JSON.stringify({type:'response_item',payload:{type:'message',role:'user',content:[{type:'input_text',text}]}})+'\n'
    await writeFile(file,JSON.stringify({type:'session_meta',payload:{id,cwd:old}})+'\n'+msg('one'))
    db.exec('CREATE TABLE threads(id,rollout_path,source,archived,updated_at,title,project_id);CREATE TABLE projects(id,name);CREATE TABLE project_roots(project_id,path)')
    db.prepare("INSERT INTO threads VALUES(?,?,'vscode',0,1,'Test',NULL)").run(id,file)
    db.exec("INSERT INTO projects VALUES('new','Project')")
    settings.exec('CREATE TABLE settings(scope,key,value)')
    const add=(k:string,v:unknown)=>settings.prepare("INSERT INTO settings VALUES('global',?,?)").run(k,JSON.stringify(v))
    add('thread-project-assignments',{[id]:{projectKind:'local',projectId:'legacy'}})
    add('thread-project-membership-host-ids',{[id]:'local'})
    add('app-server-project-id-by-legacy-project-id-by-host',{['local:'+root]:{legacy:'new'}})
    const scan=async()=> (await service.discover('codex',0,undefined,true)).sessions[0]!
    const first=await scan()
    assert.equal(first.cwd,old)
    db.prepare("INSERT INTO project_roots VALUES('new',?)").run(current)
    await assert.rejects(service.sync(first.key,undefined),/刷新列表/)
    assert.deepEqual(paths,[])
    await rm(old,{recursive:true})
    const moved=await scan()
    assert.equal(moved.cwd,current);assert.equal(moved.originalCwd,old);assert.equal(moved.key,first.key)
    db.exec('ALTER TABLE project_roots ADD COLUMN position INTEGER DEFAULT 0')
    db.prepare("INSERT INTO project_roots VALUES('new',?,1)").run(root)
    await assert.rejects(service.sync(moved.key,undefined),/刷新列表/)
    const multi=await scan()
    assert.deepEqual(multi.workspaceRoots,[current,root])
    await assert.rejects(service.sync(multi.key,undefined),/刷新列表/)
    await assert.rejects(service.sync(multi.key,undefined,undefined,{},[current,old]),/刷新列表/)
    assert.deepEqual(workspacePaths,[])
    db.exec('DELETE FROM project_roots WHERE position=1')
    assert.equal((await scan()).workspaceRoots,undefined)
    const imported=await service.sync(moved.key,undefined)
    assert.deepEqual(await service.search(' keyword '),[imported.sessionId])
    assert.deepEqual(await service.search(' '),[])
    assert.equal(imported.imported,1)
    assert.notEqual(imported.sessionId.replace(/^session-/,'').replaceAll('-',''),first.key.slice(0,32))
    db.prepare('UPDATE project_roots SET path=?').run(old)
    assert.equal((await scan()).cwd,current)
    await appendFile(file,msg('two'))
    assert.equal((await service.sync(moved.key,undefined)).imported,1)
    assert.equal((await service.sync(moved.key,undefined)).imported,0)
    assert.deepEqual(paths,Array(6).fill(current))
  } finally {service.close();db.close();settings.close();await rm(root,{recursive:true,force:true})}
})

test('Codex forks verify unowned legacy history via native metadata and isolate scan caches', async () => {
  const { DatabaseSync } = await import('node:sqlite')
  const { realpath } = await import('node:fs/promises')
  const f = await fixture()
  try {
    const root = await realpath(f.root)
    const id = '11111111-1111-7111-8111-111111111111'
    const parent = '22222222-2222-7222-8222-222222222222'
    const path = (key: string) => join(root, 'sessions', '2026', 'rollout-2026-11-16T00-00-01-' + key + '.jsonl')
    const db = new DatabaseSync(join(root, 'state_5.sqlite'))
    try {
      db.exec('CREATE TABLE threads(id TEXT PRIMARY KEY, rollout_path TEXT)')
      for (const key of [id, parent]) db.prepare('INSERT INTO threads VALUES(?,?)').run(key, path(key))
    } finally { db.close() }
    const owner = { creator_user_id: 'user', creator_account_id: 'account' }
    const header = (payload: object) => JSON.stringify({ type: 'session_meta', payload: { cwd: root, ...payload } }) + '\n'
    async function seed(fields: object, fork = parent) {
      const base = header({ id: parent, ...fields })
      await writeFile(path(parent), base)
      await writeFile(path(id), header({ id, ...owner, account_scoped: true, forked_from_id: fork,
        history_base: { thread_id: parent, end_byte_offset: Buffer.byteLength(base) } }))
    }
    let calls = 0
    const metadata = { id: parent, path: path(parent), cwd: root }
    const reader = new NativeHistoryReader(f.reader.homes, async () => { calls++; return metadata })
    await seed(owner)
    const source = (await reader.inspect('codex', path(id)))!
    assert.equal((await reader.resolve(source)).bases?.length, 1)
    assert.equal(calls, 0)
    await seed({ ...owner, creator_account_id: 'different' })
    await assert.rejects(reader.resolve(source), /账号或用户 ID/)
    await seed({ cwd: join(root, 'sessions') })
    await assert.rejects(reader.resolve(source), /工作区/)
    await seed({}, id)
    await assert.rejects(reader.resolve(source), /分支关系/)
    assert.equal(calls, 0)
    await seed({})
    const scan = {}
    await reader.resolve(source, undefined, scan)
    await reader.resolve(source, undefined, scan)
    assert.equal(calls, 1)
    metadata.id = id
    await assert.rejects(reader.resolve(source), /原生父会话/)
    assert.equal(calls, 2)
    const denied = new NativeHistoryReader(f.reader.homes, async () => { throw Error('denied') })
    await assert.rejects(denied.resolve(source), /denied/)
  } finally { await rm(f.root, {recursive:true,force:true}) }
})

test('seekable history uses a shared 1 GiB chain limit, including large base segments', async () => {
  const { realpath, truncate } = await import('node:fs/promises')
  const f = await fixture()
  try {
    const root = await realpath(f.root)
    const source = (await f.reader.inspect('claude-code', await realpath(f.file)))!
    const file = join(root, 'sessions', 'base.jsonl')
    const end = 200 * 1024 * 1024
    await writeFile(file, '')
    await truncate(file, end)
    await truncate(source.file, end)
    const base = {file,end}
    const chain = {...source, agent: 'codex' as const, bases:[base]}
    assert.equal((await f.reader.snapshot(chain)).size, end * 2)
    await assert.rejects(f.reader.snapshot({...chain,bases:Array(5).fill(base)}), /1 GiB/)
    await truncate(source.file, 257 * 1024 * 1024)
    assert.equal((await f.reader.snapshot(chain)).size, 457 * 1024 * 1024)
    await truncate(file, 270 * 1024 * 1024)
    assert.equal((await f.reader.snapshot({...chain,bases:[{file,end:270*1024*1024}]})).size,527*1024*1024)
    await truncate(source.file, 1024 * 1024 * 1024 + 1)
    await assert.rejects(f.reader.snapshot(source), /1 GiB/)
  } finally { await rm(f.root, {recursive:true,force:true}) }
})

test('Codex quota recovery only acknowledges a single verified finished turn', async () => {
  const { verifiedQuotaTurn } = await import('../data/build/dist/host/cli-adapters/history-recovery.js')
  const f = await fixture()
  try {
    const file = join(f.root, 'sessions', '2026', 'quota.jsonl')
    const header = JSON.stringify({type:'session_meta',payload:{id:'quota',cwd:'/tmp'}})+'\n'
    await writeFile(file,header)
    const source = (await f.reader.discover('codex')).candidates[0]!
    const now = Date.now()
    const events = [
      {type:'turn/start',time:now,data:{turn:1}},
      {type:'user/message',data:{source:{kind:'user'},content:[{type:'text',text:'test'}]}},
      {type:'tool/call'},
      {type:'turn/end',time:now+500,data:{turn:1,reason:{kind:'error',error:{code:'PROVIDER_ERROR',message:"You've hit your usage limit."}}}},
    ]
    const session = {seq:events.length,eventAt:(i:number)=>events[i]}
    const start = {type:'event_msg',payload:{type:'task_started',turn_id:'one'}}
    const prompt = {type:'response_item',payload:{role:'user',type:'message',content:'test'}}
    const end = {type:'event_msg',payload:{type:'turn_aborted',turn_id:'one'}}
    const check = async (rows:unknown[],tail='')=>{
      await writeFile(file,header+rows.map(r=>JSON.stringify({timestamp:new Date(now).toISOString(),...r as object})+'\n').join('')+tail)
      return verifiedQuotaTurn(source,await f.reader.snapshot(source),Buffer.byteLength(header),session as never)
    }
    assert.equal(await check([start,prompt,end]),true)
    assert.equal(await check([start,prompt]),false)
    assert.equal(await check([start,prompt,end],'{'),false)
    assert.equal(await check([start,prompt,end,start,prompt,end]),false)
    assert.equal(await check([start,prompt,{...end,payload:{...end.payload,turn_id:'two'}}]),false)
    assert.equal(await check([start,{...prompt,payload:{...prompt.payload,content:'other'}},end]),false)
    assert.equal(await check([{...start,timestamp:new Date(now-10000).toISOString()},prompt,end]),false)
  } finally { await rm(f.root,{recursive:true,force:true}) }
})

test('Codex settings-only recovery requires a complete tail for the same thread', async () => {
  const { onlyThreadSettings } = await import('../data/build/dist/host/cli-adapters/history-recovery.js')
  const f = await fixture()
  try {
    const file = join(f.root, 'sessions', '2026', 'settings.jsonl')
    const header = JSON.stringify({ type: 'session_meta', payload: { id: 'test-thread', cwd: '/tmp' } }) + '\n'
    await writeFile(file, header)
    const source = (await f.reader.discover('codex')).candidates[0]!
    const record = (id: string) => JSON.stringify({
      type: 'event_msg', payload: { type: 'thread_settings_applied', thread_id: id },
    }) + '\n'
    const check = async (tail: string) => {
      await writeFile(file, header + tail)
      return onlyThreadSettings(source, await f.reader.snapshot(source), Buffer.byteLength(header), new AbortController().signal)
    }
    const settings = record('test-thread')
    assert.equal(await check(settings + settings), true)
    assert.equal(await check(''), false)
    assert.equal(await check(record('other')), false)
    assert.equal(await check(settings + '{'), false)
    assert.equal(await check(settings + '{"type":"event_msg","payload":{"type":"task_started"}}\n'), false)
  } finally { await rm(f.root, { recursive: true, force: true }) }
})

test('Codex reads header and incremental messages beyond 256 MiB without reading the skipped middle',async()=>{
  const f=await fixture()
  try {
    const {truncate}=await import('node:fs/promises')
    const file=join(f.root,'sessions','2026','large.jsonl')
    await writeFile(file,JSON.stringify({type:'session_meta',payload:{id:'large',cwd:'/tmp'}})+'\n')
    const source=(await f.reader.discover('codex')).candidates[0]!
    const offset=256*1024*1024+100
    // Sparse padding is deliberately invalid JSON. Only the header and tail may be read.
    await truncate(file,offset-1)
    await appendFile(file,'\n'+JSON.stringify({type:'response_item',payload:{type:'message',role:'user',content:'only new'}})+'\n')
    assert.equal((await f.reader.resolve(source)).providerSessionId,'large')
    const page=await f.reader.page(source,offset)
    assert.deepEqual(page.messages.map(m=>m.text),['only new'])
    assert.equal(page.size,page.offset)
    assert.equal((await f.reader.page(source,page.offset)).messages.length,0)
  } finally {await rm(f.root,{recursive:true,force:true})}
})

for (const scenario of ['rendered', 'dense', 'exact', 'cumulative']) {
  test('Codex completed recovery preserves the ledger and never replays history / ' + scenario, async t => {
    const f = await fixture()
    let db: import('node:sqlite').DatabaseSync | undefined
    let service: HistoryImportService | undefined
    t.after(async () => {
      db?.close()
      service?.close()
      await rm(f.root, { recursive: true, force: true })
    })
    const file = join(f.root, 'sessions', '2026', 'checkpoint.jsonl')
    const target = 'checkpoint-session'
    const timestamp = '2026-01-02T00:00:00Z'
    const time = Date.parse(timestamp)
    const message = (role: string, text: string) => ({
      type: 'response_item', payload: { type: 'message', role, content: [{ type: role === 'user' ? 'input_text' : 'output_text', text }] },
    })
    const lines = (rows: object[]) => rows.map(row => JSON.stringify({ timestamp, ...row }) + '\n').join('')
    await writeFile(file, lines([{ type: 'session_meta', payload: { id: 'checkpoint', cwd: f.root } }, message('user', 'previous')]))
    const stored = createSession(target as never)
    let session: unknown = stored
    let binding: unknown = { adapterId: 'dsh' }
    const registry = {
      providerHistoryOwner: () => undefined, getSession: () => binding,
      setSession: (_id: string, value: unknown) => { binding = value },
      flushSessionBindings: async () => {}, withHistoryImport: async (_id: string, job: () => Promise<unknown>) => job(),
    }
    const native = {
      get: () => session, ensure: async (id: string) => id, formatVersion: () => 4, flush: async () => {},
      maintainHistory: async (_id: string, job: () => Promise<unknown>) => job(),
    }
    const dir = join(f.root, 'state')
    const make = () => new HistoryImportService(native as never, registry as never, f.reader, dir)
    service = make()
    const { key } = (await service.discover('codex')).sessions[0]!
    assert.equal((await service.sync(key, target)).imported, 1)
    await service.beforeTurn(target)
    service.close() // crash after claiming the turn, before storing its cursor
    const dense = '[x](a.ts:1)'.repeat(5000)
    const replies = scenario === 'cumulative' ? Array(5).fill('x'.repeat(55_000) + '[x](a.ts:1)')
      : [scenario === 'rendered' ? '[x](a.ts:1)' : dense]
    const events = [
      ...Array.from({ length: stored.seq }, (_, i) => stored.eventAt(i as never)),
      { type: 'turn/start', time, data: { turn: 2 } },
      { type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'continue' }] } },
      ...replies.map(text => ({ type: 'assistant/message', data: { turn: 2, message: { content: [
        { type: 'text', text: scenario === 'exact' ? text : text.replaceAll('a.ts:1', 'a.ts#L1') },
      ] } } })),
      { type: 'turn/end', time: time + 50, data: { turn: 2, reason: { kind: 'completed' } } },
    ]
    session = { seq: events.length, eventAt: (i: number) => events[i], append: () => assert.fail('history replayed') }
    await appendFile(file, lines([
      { type: 'event_msg', payload: { type: 'task_started', turn_id: 't' } },
      message('user', 'continue'), ...replies.map(text => message('assistant', text)),
      { type: 'event_msg', payload: { type: 'task_complete', turn_id: 't', last_agent_message: replies.at(-1) } },
    ]))
    const { DatabaseSync } = await import('node:sqlite')
    db = new DatabaseSync(join(dir, 'index.sqlite'), { readOnly: true })
    const ledger = () => db!.prepare('SELECT * FROM sources WHERE key=?').get(key)!
    const messages = () => db!.prepare('SELECT * FROM messages').all()
    const before = ledger(), original = messages()
    assert.equal(before.dirty, 1)
    service = make()
    if (scenario === 'dense' || scenario === 'cumulative') {
      await assert.rejects(service.preparePrompt(target), /超出解析预算/)
      await assert.rejects(service.sync(key, target), /超出解析预算/)
      assert.deepEqual(ledger(), before)
    } else {
      await service.preparePrompt(target)
      assert.equal(ledger().dirty, 0)
      assert.equal(ledger().bytes, before.bytes)
      assert.ok(Number(ledger().offset) > Number(before.offset))
      assert.equal((await service.sync(key, target)).imported, 0)
    }
    assert.deepEqual(messages(), original)
  })
}

test('multi-root routes preserve native cwd and reject ambiguous moves',async()=>{
  const {projectRoute}=await import('../data/build/dist/host/cli-adapters/history-projects.js')
  const paths=[join(tmpdir(),'a'),join(tmpdir(),'b')]
  const project={paths,ordered:true,name:'pair'}
  assert.deepEqual(projectRoute(paths[1],project).workspaceRoots,[paths[1],paths[0]])
  assert.deepEqual(projectRoute(tmpdir(),project).workspaceRoots,paths)
  assert.throws(()=>projectRoute(tmpdir(),{...project,ordered:false}))
  assert.throws(()=>projectRoute(tmpdir(),{...project,paths:[...paths,'relative']}))
  assert.throws(()=>projectRoute(tmpdir(),{...project,paths:[...paths,...paths]}))
  const {historyWorkspaces}=await import('../data/build/dist/client/history-workspaces.js')
  const row={cwd:paths[0],title:'test',providerSessionId:'native',key:'1',agent:'codex',modifiedAt:1}
  const rows=[row,{...row,key:'2',workspaceRoots:paths,targetSessionId:'matched'}]
  assert.equal(historyWorkspaces(rows).length,2)
  assert.equal(historyWorkspaces(rows,paths[1])[0].rows[0].key,'2')
  assert.equal(historyWorkspaces(rows,'full text',new Set(['matched']))[0].rows[0].key,'2')
})

test('multi-root registration never expands a reused or concurrently created workspace',async()=>{
  const {historyWorkspace}=await import('../data/build/dist/host/cli-adapters/history-workspace.js')
  const {realpath}=await import('node:fs/promises')
  const root=await realpath(await mkdtemp(join(tmpdir(),'roots-')))
  try{
    const a=join(root,'a'),b=join(root,'b')
    await mkdir(a);await mkdir(b)
    let writes=0,found=false,concurrent=false
    const env={resources:[{kind:'dir',path:a}]}
    const w={title:'existing',sessionIds:[],defaultEnvironmentId:'e',async setTitle(v){this.title=v}}
    const registry={async create(_,title){if(!concurrent)w.title=title;found=true;return w},
      async findByMainDirectory(){return found?[w]:[]},
      environments:{require:()=>env,async setResources(_,resources){writes++;env.resources=resources}}}
    await assert.rejects(historyWorkspace(registry,a,[a,b]))
    concurrent=true
    await assert.rejects(historyWorkspace(registry,a,[a,b],true))
    await assert.rejects(historyWorkspace(registry,a,[a,b],true))
    assert.equal(writes,0)
    concurrent=found=false
    assert.equal(await historyWorkspace(registry,a,[a,b],true),w)
    assert.equal(await historyWorkspace(registry,a,[a,b]),w)
    assert.equal(writes,1)
    assert.equal(w.title,'a')
    await assert.rejects(historyWorkspace(registry,a,[a,a],true))
  }finally{await rm(root,{recursive:true,force:true})}
})
