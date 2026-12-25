import { DatabaseSync } from 'node:sqlite'
import { pathToFileURL } from 'node:url'
import { agyLog, agyMessage } from '../data/build/dist/host/cli-adapters/history-antigravity.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile, appendFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Session } from '@deepseek-ai/dsh-session-store'
import { checkSessionLog } from '@deepseek-ai/dsh-session'
import { ArraySessionData } from '@deepseek-ai/dsh-session-data'
import { CodingNsCliSessionStore } from '../data/build/dist/host/cli-adapters/session-store.js'
import { CodingNsCliAdapterRegistry } from '../data/build/dist/host/cli-adapters/registry.js'
import { HistoryImportService } from '../data/build/dist/host/cli-adapters/history-import.js'
import { NativeHistoryReader } from '../data/build/dist/host/cli-adapters/native-history-reader.js'

async function setup(t: test.TestContext, agent: 'codex'|'claude-code'|'antigravity' = 'codex') {
  const root = await mkdtemp(join(tmpdir(),'history-lifecycle-'))
  const dir = join(root,agent==='codex'?'sessions':'projects')
  await mkdir(dir)
  const file = agent==='antigravity'?agyLog(root,agyId):join(dir,'session.jsonl')
  const record = (id: string) => (agent==='codex'
    ? JSON.stringify({type:'session_meta',payload:{id,cwd:root}})+'\n'+JSON.stringify({type:'response_item',payload:{role:'user',type:'message',content:'test'}})
    : JSON.stringify({type:'user',uuid:'u1',sessionId:id,cwd:root,message:{role:'user',content:'test'}}))+'\n'
  if (agent==='antigravity') {
    await mkdir(join(file,'..'),{recursive:true})
    await mkdir(join(root,'conversations'))
    const summary=new DatabaseSync(join(root,'conversation_summaries.db'))
    summary.exec('CREATE TABLE conversation_summaries(conversation_id,title,workspace_uris,status,not_fully_idle,nesting_depth,parent_conversation_id,step_count,last_modified_time)')
    summary.prepare("INSERT INTO conversation_summaries VALUES(?,?,?,'CASCADE_RUN_STATUS_IDLE',0,0,'',3,1)").run(agyId,'demo',JSON.stringify([pathToFileURL(root).href]))
    summary.close()
    const db=new DatabaseSync(join(root,'conversations',agyId+'.db'))
    db.exec('CREATE TABLE trajectory_meta(cascade_id)')
    db.prepare('INSERT INTO trajectory_meta VALUES(?)').run(agyId)
    db.close()
    await writeFile(file,agyLine('first')+agyLine('tool','GENERIC')+agyLine('ok','PLANNER_RESPONSE'))
  } else await writeFile(file,record('initial'))
  const store = new CodingNsCliSessionStore()
  const registry = new CodingNsCliAdapterRegistry([{descriptor:{id:agent,name:agent},async *executeTurn(){assert.fail('no execution')}}] as never,{}, {sessionStore:store})
  const sessions = new Map<string,Session>()
  const native = {
    async ensure(id:string){
      if(!sessions.has(id)) sessions.set(id,Session.fromData(new ArraySessionData(checkSessionLog(id as never,undefined,undefined,undefined,'snapshot'),{} as never),{mode:'create'}))
      return id
    },
    get:(id:string)=>sessions.get(id), formatVersion:()=>4,
    maintainHistory:async (_:string,fn:()=>Promise<unknown>)=>fn(),
    historyTargetDeleted:async (id:string)=>!sessions.has(id),
    async flush(){}, async attachHistoryWorkspace(){},
  }
  const reader = new NativeHistoryReader({antigravity:root,codex:root,'claude-code':root})
  const make = ()=>new HistoryImportService(native as never,registry,reader,join(root,'state'))
  const a=make(), b=make()
  t.after(async()=>{a.close();b.close();await registry.dispose();await rm(root,{recursive:true,force:true})})
  const {key}=(await a.discover(agent)).sessions[0]!
  return {a,b,store,registry,file,record,key,sessions,native}
}

