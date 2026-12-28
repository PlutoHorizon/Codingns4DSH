import { pathToFileURL } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import { startTestHost } from './history-test-host.mjs'
import assert from 'node:assert/strict'
import {fork,execFileSync} from 'node:child_process'
import {once} from 'node:events'
import {mkdtemp,mkdir,writeFile,readFile,appendFile,symlink,rm,copyFile,open,truncate,stat,realpath} from 'node:fs/promises'
import {createWriteStream} from 'node:fs'
import {join} from 'node:path'
import {NativeHistoryReader} from '../data/build/dist/host/cli-adapters/native-history-reader.js'
import {randomUUID} from 'node:crypto'
const dir=await mkdtemp('/tmp/codingns-auto-import-'),hostApp=process.env.CODINGNS_VERIFY_APP || '/Applications/DeepSeek Harness.app/Contents',resources=join(hostApp,'Resources'),repo=new URL('../',import.meta.url).pathname
const hostVersion = execFileSync('/usr/bin/plutil', ['-extract','CFBundleShortVersionString','raw','-o','-',join(hostApp,'Info.plist')], {encoding:'utf8'}).trim()
const profile=join(dir,'profile'),original=join(dir,'original-project')
await mkdir(join(profile,'node_modules/@jingyi0605'),{recursive:true});await mkdir(original)
const artifact = process.env.CODINGNS_HISTORY_PACKAGE
const pluginPath = join(profile,'node_modules/@jingyi0605/dsh-more-agents')
if (artifact) {
 // Exercise packaged runtime resolution against a copy of the installed dependencies.
 await rm(join(profile,'node_modules'),{recursive:true})
 execFileSync('cp',['-cR',process.env.CODINGNS_VERIFY_MODULES || join(process.env.HOME,'.dsh/profiles/desktop/node_modules'),join(profile,'node_modules')])
 await rm(pluginPath,{recursive:true,force:true})
 await mkdir(pluginPath)
 execFileSync('tar',['-xzf',artifact,'--strip-components','1','-C',pluginPath])
} else await symlink(repo,pluginPath,'dir')
await writeFile(join(profile,'package.json'),JSON.stringify({name:'history-auto-isolated',private:true,dsh:{profile:{bundles:['@deepseek-ai/dsh-base','@deepseek-ai/dsh-web-app','@jingyi0605/dsh-more-agents']}},dependencies:{'@jingyi0605/dsh-more-agents':'file:'+repo}}))
await writeFile(join(profile,'cordis.yml'),'[]\n');await writeFile(join(profile,'cordis.patch.yml'),'[]\n')
const snapshot=process.argv[2]
const fixtures=[]
for(const agent of ['claude-code','codex']) {
 const id=randomUUID(),home=join(dir,agent),path=join(home,agent==='codex'?'sessions':'projects/test',(agent==='codex'?'rollout-2026-11-16T00-00-01-':'')+id+'.jsonl');await mkdir(join(path,'..'),{recursive:true})
 const record=(n)=>agent==='codex'?{type:'response_item',timestamp:'2026-11-16T00:00:00Z',payload:{id:'u'+n,type:'message',role:'user',content:[{type:'input_text',text:'隔离历史 '+n}]}}:{type:'user',uuid:'u'+n,sessionId:id,cwd:original,timestamp:'2026-11-16T00:00:00Z',message:{role:'user',content:'隔离历史 '+n}}
 await writeFile(path,(agent==='codex'?JSON.stringify({type:'session_meta',payload:{id,cwd:original}})+'\n':'')+JSON.stringify(record(1))+'\n');if(agent==='codex'){
  const image={type:'response_item',timestamp:'2026-11-16T00:00:00Z',payload:{id:'large-image',type:'message',role:'user',content:[{type:'input_text',text:'图片问题'},{type:'input_image',image_url:'data:image/png;base64,'+'A'.repeat(6*1024*1024)}]}}
  const compacted={type:'compacted',payload:{message:'已压缩上下文',replacement_history:[{role:'user',content:'x'.repeat(9*1024*1024)}]}}
  await appendFile(path,JSON.stringify(image)+'\n'+JSON.stringify(compacted)+'\n')
  const padding=JSON.stringify({type:'event_msg',payload:{type:'verification-metadata',text:'x'.repeat(512*1024)}})+'\n';for(let n=0;n<52;n++)await appendFile(path,padding)
 }
 let expected=agent==='codex'?3:1, cwd=original
 if(snapshot&&agent==='codex'){
  await copyFile(snapshot,path)
  const handle=await open(path,'r');const size=(await handle.stat()).size,tail=Buffer.alloc(Math.min(size,1024*1024));await handle.read(tail,0,tail.length,size-tail.length);await handle.close()
  const last=tail.lastIndexOf(10);assert.ok(last>=0);await truncate(path,size-tail.length+last+1)
  const reader=new NativeHistoryReader({'claude-code':join(dir,'claude-code'),codex:home})
  const source=(await reader.discover('codex')).candidates[0]
  cwd=source.cwd
  const messages=new Set();let offset=0,page
  do{page=await reader.page(source,offset);assert.ok(page.offset>offset);offset=page.offset;for(const m of page.messages)messages.add(m.id)}while(offset<page.size)
  expected=messages.size
 }
 fixtures.push({agent,path,id,record,expected,cwd:await realpath(cwd)})
}
if (!snapshot) {
 const id=randomUUID(), home=join(dir,'.gemini','antigravity-cli'), cwd=await realpath(original)
 const path=join(home,'brain',id,'.system_generated','logs','transcript_full.jsonl')
 await mkdir(join(path,'..'),{recursive:true});await mkdir(join(home,'conversations'))
 const summary=new DatabaseSync(join(home,'conversation_summaries.db'))
 summary.exec('CREATE TABLE conversation_summaries(conversation_id,title,workspace_uris,status,not_fully_idle,nesting_depth,parent_conversation_id,step_count,last_modified_time)')
 summary.prepare("INSERT INTO conversation_summaries VALUES(?,?,?,'CASCADE_RUN_STATUS_IDLE',0,0,'',2,1)").run(id,'agy',JSON.stringify([pathToFileURL(cwd).href]))
 summary.close()
 const db=new DatabaseSync(join(home,'conversations',id+'.db'))
 db.exec('CREATE TABLE trajectory_meta(cascade_id)')
 db.prepare('INSERT INTO trajectory_meta VALUES(?)').run(id)
 db.close()
 const record=n=>({type:'USER_INPUT',source:'USER_EXPLICIT',content:'<USER_REQUEST>test '+n+'</USER_REQUEST>',status:'DONE',step_index:0,created_at:'2026-12-15T03:54:00Z'})
 await writeFile(path,JSON.stringify(record(1))+'\n'+JSON.stringify({...record(1),type:'GENERIC',content:'never execute'})+'\n')
 fixtures.push({agent:'antigravity',path,id,record,expected:1,cwd})
}
// The two protocol fixtures permit a real DSH prompt/turn without model traffic.
if (!snapshot) {
 const bin=join(dir,'bin');await mkdir(bin)
 const fixtureCode=String.raw`
const {appendFileSync}=require('node:fs')
const {createInterface}=require('node:readline')
const {basename}=require('node:path')
const agent=basename(__filename)
if(process.argv.includes('--version')){console.log(agent+' 99.1.2');process.exit(0)}
if(process.argv.includes('--help')){console.log('--resume --input-format --output-format');process.exit(0)}
const fixtures=JSON.parse(process.env.CODINGNS_RESUME_FIXTURES)
const fixture=fixtures[agent==='claude'?'claude-code':'codex']
const answer='resumed-fixture-'+agent
const send=value=>console.log(JSON.stringify(value))
const append=()=>appendFileSync(fixture.path,JSON.stringify(agent==='claude'
 ? {type:'assistant',uuid:'live-response',sessionId:fixture.id,message:{role:'assistant',content:[{type:'text',text:answer}]}}
 : {type:'response_item',payload:{id:'live-response',type:'message',role:'assistant',content:[{type:'output_text',text:answer}]}})+'\n')
let resumed=false, handoff
createInterface({input:process.stdin}).on('line',line=>{
 const msg=JSON.parse(line)
 if(agent==='claude'){
  if(msg.type==='control_request')send({type:'control_response',response:{subtype:'success',request_id:msg.request_id,response:{}}})
  if(msg.type!=='user')return
  if(process.argv[process.argv.indexOf('--resume')+1]!==fixture.id)process.exit(3)
  append()
  send({type:'system',subtype:'init',session_id:fixture.id})
  send({type:'stream_event',session_id:fixture.id,event:{type:'content_block_delta',delta:{type:'text_delta',text:answer}}})
  send({type:'result',subtype:'success',session_id:fixture.id,result:answer})
  return
 }
 if(msg.id===undefined)return
 const reply=result=>send({jsonrpc:'2.0',id:msg.id,result})
 const event=(method,params)=>send({jsonrpc:'2.0',method,params})
 if(msg.method==='thread/fork'){
  if(msg.params.threadId!==fixture.id)process.exit(3)
  const id=require('node:crypto').randomUUID()
  appendFileSync(fixture.path+'.forks',id+'\n')
  reply({thread:{id}})
  return
 }
 if(msg.method==='thread/compact/start'){
  appendFileSync(fixture.path,JSON.stringify({type:'compacted',payload:{replacement_history:[{type:'compaction',encrypted_content:'fixture-only'}]}})+'\n')
  reply({});event('thread/compacted',{threadId:fixture.id});return
 }
 if(msg.method==='thread/start'){
  if(process.cwd()!==process.env.CODEX_HOME)process.exit(4)
  const id=require('node:crypto').randomUUID(),cwd=msg.params.cwd
  handoff={id,cwd,path:require('node:path').join(process.env.CODEX_HOME,'sessions','rollout-2026-11-16T00-00-01-'+id+'.jsonl')}
  appendFileSync(handoff.path,JSON.stringify({type:'session_meta',payload:{id,cwd}})+'\n')
  reply({thread:handoff});return
 }
 if(handoff && msg.method==='thread/inject_items'){
  if(msg.params.threadId!==handoff.id||msg.params.items.length!==1||msg.params.items[0].encrypted_content!=='fixture-only')process.exit(5)
  appendFileSync(handoff.path,JSON.stringify({type:'response_item',payload:msg.params.items[0]})+'\n')
  reply({});return
 }
 if(handoff && msg.method==='thread/read'){reply({thread:handoff});return}
 if(msg.method==='thread/resume'){
  if(msg.params.threadId!==fixture.id)process.exit(3)
  resumed=true
  reply({thread:{id:fixture.id},model:'provider-default'})
 }else if(msg.method==='turn/start'){
  if(!resumed)process.exit(4)
  if(JSON.stringify(msg.params.input).includes('Synthetic quota test')){
   const timestamp=new Date().toISOString(),turn_id='quota-turn'
   const log=(type,payload)=>appendFileSync(fixture.path,JSON.stringify({timestamp,type,payload})+'\n')
   log('event_msg',{type:'task_started',turn_id})
   log('response_item',{type:'message',role:'user',content:[{type:'input_text',text:'Synthetic quota test'}]})
   log('response_item',{type:'function_call',name:'never_execute',arguments:'{}'})
   log('event_msg',{type:'task_complete',turn_id})
   reply({turn:{id:turn_id,status:'inProgress'}})
   event('item/agentMessage/delta',{threadId:fixture.id,turnId:turn_id,itemId:'partial',delta:'partial answer'})
   event('turn/completed',{threadId:fixture.id,turn:{id:turn_id,status:'failed',error:{message:"You've hit your usage limit. Try again later."}}})
   return
  }
  append()
  reply({turn:{id:'fixture-turn',status:'inProgress'}})
  const data={threadId:fixture.id,turnId:'fixture-turn',itemId:'fixture-answer'}
  event('item/agentMessage/delta',{...data,delta:answer})
  event('turn/completed',{threadId:fixture.id,turn:{id:'fixture-turn',status:'completed'}})
 }else reply({data:[]})
})
`
 for(const command of ['claude','codex'])await writeFile(join(bin,command),'#!'+process.execPath+'\n'+fixtureCode,{mode:0o700})
}
const log=createWriteStream(join(dir,'host.log'),{mode:0o600})
const child=fork(resources+'/app.asar/dsh/node_modules/@deepseek-ai/dsh-desktop-host/lib/index.js',[resources+'/app.asar/dsh',profile,resources+'/runtime/primary-runtime',resources+'/runtime/primary-runtime/dependencies/pnpm/bin/pnpm.mjs',resources+'/runtime/bin'],{execPath:join(hostApp,'MacOS/DeepSeek Harness'),execArgv:['--expose-internals'],env:{...process.env,HOME:dir,PATH:snapshot?process.env.PATH:join(dir,'bin')+':'+process.env.PATH,CODINGNS_RESUME_FIXTURES:JSON.stringify(Object.fromEntries(fixtures.map(({agent,path,id})=>[agent,{path,id}]))),ELECTRON_RUN_AS_NODE:'1',DSH_HOME:join(dir,'dsh'),CODINGNS4DSH_STATE_DIR:join(dir,'state'),CLAUDE_CONFIG_DIR:join(dir,'claude-code'),CODEX_HOME:join(dir,'codex'),DSH_TELEMETRY_MODE:'DISABLED',DSH_CLIENT_VERSION:hostVersion,DSH_APP_VERSION:hostVersion},stdio:['ignore','pipe','pipe','ipc']})
const cookie = startTestHost(child)
  child.stdout.pipe(log);child.stderr.pipe(log)
