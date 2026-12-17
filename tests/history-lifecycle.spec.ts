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

async function setup(t: test.TestContext, agent: 'codex'|'claude-code' = 'codex') {
  const root = await mkdtemp(join(tmpdir(),'history-lifecycle-'))
  const dir = join(root,agent==='codex'?'sessions':'projects')
  await mkdir(dir)
  const file = join(dir,'session.jsonl')
  const record = (id: string) => (agent==='codex'
    ? JSON.stringify({type:'session_meta',payload:{id,cwd:root}})+'\n'+JSON.stringify({type:'response_item',payload:{role:'user',type:'message',content:'test'}})
    : JSON.stringify({type:'user',uuid:'u1',sessionId:id,cwd:root,message:{role:'user',content:'test'}}))+'\n'
  await writeFile(file,record('initial'))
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
  const reader = new NativeHistoryReader({codex:root,'claude-code':root})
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