for(const agent of ['codex','claude-code'] as const){
  test(agent+' deletion must clear the real registry owner without restarting',async t=>{
    const {a,store,key,sessions}=await setup(t,agent)
    const first=await a.sync(key,undefined)
    sessions.delete(first.sessionId)
    store.remove(first.sessionId)
    assert.equal((await a.discover(agent)).sessions[0]!.targetSessionId,undefined)
    const next=await a.sync(key,undefined)
    assert.notEqual(first.sessionId,next.sessionId)
    assert.equal(next.imported,1)
    assert.equal((await a.sync(key,undefined)).imported,0)
  })
  test(agent+' refuses a different thread substituted after scanning',async t=>{
    const {a,key,file,record,sessions}=await setup(t,agent)
    await writeFile(file,record('changed'))
    await assert.rejects(a.sync(key,undefined),/不一致|已改变/)
    assert.equal(sessions.size,0)
  })
  test(agent+' interrupted admission without native writes can recover only after release',async t=>{
    const {a,b,key}=await setup(t,agent)
    const {sessionId}=await a.sync(key,undefined)
    await a.beforeTurn(sessionId)
    await assert.rejects(b.sync(key,undefined))
    a.close()
    assert.equal((await b.sync(key,undefined)).imported,0)
    assert.equal(b.status(sessionId)?.dirty,0)
  })
}
test('a transient missing store entry must not create a blank replacement during sync',async t=>{
  const {a,key,native,sessions}=await setup(t)
  const {sessionId}=await a.sync(key,undefined)
  sessions.delete(sessionId)
  native.historyTargetDeleted=async()=>{throw Error('offline')}
  await assert.rejects(a.sync(key,undefined))
  assert.equal(sessions.size,0)
})

const line=(id:string)=>JSON.stringify({type:'response_item',payload:{id,type:'message',role:'assistant',content:id}})+'\n'

test('partial tail waits, rejects continuation, and resumes on a full line',async t=>{
  const {a,file,key}=await setup(t)
  const first=await a.sync(key,undefined)
  const delta=line('tail')
  await appendFile(file,delta.slice(0,-2))
  const waiting=await a.sync(key,undefined)
  assert.equal(waiting.complete,false)
  assert.equal(waiting.offset,first.offset)
  await assert.rejects(a.beforeTurn(first.sessionId),/先完成/)
  await appendFile(file,delta.slice(-2))
  assert.equal((await a.sync(key,undefined)).imported,1)
  assert.equal((await a.sync(key,undefined)).imported,0)
})

test('growing transcript during host flush must not report a complete snapshot',async t=>{
  const {a,file,key,native,sessions}=await setup(t)
  const first=await a.sync(key,undefined)
  await appendFile(file,line('one'))
  native.flush=async()=>{await appendFile(file,line('two'))}
  await assert.rejects(a.sync(key,undefined),/写入|变化/)
  assert.equal(a.status(first.sessionId)?.offset,first.offset)
  native.flush=async()=>{}
  assert.equal((await a.sync(key,undefined)).imported,1)
  assert.equal((await a.sync(key,undefined)).imported,0)
  const session=sessions.get(first.sessionId)!
  const records=Array.from({length:session.seq},(_,i)=>session.eventAt(i as never))
  assert.equal(records.filter(r=>r?.type==='plugin:codingns/history-message').length,3)
})

test('failed binding persistence releases locks without publishing messages',async t=>{
  const {a,b,key,registry,sessions}=await setup(t)
  const flush=registry.flushSessionBindings.bind(registry)
  registry.flushSessionBindings=async()=>{throw Error('disk full')}
  await assert.rejects(a.sync(key,undefined),/disk full/)
  assert.equal(a.imported().sessions.length,0)
  registry.flushSessionBindings=flush
  assert.equal((await b.sync(key,undefined)).imported,1)
  assert.equal(sessions.size,1)
  assert.equal((await a.sync(key,undefined)).imported,0)
})

