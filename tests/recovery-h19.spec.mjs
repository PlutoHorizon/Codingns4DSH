import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtemp,writeFile,appendFile,rm,realpath} from 'node:fs/promises'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {NativeHistoryReader} from '../data/build/dist/host/cli-adapters/native-history-reader.js'
import {formatExecutionFailure} from '../data/build/dist/host/cli-adapters/dsh-message-projector.js'
import {planInterruptedCodexSync} from '../data/build/dist/host/cli-adapters/history-recovery.js'
const lines=items=>items.map(v=>JSON.stringify({timestamp:'2026-01-02T00:00:00Z',...v})+'\n').join('')
const msg=text=>({type:'response_item',payload:{role:'user',type:'message',content:text}})
const marker=type=>({type:'event_msg',payload:{type,turn_id:'one'}})
for(const mode of ['exit','writer','prefix','changed','incomplete','missing','overlap','output','chain'])test('mixed cursor '+mode,async t=>{
 const root=await realpath(await mkdtemp(join(tmpdir(),'mixed-')))
 t.after(()=>rm(root,{recursive:true,force:true}))
 const reader=new NativeHistoryReader({codex:root})
 const file=join(root,'head.jsonl')
 const source={agent:'codex',file,root,providerSessionId:'test'}
 if(mode==='chain'){
   const base=join(root,'base.jsonl'), head=lines([msg('parent')])
   await writeFile(base,head)
   source.bases=[{file:base,end:Buffer.byteLength(head)}]
 }
 await writeFile(file,lines([msg('previous import'),msg('already displayed live turn')]))
 const snap=await reader.snapshot(source)
 const saved={key:'test',bytes:12,offset:snap.size,identity:snap.identity,prefixLength:snap.size,prefix:await reader.prefix(snap,snap.size)}
 if(mode==='prefix')saved.prefixLength--
 if(mode==='changed')saved.prefix='invalid'
 await appendFile(file,lines([marker('task_started'),msg('new question'),...(mode==='incomplete'?[]:[marker('task_complete')])]))
 const error=mode==='writer'?'thread 00000000-1111-2222-3333-444444444444 already has an active writer':'Agent 进程已退出'
 const end=message=>({type:'turn/end',time:Date.parse(mode==='overlap'?'2026-01-03':'2026-01-01'),data:{turn:1,reason:{kind:'error',error:{code:'PROVIDER_ERROR',message}}}})
 const events=[{type:'turn/start',data:{turn:1}},{type:'user/message',data:{source:{kind:'user'},content:[{type:'text',text:'failed question'}]}},
   {type:'assistant/attempt',data:{turn:1,stream:[{type:'text-chunks',texts:[mode==='output'?'assistant output':formatExecutionFailure('codex',error)]}]}},
   end(error),end('请先完成历史导入/同步，再继续原生会话')]
 const session={seq:events.length,eventAt:i=>events[i]}
 const run=async()=>planInterruptedCodexSync(reader,source,source,await reader.snapshot(source),saved,session,mode==='missing'?new Map([['absent','hash']]):new Map(),new Map(),new AbortController().signal)
 if(['exit','writer','chain'].includes(mode))assert.deepEqual((await run()).page.messages.map(m=>m.text),['new question'])
 else await assert.rejects(run())
})

test('quota cut never acknowledges a later independent turn',async t=>{
 const root=await realpath(await mkdtemp(join(tmpdir(),'quota-')))
 t.after(()=>rm(root,{recursive:true,force:true}))
 const reader=new NativeHistoryReader({codex:root})
 const file=join(root,'head.jsonl')
 const source={agent:'codex',file,root,providerSessionId:'test'}
 await writeFile(file,lines([msg('previous import')]))
 const snap=await reader.snapshot(source)
 const saved={key:'test',bytes:12,offset:snap.size,identity:snap.identity,prefixLength:snap.size,prefix:await reader.prefix(snap,snap.size)}
 await appendFile(file,lines([marker('task_started'),msg('question'),marker('turn_aborted')]))
 const cut=(await reader.snapshot(source)).size
 await appendFile(file,lines([{...marker('task_started'),timestamp:'2026-01-03T00:00:00Z',payload:{type:'task_started',turn_id:'two'}},msg('next question')]))
 const time=Date.parse('2026-01-02')
 const events=[{type:'turn/start',time,data:{turn:1}},{type:'user/message',data:{source:{kind:'user'},content:[{type:'text',text:'question'}]}},{type:'turn/end',time:time+100,data:{turn:1,reason:{kind:'error',error:{code:'PROVIDER_ERROR',message:"You've hit your usage limit."}}}}]
 const session={seq:events.length,eventAt:i=>events[i]}
 const run=async()=>planInterruptedCodexSync(reader,source,source,await reader.snapshot(source),saved,session,new Map(),new Map(),new AbortController().signal)
 const {page}=await run()
 assert.equal(page.offset,cut)
 assert(page.size>cut)
 assert.deepEqual(page.messages,[])
 saved.prefix='invalid'
 await assert.rejects(run(),/Q_PREFIX/)
})

