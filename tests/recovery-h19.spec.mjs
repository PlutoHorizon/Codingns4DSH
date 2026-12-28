import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtemp,writeFile,appendFile,rm,realpath} from 'node:fs/promises'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {NativeHistoryReader} from '../data/build/dist/host/cli-adapters/native-history-reader.js'
import {formatExecutionFailure} from '../data/build/dist/host/cli-adapters/dsh-message-projector.js'
import {CodexFileCitationNormalizer,renderCodexReply} from '../data/build/dist/host/cli-adapters/codex-file-citations.js'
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

function renderReply(text) {
 const normalizer=new CodexFileCitationNormalizer()
 const chunks=[]
 for(const char of text)chunks.push(...normalizer.push({type:'text-delta',text:char}))
 chunks.push(...normalizer.flush())
 return chunks.map(chunk=>chunk.text).join('')
}

test('recovery matches streamed links without sharing state between replies',()=>{
 const partial=':codex-file-citation{path="C:/docs/a.pdf"'
 const tail=' purpose="output"}'
 for(const text of [partial,tail,partial+tail,'[file](src/a.ts:12)',':codex-file-cita','plain']) {
   assert.equal(renderCodexReply(text),renderReply(text))
 }
 assert.equal(renderCodexReply(partial),partial)
 assert.equal(renderCodexReply(tail),tail)
 assert.notEqual(renderCodexReply(partial+tail),partial+tail)
})

for (const mode of ['citation-extra','citation-missing','citation-raw','citation','citation-later','citation-path','citation-body','citation-terminal',
  'ok','later','prefix','identity','input','commentary','final','task','thread','no-result',
  'unknown-command','late-end','missing-end','open-tool','different-compact','partial']) {
 test('completed live checkpoint '+mode,async t=>{
  const root=await realpath(await mkdtemp(join(tmpdir(),'completed-')))
  t.after(()=>rm(root,{recursive:true,force:true}))
  const reader=new NativeHistoryReader({codex:root})
  const file=join(root,'head.jsonl'), source={agent:'codex',file,root,providerSessionId:'test'}
  await writeFile(file,lines([msg('previous import')]))
  const snap=await reader.snapshot(source)
  const saved={key:'test',bytes:12,offset:snap.size,identity:snap.identity,prefixLength:snap.size,prefix:await reader.prefix(snap,snap.size)}
  if(mode==='prefix')saved.prefix='bad'
  if(mode==='identity')saved.identity='other'
  const time=Date.parse('2026-01-02')
  const assistant=text=>({type:'assistant/message',data:{turn:77,message:{content:[{type:'text',text}]}}})
  const call={type:'tool/call',data:{turn:77,step:4,callId:'codingns-history-77-4-command'}}
  const result={type:'tool/result',data:{turn:77,step:4,message:{toolCallId:call.data.callId}}}
  const cited=mode.startsWith('citation')
  const progress=cited?'see :codex-file-citation{path="/tmp/a.ts" purpose="source" line_start=5}':'progress'
  const final=cited?'finished :codex-file-citation{path="C:/demo/report (1).pdf" purpose="output"}':'finished'
  const shown=renderReply(final)
  if(cited) {
    assert.notEqual(renderReply(progress),progress)
    assert.notEqual(shown,final)
  }
  const events=[
    {type:'turn/start',time,data:{turn:77}},
    {type:'user/message',data:{source:{kind:'user'},content:[{type:'text',text:'continue'}]}},
    assistant(renderReply(progress)),call,result,call,...(mode==='no-result'?[]:[result]),
    {type:'compaction/end'},assistant(mode==='citation-raw'?final:shown),
    {type:'turn/end',time:time+(mode==='late-end'?5500:35),data:{turn:77,reason:{kind:'completed'}}},
    {type:'session/end-seed'}
  ]
  const session={seq:events.length,eventAt:i=>events[i]}
  const message=(role,text)=>({type:'response_item',payload:{type:'message',role,content:[{type:role==='user'?'input_text':'output_text',text}]}})
  const nativeFinal=mode==='citation-path'?final.replace('report','other'):
    mode==='citation-body'?final.replace('finished','changed'):final
  const native=[
    {type:'event_msg',payload:{type:'thread_settings_applied',thread_id:mode==='thread'?'other':'test'}},
    marker('task_started'),message('user',mode==='input'?'other':'continue'),
    ...(mode==='citation-missing'?[]:[message('assistant',mode==='commentary'?'changed':progress)]),
    ...(mode==='citation-extra'?[message('assistant',progress)]:[]),
    {type:'response_item',payload:{type:'custom_tool_call',call_id:'call'}},
    {type:'event_msg',payload:{type:'item_completed',turn_id:'one',item:{type:'CommandExecution',id:mode==='unknown-command'?'other':'command'}}},
    ...(mode==='open-tool'?[]:[{type:'response_item',payload:{type:'custom_tool_call_output',call_id:'call'}}]),
    ...(mode==='different-compact'?[]:[{type:'compacted',payload:{}}]),message('assistant',nativeFinal),
    ...(mode==='missing-end'?[]:[{type:'event_msg',payload:{type:'task_complete',turn_id:mode==='task'?'other':'one',last_agent_message:mode==='final'?'changed':mode==='citation-terminal'?shown:nativeFinal}}])
  ]
  await appendFile(file,lines(native)+(mode==='partial'?'{':''))
  const cut=(await reader.snapshot(source)).size
  const later=mode==='later'||mode==='citation-later'
  if(later)await appendFile(file,lines([marker('task_started'),msg('next question')]))
  const run=async()=>planInterruptedCodexSync(reader,source,source,await reader.snapshot(source),saved,session,new Map(),new Map(),new AbortController().signal)
  if(!['ok','later','citation','citation-later','citation-raw'].includes(mode)){await assert.rejects(run(),/未能确认/);return}
  const {page,live}=await run()
  assert.equal(live,true)
  assert.deepEqual(page.messages,[])
  assert.equal(page.offset,cut)
  if(later)assert.deepEqual((await reader.page(source,cut)).messages.map(m=>m.text),['next question'])
 })
}