test('an unchanged length with rewritten contents cannot clear a dirty cursor',async t=>{
  const {a,b,key,file,record}=await setup(t)
  const {sessionId}=await a.sync(key,undefined)
  await a.beforeTurn(sessionId)
  a.close()
  await writeFile(file,record('initial').replace('test','edit'))
  await assert.rejects(b.sync(key,undefined))
  assert.equal(b.status(sessionId)?.dirty,1)
})

import { checkWriter, installHistoryPreflight, BUSY } from '../data/build/dist/host/cli-adapters/history-preflight.js'
import { spawn } from 'node:child_process'
import { once } from 'node:events'

test('prompt admission imports the tail exactly once before forwarding the original request',async t=>{
  const {a,key,file,sessions}=await setup(t)
  const {sessionId}=await a.sync(key,undefined)
  const next=line('new')
  const old=Number(a.status(sessionId)?.offset)
  await appendFile(file,next)
  let count=0
  const request={sessionId,requestId:'one'}
  const commands={async prompt(q:typeof request){
    assert.equal(this,commands)
    assert.equal(q,request)
    assert.equal(a.status(sessionId)?.offset,old+Buffer.byteLength(next))
    return ++count
  }}
  const original=commands.prompt
  const dispose=installHistoryPreflight({commands},id=>a.preparePrompt(id))!
  assert.equal(installHistoryPreflight({commands},async()=>{}),undefined)
  assert.equal(await commands.prompt(request),1)
  const seq=sessions.get(sessionId)!.seq
  await a.preparePrompt(sessionId)
  assert.equal(sessions.get(sessionId)!.seq,seq)
  await a.beforeTurn(sessionId)
  assert.equal(a.status(sessionId)?.dirty,1)
  await a.afterTurn(sessionId)
  assert.equal(a.status(sessionId)?.dirty,0)
  dispose()
  assert.equal(commands.prompt,original)
})

test('tail added between admission and execution is still rejected',async t=>{
  const {a,key,file}=await setup(t)
  const {sessionId}=await a.sync(key,undefined)
  await a.preparePrompt(sessionId)
  await appendFile(file,line('unexpected'))
  await assert.rejects(a.beforeTurn(sessionId),/原生历史有变化/)
  assert.equal(a.status(sessionId)?.dirty,0)
})

test('incomplete tail never forwards the draft, later completion resumes safely',async t=>{
  const {a,key,file}=await setup(t)
  const {sessionId}=await a.sync(key,undefined)
  const extra=line('tail')
  await appendFile(file,extra.slice(0,-2))
  let calls=0
  const commands={async prompt(_q:unknown){return ++calls}}
  installHistoryPreflight({commands},id=>a.preparePrompt(id))
  await assert.rejects(commands.prompt({sessionId,requestId:'test'}))
  assert.equal(calls,0)
  await appendFile(file,extra.slice(-2))
  assert.equal(await commands.prompt({sessionId,requestId:'retry'}),1)
})

test('a modified prefix is rejected without moving the cursor',async t=>{
  const {a,key,file,record}=await setup(t)
  const {sessionId}=await a.sync(key,undefined)
  const before=a.status(sessionId)
  await writeFile(file,record('initial').replace('test','xxxx'))
  await assert.rejects(a.preparePrompt(sessionId))
  assert.deepEqual(a.status(sessionId),before)
})