test('late bookkeeping is left for ordinary incremental import',async t=>{
 const root=await realpath(await mkdtemp(join(tmpdir(),'quota-')))
 t.after(()=>rm(root,{recursive:true,force:true}))
 const reader=new NativeHistoryReader({codex:root})
 const file=join(root,'head.jsonl')
 const source={agent:'codex',file,root,providerSessionId:'test'}
 await writeFile(file,lines([msg('previous import')]))
 const snap=await reader.snapshot(source)
 const saved={key:'test',bytes:12,offset:snap.size,identity:snap.identity,prefixLength:snap.size,prefix:await reader.prefix(snap,snap.size)}
 await appendFile(file,lines([marker('task_started'),msg('question'),marker('turn_aborted')]))
 const cut=(await reader.snapshot(source)).size
 await appendFile(file,lines([{...marker('task_started'),timestamp:'2026-01-03T00:00:00Z',payload:{type:'maintenance'}},msg('next question')]))
 const time=Date.parse('2026-01-02')
 const events=[{type:'turn/start',time,data:{turn:1}},{type:'user/message',data:{source:{kind:'user'},content:[{type:'text',text:'question'}]}},{type:'turn/end',time:time+100,data:{turn:1,reason:{kind:'error',error:{code:'PROVIDER_ERROR',message:"You've hit your usage limit."}}}}]
 const session={seq:events.length,eventAt:i=>events[i]}
 const run=async()=>planInterruptedCodexSync(reader,source,source,await reader.snapshot(source),saved,session,new Map(),new Map(),new AbortController().signal)
 const {page}=await run()
 assert.equal(page.offset,cut)
 assert(page.size>cut)
 assert.deepEqual(page.messages,[])
 saved.prefix='invalid'
 await assert.rejects(run(),/Q_PREFIX/)
})

test('user abort with blocked retry and late bookkeeping recovers to verified cut',async t=>{
 const root=await realpath(await mkdtemp(join(tmpdir(),'quota-')))
 t.after(()=>rm(root,{recursive:true,force:true}))
 const reader=new NativeHistoryReader({codex:root})
 const file=join(root,'head.jsonl')
 const source={agent:'codex',file,root,providerSessionId:'test'}
 await writeFile(file,lines([msg('previous import')]))
 const snap=await reader.snapshot(source)
 const saved={key:'test',bytes:12,offset:snap.size,identity:snap.identity,prefixLength:snap.size,prefix:await reader.prefix(snap,snap.size)}
 await appendFile(file,lines([marker('task_started'),msg('question'),marker('turn_aborted')]))
 const cut=(await reader.snapshot(source)).size
 await appendFile(file,lines([{...marker('task_started'),timestamp:'2026-01-03T00:00:00Z',payload:{type:'maintenance'}},msg('next question')]))
 const time=Date.parse('2026-01-02')
 const events=[{type:'turn/start',time,data:{turn:1}},{type:'user/message',data:{source:{kind:'user'},content:[{type:'text',text:'question'}]}},{type:'turn/end',time:time+100,data:{turn:1,reason:{kind:'aborted',reason:{kind:'user'}}}}]
 events.push({type:'turn/start',time:time+110,data:{turn:2}},{type:'turn/end',time:time+120,data:{turn:2,reason:{kind:'error',error:{code:'PROVIDER_ERROR',message:'请先完成历史导入/同步，再继续原生会话'}}}})
 const session={seq:events.length,eventAt:i=>events[i]}
 const run=async()=>planInterruptedCodexSync(reader,source,source,await reader.snapshot(source),saved,session,new Map(),new Map(),new AbortController().signal)
 const {page}=await run()
 assert.equal(page.offset,cut)
 assert(page.size>cut)
 assert.deepEqual(page.messages,[])
 saved.prefix='invalid'
 await assert.rejects(run(),/Q_PREFIX/)
})