const report={hostVersion,version:JSON.parse(await readFile(join(pluginPath,'package.json'))).version,packaged:Boolean(artifact),method:'isolated App-bundled desktop-host API; '+(snapshot?'frozen real transcript copy':'synthetic transcripts and CLI protocol fixtures')+'; no model requests; no user profile writes',results:[]}
console.log('Isolated fixture:',dir)
try{
 const ready=await new Promise((resolve,reject)=>{const timer=setTimeout(()=>reject(Error('Startup timeout')),30000);child.on('message',m=>{if(m.type==='ready'){clearTimeout(timer);resolve(m)}});child.once('exit',code=>{clearTimeout(timer);reject(Error('Host exited '+code))})})
 const url=new URL(ready.url),origin=url.origin
 async function rpc(method,payload,plugin=false){const response=await fetch(`${origin}/${plugin?'codingns':'api'}/${method}`,{method:'POST',headers:{cookie,origin,'content-type':'application/json'},body:JSON.stringify({type:'client-request',rpcId:randomUUID(),method,payload}),signal:AbortSignal.timeout(30000)});assert.ok(response.ok,method+' '+response.status);const data=await response.json();if(!data.result?.ok)throw Error(JSON.stringify(data.result?.error));return data.result.value}
 const cli=(action,payload)=>rpc('cli/'+action,payload,true)
 for(const f of fixtures){
  const found=await cli('history/discover',{adapterId:f.agent,cursor:0});assert.equal(found.sessions.length,1)
  const key=found.sessions[0].key;assert.equal(found.sessions[0].targetSessionId,undefined)
  let staleId,workspaceRoots
  if (!snapshot && f.agent==='codex' && !process.env.CODINGNS_VERIFY_HANDOFF) {
   // Reproduce a failed import leaving an empty DSH session at the previous path.
   staleId='session-'+[key.slice(0,8),key.slice(8,12),key.slice(12,16),key.slice(16,20),key.slice(20,32)].join('-')
   const blank=await rpc('session/create',{args:{request:{sessionId:staleId,cwd:f.cwd}}})
   assert.equal(blank.sessionId,staleId)
   await mkdir(join(dir,'moved-project'))
   f.cwd=await realpath(join(dir,'moved-project'))
   const db=new DatabaseSync(join(dir,'codex','state_5.sqlite'))
   db.exec("CREATE TABLE threads(id TEXT PRIMARY KEY,rollout_path TEXT,project_id TEXT); CREATE TABLE projects(id TEXT,name TEXT); CREATE TABLE project_roots(project_id TEXT,path TEXT,position INTEGER); INSERT INTO projects VALUES('p','Renamed project')")
   db.prepare("INSERT INTO threads VALUES(?,?,'p')").run(f.id,await realpath(f.path))
   workspaceRoots=[f.cwd,await realpath(original)]
   workspaceRoots.forEach((path,i)=>db.prepare("INSERT INTO project_roots VALUES('p',?,?)").run(path,i))
   db.close()
   const moved=await cli('history/discover',{adapterId:f.agent,cursor:0})
   assert.equal(moved.sessions[0].cwd,f.cwd)
   assert.deepEqual(moved.sessions[0].workspaceRoots,workspaceRoots)
   assert.equal(moved.sessions[0].key,key)
  }
  let polls=0
  async function finishJob(job){
   const deadline=Date.now()+180000
   // No observer is needed to advance the background task.
   await new Promise(resolve=>setTimeout(resolve,1500))
   while(job.state==='running'&&Date.now()<deadline){job=await cli('history/job',{});polls++;if(job.state==='running')await new Promise(resolve=>setTimeout(resolve,100))}
   assert.equal(job.state,'complete',JSON.stringify(job));return job
  }
  const job=await cli('history/start',{key,workspaceRoots})
  const repeated=await cli('history/start',{key,workspaceRoots});if(job.state==='running'&&repeated.state==='running')assert.equal(job.id,repeated.id)
  const full=await finishJob(repeated)
  assert.equal(full.imported,f.expected);const imported=full.result;assert.equal(imported.complete,true)
  if(staleId) assert.notEqual(imported.sessionId,staleId)
  assert.equal(imported.offset,(await stat(f.path)).size)
  const listed=(await cli('history/imported',{})).sessions.find(row=>row.key===key)
  assert.equal(listed.targetSessionId,imported.sessionId)
  assert.equal(listed.complete,true)
  const workspace=JSON.parse(await readFile(join(dir,'dsh/storages/workspace.json'),'utf8'))
  const resources=w=>workspace.tables.environments?.[w.defaultEnvironmentId]?.resources?.map(r=>r.path)??[w.path]
  const same=Object.values(workspace.tables.workspaces).filter(w=>resources(w)[0]===f.cwd)
  assert.equal(same.length,1)
  assert.ok(same[0].sessionIds.includes(imported.sessionId))
  assert.deepEqual(resources(same[0]),workspaceRoots??[f.cwd])
  assert.equal((await cli('history/discover',{adapterId:f.agent,cursor:0})).sessions[0].targetSessionId,imported.sessionId)
  assert.equal((await finishJob(await cli('history/start',{key,workspaceRoots}))).imported,0)
  await appendFile(f.path,JSON.stringify(f.record(2))+'\n');const sync=await finishJob(await cli('history/start',{key,workspaceRoots}));assert.equal(sync.result.sessionId,imported.sessionId);assert.equal(sync.imported,1)
  const page=await rpc('session/events',{args:{request:{address:{kind:'session',sessionId:imported.sessionId},maxMessages:10000}}});const events=page.records.filter(r=>r.type==='event').map(r=>r.event)
  assert.equal((await cli('session/get',{sessionId:imported.sessionId})).adapterId,f.agent)
  assert.equal(events.filter(e=>e.type==='model/selection').at(-1)?.data.provider,'codingns-cli-'+f.agent)
  assert.equal(events.filter(e=>e.type==='model/selection').at(-1)?.data.model,'provider-default')
  assert.equal(events.filter(e=>e.type==='plugin:codingns/history-message').length,f.expected+1);assert.ok(!events.some(e=>e.type==='step/start'||e.type==='tool/call'))
  let nativeResume
  if (!snapshot && f.agent!=='antigravity') {
   const catalog=await cli('catalog/refresh',{adapterId:f.agent})
   const command=f.agent==='claude-code'?'claude':'codex'
   assert.ok(JSON.stringify(catalog).includes(join(dir,'bin',command)), 'Refusing to send a test prompt to a real CLI')
   const before=await cli('session/get',{sessionId:imported.sessionId})
   assert.equal(before.providerSessionId,f.id)
   if(f.agent==='codex')await cli('session/set',{sessionId:imported.sessionId,adapterId:'codex',nativeApprovalMode:'manual'})
   await rpc('session/prompt',{args:{request:{sessionId:imported.sessionId,requestId:randomUUID(),mode:'queue',content:[{type:'text',text:'Synthetic resume test'}]}}})
   const until=Date.now()+12000
   let status, reply
   do {
    await new Promise(resolve=>setTimeout(resolve,100))
    status=await cli('history/status',{sessionId:imported.sessionId})
    reply=await rpc('session/events',{args:{request:{address:{kind:'session',sessionId:imported.sessionId},maxMessages:100}}})
   } while ((status.offset===sync.result.offset || status.dirty) && Date.now()<until)
   assert.ok(JSON.stringify(reply).includes('resumed-fixture-'+command),JSON.stringify(reply).slice(-1600))
   const hits=await cli('history/search',{query:'Synthetic resume test'})
   assert.ok(hits.includes(imported.sessionId), 'native full text index missed '+f.agent)
   assert.equal(status.dirty,0)
   assert.equal(status.offset,(await stat(f.path)).size)
   assert.equal((await finishJob(await cli('history/start',{key,workspaceRoots}))).imported,0)
   if(f.agent==='codex')assert.equal((await cli('session/get',{sessionId:imported.sessionId})).nativeApprovalMode,'manual')
   if(f.agent==='codex'){
    const sessionId=imported.sessionId
    const prompt=text=>rpc('session/prompt',{args:{request:{sessionId,requestId:randomUUID(),mode:'queue',content:[{type:'text',text}]}}})
    for(const text of ['Synthetic quota test','Synthetic retry']){
     const ledger=new DatabaseSync(join(dir,'state','history-import','index.sqlite'))
     const previous=ledger.prepare('SELECT offset,prefix,prefixLength FROM sources WHERE key=?').get(key)
     const start=(await stat(f.path)).size
     await prompt(text)
     const deadline=Date.now()+12000
     do {
      await new Promise(resolve=>setTimeout(resolve,100))
      status=await cli('history/status',{sessionId})
     } while((status.offset===start||status.dirty)&&Date.now()<deadline)
     assert.ok(status.offset>start&&status.dirty===0,JSON.stringify(status))
     assert.equal(status.offset,(await stat(f.path)).size)
     if(text==='Synthetic quota test'){
      const latest=async()=>(await rpc('session/events',{args:{request:{address:{kind:'session',sessionId},maxMessages:100}}})).records.filter(r=>r.event?.type==='turn/end').at(-1)?.event?.data?.reason?.error?.message
      assert.match(await latest(),/hit your usage limit/)
      // Restore the exact dirty cursor left by an older build and verify automatic recovery on the next send.
      ledger.prepare('UPDATE sources SET offset=?,prefix=?,prefixLength=?,dirty=1 WHERE key=?').run(previous.offset,previous.prefix,previous.prefixLength,key)
     }
     ledger.close()
     if(text==='Synthetic quota test')continue
     assert.equal((await finishJob(await cli('history/start',{key,workspaceRoots}))).imported,0)
     assert.equal((await cli('history/status',{sessionId})).dirty,0)
    }
    console.log('Codex quota failure, retry and duplicate sync passed')
    const child=await rpc('session/fork',{args:{request:{sessionId:imported.sessionId}}})
    const forks=(await readFile(f.path+'.forks','utf8')).trim().split('\n')
    const binding=await cli('session/get',{sessionId:child.sessionId})
    console.log('One DSH fork produced',forks.length,'Codex thread/fork calls; bound index:',forks.indexOf(binding.providerSessionId))
    assert.equal(forks.length,1)
    assert.equal(binding.providerSessionId,forks[0])
    assert.equal((await cli('session/get',{sessionId:imported.sessionId})).providerSessionId,f.id)
    report.codexForkCalls=forks.length
    const second=await rpc('session/fork',{args:{request:{sessionId:imported.sessionId}}})
    assert.notEqual(second.sessionId,child.sessionId)
    const calls=(await readFile(f.path+'.forks','utf8')).trim().split('\n')
    assert.equal(calls.length,2)
    assert.notEqual(calls[0],calls[1])
    assert.equal((await cli('session/get',{sessionId:second.sessionId})).providerSessionId,calls[1])
    assert.equal((await cli('session/get',{sessionId:child.sessionId})).providerSessionId,calls[0])
    report.distinctCodexForks=calls.length
    if(staleId){
     await assert.rejects(cli('history/compact-new',{key,sessionId:imported.sessionId}),/未移动/)
    }else{
     const next=await cli('history/compact-new',{key,sessionId:imported.sessionId})
     assert.notEqual(next.sessionId,imported.sessionId)
     const fresh=await cli('session/get',{sessionId:next.sessionId})
     assert.equal(fresh.adapterId,'codex')
     assert.ok(fresh.providerSessionId && fresh.providerSessionId!==f.id)
     assert.equal((await cli('session/get',{sessionId:imported.sessionId})).providerSessionId,f.id)
     assert.equal((await cli('history/status',{sessionId:next.sessionId})).complete,1)
     console.log('Codex compact-new created a separate bound DSH session')
    }
   }
   nativeResume=true
  }
  report.results.push({agent:f.agent,nativeResume,autoCreated:true,backgroundJob:true,initialMessages:f.expected,statusPolls:polls,reachedFileEnd:true,importedListWorks:true,rawBytes:imported.sourceBytes,originalWorkspaceAttached:true,discoveryShowsImported:true,repeatImported:0,incrementImported:1,noExecution:true,largeImageAndCompaction:f.agent==='codex',externalProviderSelected:true,agentBindingMatches:true});console.log(f.agent+': automatic import and incremental sync passed')
 }
}catch(e){report.error=e.message;process.exitCode=1;console.error(e.message)}finally{
 if(child.connected){child.send({type:'shutdown'});await once(child,'exit')}log.end()
 await writeFile(new URL(snapshot?'../verification-history-real-snapshot.json':'../verification-history-auto-import.json',import.meta.url),JSON.stringify(report,null,2)+'\n')
 if(!report.error)await rm(dir,{recursive:true,force:true})
}