test('Windows detects a writer and accepts the stale file after release',{skip:process.platform!=='win32'},async t=>{
  const {a,key,file}=await setup(t)
  const {sessionId}=await a.sync(key,undefined)
  const root=join(file,'..','..')
  await mkdir(join(root,'thread-writer-locks'))
  const lock=join(root,'thread-writer-locks','initial.lock')
  await writeFile(lock,'')
  const src={agent:'codex',root,providerSessionId:'initial'} as const
  await checkWriter(src)
  const child=spawn('powershell.exe',['-NoProfile','-NonInteractive','-Command',
    '$f=[IO.File]::Open($env:TEST_LOCK,"Open","ReadWrite","ReadWrite");try{$f.Lock(0,1);[Console]::WriteLine("locked");[Console]::ReadLine()|Out-Null}finally{$f.Dispose()}'],
    {windowsHide:true,env:{...process.env,TEST_LOCK:lock}})
  const done=once(child,'exit')
  try{
    assert.match(String((await Promise.race([once(child.stdout,'data'),done]))[0]),/locked/)
    await assert.rejects(checkWriter(src),{message:BUSY})
    await assert.rejects(a.preparePrompt(sessionId),{message:BUSY})
    let sent=false
    const commands={async prompt(_q:unknown){sent=true}}
    installHistoryPreflight({commands}, id=>a.preparePrompt(id))
    await assert.rejects(commands.prompt({sessionId,requestId:'blocked'}),{message:BUSY})
    assert.equal(sent,false)
    await assert.rejects(a.beforeTurn(sessionId),{message:BUSY})
    assert.equal(a.status(sessionId)?.dirty,0)
  }finally{child.stdin.end('\n');await done}
  await a.preparePrompt(sessionId)
})

test('non-imported prompts are forwarded unchanged and parallel preflights cannot race',async t=>{
  const {a,key}=await setup(t)
  const {sessionId}=await a.sync(key,undefined)
  const commands={async prompt(q:unknown){return q}}
  installHistoryPreflight({commands},id=>a.preparePrompt(id))
  const request={sessionId:'unrelated',requestId:'pass'}
  assert.equal(await commands.prompt(request),request)
  const first=a.preparePrompt(sessionId)
  await assert.rejects(a.preparePrompt(sessionId),/正在同步/)
  await first
})

test('a long approval only blocks its own native thread, concurrent ends both persist',async t=>{
  const {a,b,file,key,record}=await setup(t)
  const one=await a.sync(key,undefined)
  await a.beforeTurn(one.sessionId)
  await writeFile(join(file,'..','other.jsonl'),record('other'))
  const other=(await a.discover('codex')).sessions.find(s=>s.providerSessionId==='other')!
  const two=await a.sync(other.key,undefined)
  await a.beforeTurn(two.sessionId)
  await assert.rejects(b.sync(key,undefined))
  await assert.rejects(a.sync(other.key,undefined))
  await Promise.all([a.afterTurn(one.sessionId),a.afterTurn(two.sessionId)])
  for(const id of [one.sessionId,two.sessionId])assert.equal(a.status(id)?.dirty,0)
})

test('compactNew blocks stale history, wrong binding and concurrent calls across hosts',async t=>{
  const {a,b,key,file,registry}=await setup(t)
  const {sessionId}=await a.sync(key,undefined)
  await assert.rejects(a.compactNew(key,'other'))
  let calls=0
  registry.compact=async()=>{
    calls++
    await assert.rejects(b.compactNew(key,sessionId))
    throw new Error('synthetic failure')
  }
  await assert.rejects(a.compactNew(key,sessionId),/synthetic failure/)
  assert.equal(calls,1)
  await appendFile(file,'{"type":"event_msg","payload":{"type":"task_started"}}\n')
  await assert.rejects(b.compactNew(key,sessionId),/增量同步/)
  assert.equal(calls,1)
  assert.equal((await a.sync(key,undefined)).imported,0)
})

test('isolated Codex CLI persists a fresh child and DSH can bind and resume it',
  {skip:process.env.TEST_CODEX_HANDOFF!=='1'},async t=>{
  const {a,key,file,registry,sessions}=await setup(t)
  const {sessionId}=await a.sync(key,undefined)
  registry.compact=async()=>{
    await appendFile(file,JSON.stringify({type:'compacted',payload:{replacement_history:[
      {type:'compaction',encrypted_content:'synthetic-only'}]}})+'\n')
    return {compacted:true}
  }
  const result=await a.compactNew(key,sessionId)
  assert.notEqual(result.sessionId,sessionId)
  assert.equal(sessions.size,2)
  assert.equal(registry.getSession(sessionId).providerSessionId,'initial')
  const child=registry.getSession(result.sessionId)
  assert.ok(child.providerSessionId && child.providerSessionId!=='initial')
  await a.preparePrompt(result.sessionId)
  await a.beforeTurn(result.sessionId)
  await a.afterTurn(result.sessionId)
  assert.equal(a.status(result.sessionId)?.dirty,0)
  // The source receives one native compaction marker, exactly once.
  assert.equal((await a.sync(key,undefined)).imported,1)
  assert.equal((await a.sync(key,undefined)).imported,0)
})

