import test from 'node:test'
import assert from 'node:assert/strict'
import { setImmediate as tick } from 'node:timers/promises'
import { spawn } from 'node:child_process'
import { CodexGoalControl } from '../data/build/dist/host/cli-adapters/codex-goal-control.js'
import { CodexAppServerDriver } from '../data/build/dist/host/cli-adapters/codex-driver.js'

const goal={id:'G',revision:1,phase:'active',objective:'parent',activation:'armed'}
function fixture(status='active',objective='parent'){
  const calls:any[]=[]
  let current=true,disposed=false,paused=false
  const native={threadId:'T',status,objective}
  const rpc={async request(method:string,p:any){
    calls.push({method,...p})
    if(method==='thread/goal/set')native.status=p.status
    return {goal:{...native}}
  },dispose(){disposed=true}}
  const control=new CodexGoalControl({threadId:'T',turnId:null,rpc},()=>current,()=>{paused=true})
  control.change(goal)
  const observe=(method:string,id:string|null,params:any={threadId:'T'},compact=false)=>control.observe(method,params,id,compact)
  return {control,observe,calls,native,rpc,stale:()=>{current=false},disposed:()=>disposed,paused:()=>paused}
}

for(const phase of ['paused','blocked','complete','clear']){
  test('DSH '+phase+' settles only its live thread and reads back',async()=>{
    const f=fixture()
    await f.control.start(async()=>1,()=> 'one',true)
    f.control.change(phase==='clear'?undefined:{...goal,phase},phase==='clear')
    await tick()
    assert.equal(f.native.status,phase==='complete'?'complete':'paused')
    assert.deepEqual(f.calls.filter(c=>c.method==='turn/interrupt').map(c=>c.turnId),phase==='complete'?[]:['one'])
    assert.equal(f.calls.filter(c=>c.method==='thread/goal/get').length,2)
    assert.equal(f.calls.find(c=>c.method==='thread/goal/set').origin,'automatic')
    await assert.rejects(f.control.start(async()=>assert.fail(),()=>null,true),/暂停/)
    f.control.change({...goal,revision:3})
    await f.control.start(async()=>1,()=> 'two',true)
    assert.equal(f.calls.some(c=>c.status==='active'),false)
  })
}

test('DSH completion never marks a different native objective complete; terminal states survive',async()=>{
  for(const state of ['active','complete','blocked','usageLimited','budgetLimited','paused']){
    const f=fixture(state,'rewritten')
    f.control.change({...goal,phase:'complete'})
    await tick()
    assert.equal(f.native.status,state==='active'?'paused':state)
    assert.equal(f.calls.filter(c=>c.method==='thread/goal/set').length,state==='active'?1:0)
  }
})
test('pause between start notification and ACK interrupts the late turn; manual prompt remains possible',async()=>{
  const f=fixture()
  await f.control.start(async()=>{
    f.observe('turn/started','one')
    f.control.change({...goal,phase:'paused'})
    return {}
  },()=> 'one',true)
  await tick()
  f.observe('turn/completed','one')
  await f.control.start(async()=>{f.observe('turn/started','manual');return {}},()=> 'manual',false)
  assert.deepEqual(f.calls.filter(c=>c.turnId).map(c=>c.turnId),['one'])
})
test('rogue next turn is fenced, excluding compact, other threads and retired writers',async()=>{
  const f=fixture()
  f.observe('turn/started','foreign',{threadId:'other'})
  f.observe('turn/started','compact',{threadId:'T'},true)
  f.observe('turn/started','rogue')
  f.observe('turn/started','rogue')
  await tick()
  assert.ok(f.paused())
  f.stale()
  f.observe('turn/started','stale')
  assert.deepEqual(f.calls.filter(c=>c.turnId).map(c=>c.turnId),['rogue'])
  assert.equal(f.native.status,'paused')
})
test('native pause and clear disarm DSH; no automatic reactivation',()=>{
  for(const status of ['paused','blocked','budgetLimited','usageLimited','clear']){
    const f=fixture()
    const send=(status:string)=>f.observe('thread/goal/updated',null,{threadId:'T',goal:{...f.native,status}})
    send('active')
    if(status==='clear')f.observe('thread/goal/cleared',null)
    else send(status)
    assert.ok(f.paused())
  }
})
test('unverified pause retires dedicated process; no mutation on stale session',async()=>{
  const f=fixture()
  f.rpc.request=async()=>({goal:f.native})
  await f.control.stop()
  assert.ok(f.disposed())
  const other=fixture()
  other.stale()
  await other.control.stop()
  assert.deepEqual(other.calls,[])
})

for(const segmented of [true,false])test('live driver keeps listening after stream end, segmented='+segmented,{timeout:8000},async t=>{
  let resolve!:()=>void
  const seen=new Promise<void>(r=>{resolve=r})
  const driver=new CodexAppServerDriver({
    currentGoal:()=>goal,
    binaries:['fixture-codex'],spawnSync: (()=>({status:0,stdout:'codex 1.0.0',stderr:''})) as never,
    spawn:((_cmd,_args,options)=>{
      const child=spawn(process.execPath,['-e',`
        const send=v=>console.log(JSON.stringify(v))
        let status='active',interrupted=false
        const turn=(name,id)=>send({method:'turn/'+name,params:{threadId:'T',turn:{id,status:name==='completed'?'completed':'inProgress'}}})
        require('node:readline').createInterface({input:process.stdin}).on('line',line=>{
          const {id,method,params}=JSON.parse(line)
          if(id===undefined)return
          let result={}
          if(method==='thread/start')result={threadId:'T'}
          if(method==='turn/start'){
            turn('started','one')
            send({id,result:{turn:{id:'one',status:'inProgress'}}})
            send({method:'item/agentMessage/delta',params:{threadId:'T',turnId:'one',itemId:'a',delta:'OK'}})
            turn('completed','one')
            setTimeout(()=>turn('started','rogue'),100)
            return
          }
          if(method==='turn/interrupt' && params.turnId==='rogue'){interrupted=true;turn('completed','rogue')}
          if(method==='thread/goal/set')status=params.status
          if(method==='thread/goal/get'){
            result={goal:{threadId:'T',objective:'parent',status}}
            if(interrupted && status==='paused')process.stderr.write('verified')
          }
          send({id,result})
        })
      `],{...options,windowsVerbatimArguments:false})
      child.stderr?.on('data',data=>{if(String(data).includes('verified'))resolve()})
      return child
    }) as typeof spawn,
  })
  t.after(()=>driver.dispose())
  for await(const _ of driver.executeTurn({sessionId:'S',prompt:'test',messages:[{role:'user',source:{kind:'goal',goalId:'G',revision:1},content:'test'}],splitToolSteps:segmented})){}
  await seen
})