test('cancel before task start accepts only complete settings for this thread',async t=>{
 const root=await realpath(await mkdtemp(join(tmpdir(),'settings-')))
 t.after(()=>rm(root,{recursive:true,force:true}))
 const reader=new NativeHistoryReader({codex:root}),file=join(root,'head.jsonl')
 const source={agent:'codex',file,root,providerSessionId:'test'}
 const head=lines([msg('previous')])
 await writeFile(file,head)
 const snap=await reader.snapshot(source)
 const saved={offset:snap.size,identity:snap.identity,prefixLength:snap.size,prefix:await reader.prefix(snap,snap.size)}
 const session={seq:2,eventAt:i=>i?{type:'user/message',data:{source:{kind:'dsh-rewind'}}}:{type:'turn/end',data:{reason:{kind:'error',error:{code:'ABORTED'}}}}}
 const run=async()=>planInterruptedCodexSync(reader,source,source,await reader.snapshot(source),saved,session,new Map(),new Map(),new AbortController().signal)
 const settings=lines([{type:'event_msg',payload:{type:'thread_settings_applied',thread_id:'test'}}])
 await appendFile(file,settings)
 const {page}=await run()
 assert.equal(page.offset,Buffer.byteLength(head+settings))
 assert.deepEqual(page.messages,[])
 for(const bad of [settings.trim(),settings.replace('test','other'),settings+lines([msg('real input')]),settings+lines([marker('task_started')])]){
   await writeFile(file,head+bad)
   await assert.rejects(run())
 }
 await writeFile(file,head+settings)
 saved.prefix='changed'
 await assert.rejects(run())
})

test('failed goal with an exact native 502 terminal recovers without replay, including legacy prompts',async t=>{
 const root=await realpath(await mkdtemp(join(tmpdir(),'goal-')))
 t.after(()=>rm(root,{recursive:true,force:true}))
 const reader=new NativeHistoryReader({codex:root})
 const file=join(root,'head.jsonl'),source={agent:'codex',file,root,providerSessionId:'test'}
 const prefix=lines([msg('previous')])
 await writeFile(file,prefix)
 const snap=await reader.snapshot(source)
 const saved={key:'test',bytes:12,offset:snap.size,identity:snap.identity,prefixLength:snap.size,prefix:await reader.prefix(snap,snap.size)}
 const time=Date.parse('2026-01-02'),error='unexpected status 502 Bad Gateway: synthetic'
 const end=message=>({type:'turn/end',time:time+100,data:{turn:2,reason:{kind:'error',error:{code:'PROVIDER_ERROR',message}}}})
 const events=[{type:'user/message',data:{id:'codingns-external-step-1',source:{kind:'model-selection',form:'notice'},content:[{type:'text',text:'old step'}]}},
 {type:'turn/start',time,data:{turn:2}},{type:'user/message',data:{source:{kind:'goal'},content:[{type:'text',text:'goal'}]}},
 end(error),end('请先完成历史导入/同步，再继续原生会话')]
 const session={seq:events.length,eventAt:i=>events[i]}
 const run=async(prompt,extra={},output=[])=>{
  await writeFile(file,prefix+lines([marker('task_started'),msg(prompt),...output,{type:'event_msg',payload:{type:'task_complete',turn_id:'one',error:{message:error},...extra}}]))
  return planInterruptedCodexSync(reader,source,source,await reader.snapshot(source),saved,session,new Map(),new Map(),new AbortController().signal)
 }
 for(const prompt of ['old step','goal'])assert.deepEqual((await run(prompt)).page.messages,[])
 await assert.rejects(run('other'))
 await assert.rejects(run('goal',{error:null}))
 await assert.rejects(run('goal',{turn_id:'two'}))
 await assert.rejects(run('goal',{last_agent_message:'output'}))
 await assert.rejects(run('goal',{},[{type:'response_item',payload:{type:'function_call',name:'tool'}}]))
})