test('manual goal stop waits for driver release and the matching abort without reimport',async t=>{
  const {a,key,file,registry,native}=await setup(t)
  const {sessionId}=await a.sync(key,undefined)
  await a.beforeTurn(sessionId)
  const time=Date.now(),timestamp=new Date(time).toISOString()
  const events=[{type:'turn/start',time,data:{turn:2}},{type:'user/message',data:{source:{kind:'goal'},content:[{type:'text',text:'goal prompt'}]}},{type:'turn/end',time,data:{turn:2,reason:{kind:'aborted',reason:{kind:'user'}}}}]
  native.get=()=>({seq:events.length,eventAt:(i:number)=>events[i],append(){}} as never)
  let calls=0
  registry.releaseHistorySession=async()=>{if(++calls===1)throw Error('driver still exiting')}
  const row=(type:string,payload:object)=>JSON.stringify({type,payload,timestamp})+'\n'
  await appendFile(file,row('event_msg',{type:'task_started',turn_id:'x'})+row('response_item',{type:'message',role:'user',content:'goal prompt'}))
  const done=a.afterTurn(sessionId)
  await new Promise(resolve=>setTimeout(resolve,150))
  await appendFile(file,row('event_msg',{type:'turn_aborted',turn_id:'x'}))
  await done
  assert.equal(calls,2)
  assert.equal(a.status(sessionId)?.dirty,0)
})

const agyId='12345678-1234-1234-1234-123456789abc'
function agyLine(text:string,type='USER_INPUT') {
  return JSON.stringify({step_index:0,type,status:'DONE',source:type==='USER_INPUT'?'USER_EXPLICIT':'MODEL',
    content:type==='USER_INPUT'?'<USER_REQUEST>'+text+'</USER_REQUEST><ADDITIONAL_METADATA>private':text,
    thinking:'private',tool_calls:[{name:'never execute'}],created_at:'2026-12-15T03:54:00Z'})+'\n'
}

test('agy: native binding, repeated step indices, writer lease and append-only sync',async t=>{
  const {a,b,file,key,registry}=await setup(t,'antigravity')
  const first=await a.sync(key,undefined)
  assert.equal(first.imported,2)
  const target=first.sessionId
  assert.equal(registry.getSession(target).providerSessionId,agyId)
  assert.equal(registry.getSession(target).adapterId,'antigravity')
  await appendFile(file,agyLine('second'))
  assert.equal((await a.sync(key,target)).imported,1)
  await a.preparePrompt(target)
  await a.beforeTurn(target)
  await assert.rejects(b.sync(key,target))
  await appendFile(file,agyLine('live'))
  a.driverFinished(target,true)
  await a.afterTurn(target)
  assert.equal(a.status(target)?.dirty,0)
  assert.equal((await b.sync(key,target)).imported,0)
  await writeFile(file,agyLine('replaced'))
  await assert.rejects(a.sync(key,target))
})

test('agy: only explicit input and visible planner text enter history',()=>{
  assert.equal(agyMessage(JSON.parse(agyLine('hello')),0)[0]?.text,'hello')
  assert.equal(agyMessage(JSON.parse(agyLine('ok','PLANNER_RESPONSE')),4)[0]?.text,'ok')
  for(const type of ['SYSTEM_MESSAGE','GENERIC','CHECKPOINT','ERROR_MESSAGE'])
    assert.deepEqual(agyMessage(JSON.parse(agyLine('secret',type)),0),[])
  assert.deepEqual(agyMessage({...JSON.parse(agyLine('ignored')),status:'RUNNING'},1),[])
  assert.throws(()=>agyLog('/tmp','../escape'))
})
