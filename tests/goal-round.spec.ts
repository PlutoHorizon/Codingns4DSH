import test from 'node:test'
import assert from 'node:assert/strict'
import {DatabaseSync} from 'node:sqlite'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {reconcileGoal} from '../data/build/dist/host/cli-adapters/goal-round.js'

test('goal round guard matches the bound native thread, revision and objective; never completes from prose',t=>{
  const root=mkdtempSync(join(tmpdir(),'goal-'))
  const db=new DatabaseSync(join(root,'goals_1.sqlite'))
  t.after(()=>{db.close();rmSync(root,{recursive:true,force:true})})
  db.exec("create table thread_goals(thread_id,objective,status,created_at_ms,updated_at_ms);insert into thread_goals values('T','task','complete',10,20)")
  const goal={phase:'active',id:'G',revision:2,objective:'task',updatedAt:5,roundsStarted:1}
  const events:any[]=[]
  const agent={session:{get seq(){return events.length},eventAt:(n:number)=>events[n]}}
  const ref={id:'G',revision:2}
  const services:any={agents:{get:()=>agent},goals:{get:()=>goal,
    complete:(_:any,r:any)=>{assert.deepEqual(r,ref);goal.phase='complete'},
    pause:()=>{goal.phase='paused'}}}
  const check=(thread='T')=>reconcileGoal({get:(key:string)=>services[key]},'session',thread,root)
  const add=(n:number)=>events.push({type:'turn/start'},{type:'user/message',time:20,data:{source:{kind:'goal',goalId:'G',revision:2,round:n}}})
  add(1)
  assert.equal(check('wrong'),false)
  goal.objective='other';assert.equal(check(),false)
  goal.objective='task';goal.updatedAt=15;assert.equal(check(),false)
  goal.updatedAt=5;goal.revision=3;assert.equal(check(),false)
  goal.revision=2;assert.equal(check(),true);assert.equal(goal.phase,'complete')
  assert.equal(check(),false)
  // A long completed round must reconcile before the next dispatch.
  goal.phase='active'
  events.push({type:'turn/end',time:90000,data:{reason:{kind:'completed'}}})
  assert.equal(check(),true)
  assert.equal(goal.phase,'complete')
  events.pop()
  db.exec("update thread_goals set status='active'")
  goal.phase='active'
  for(let n=1;n<=3;n++){
    assert.equal(check(),false)
    events.push({type:'assistant/message',data:{content:'complete'}},{type:'turn/end',time:30,data:{reason:{kind:'completed'}}})
    if (n<3) add(++goal.roundsStarted)
  }
  assert.equal(check(),true);assert.equal(goal.phase,'paused')
  goal.phase='active';events.push({type:'user/message',data:{source:{kind:'user'}}})
  assert.equal(check(),false)
})

test('reworded native completion pauses only the matching automatic sequence',t=>{
  const root=mkdtempSync(join(tmpdir(),'goal-'))
  const db=new DatabaseSync(join(root,'goals_1.sqlite'))
  t.after(()=>{db.close();rmSync(root,{recursive:true,force:true})})
  db.exec("create table thread_goals(thread_id,objective,status,created_at_ms,updated_at_ms);insert into thread_goals values('T','child task','complete',12,29)")
  const goal={phase:'active',id:'G',revision:1,objective:'parent task',updatedAt:10,roundsStarted:2}
  const prompt=(round:number,time:number)=>({type:'user/message',time,data:{source:{kind:'goal',goalId:'G',revision:1,round}}})
  const events:any[]=[{type:'turn/start'},prompt(1,11),{type:'assistant/message',data:{message:{content:[{type:'text',text:'done'}]}}}]
  const agent={session:{get seq(){return events.length},eventAt:(i:number)=>events[i]}}
  const actions:string[]=[]
  const services:any={agents:{get:()=>agent},goals:{get:()=>goal,complete:()=>actions.push('complete'),pause:(_:any,r:any)=>{actions.push(r.id+':'+r.revision)}}}
  const check=()=>reconcileGoal({get:(key:string)=>services[key]},'session','T',root)
  goal.roundsStarted=1
  assert.equal(check(),true)
  goal.roundsStarted=2
  events.push({type:'turn/end',time:30,data:{reason:{kind:'completed'}}},{type:'turn/start'},prompt(2,32))
  assert.equal(check(),true)
  assert.deepEqual(actions,['G:1','G:1'])
  goal.updatedAt=31;assert.equal(check(),false);goal.updatedAt=10
  db.exec("update thread_goals set status='active'");assert.equal(check(),false)
  db.exec("update thread_goals set status='complete',updated_at_ms=31");assert.equal(check(),false)
  db.exec("update thread_goals set updated_at_ms=29")
  events.splice(3,0,{type:'user/message',data:{source:{kind:'user'}}})
  assert.equal(check(),false)
  events.splice(3,1)
  events[1].data.source.revision=2
  assert.equal(check(),false)
  events.length=0
  for(let n=1;n<=3;n++) events.push({type:'turn/start'},prompt(n,40+n),{type:'assistant/message',data:{message:{content:[{type:'text',text:String(n)}]}}},{type:'turn/end',time:50+n,data:{reason:{kind:'completed'}}})
  goal.roundsStarted=3
  assert.equal(check(),false)
  assert.equal(actions.length,2)
})

test('native completion in a later round pauses on finish or next dispatch and cannot cross a broken sequence', t => {
  const root = mkdtempSync(join(tmpdir(), 'goal-sequence-'))
  const db = new DatabaseSync(join(root, 'goals_1.sqlite'))
  t.after(() => { db.close(); rmSync(root, { recursive: true, force: true }) })
  db.exec("create table thread_goals(thread_id,objective,status,created_at_ms,updated_at_ms);insert into thread_goals values('T','child','complete',15,85)")
  const goal = { phase: 'active', id: 'G', revision: 1, objective: 'parent', updatedAt: 5, roundsStarted: 0 }
  const events: any[] = []
  const agent = { session: { get seq() { return events.length }, eventAt: (i: number) => events[i] } }
  const actions: string[] = []
  const services: any = {
    agents: { get: () => agent },
    goals: {
      get: () => goal,
      pause: () => actions.push('pause'),
      complete: () => actions.push('complete'),
    },
  }
  const check = () => reconcileGoal({ get: (key: string) => services[key] }, 'session', 'T', root)
  function start(time: number) {
    events.push({ type: 'turn/start', time }, {
      type: 'user/message', time,
      data: { source: { kind: 'goal', goalId: 'G', revision: 1, round: ++goal.roundsStarted } },
    })
  }
  function finish(time: number) {
    events.push({ type: 'assistant/message', data: { message: { content: [String(time)] } } },
      { type: 'turn/end', time, data: { reason: { kind: 'completed' } } })
  }
  start(10)
  finish(20)
  start(30)
  finish(50)
  start(60)
  assert.equal(check(), true)
  finish(90)
  start(100)
  assert.equal(check(), true)
  const middle = events[7]
  for (const boundary of [
    { type: 'turn/end', time: 50, data: { reason: { kind: 'aborted' } } },
    { type: 'goal/change' },
    undefined,
  ]) {
    events[7] = boundary
    assert.equal(check(), false)
  }
  events[7] = middle
  db.exec('update thread_goals set created_at_ms=25')
  assert.equal(check(), false)
  db.exec('update thread_goals set created_at_ms=15')
  finish(110)
  start(120)
  assert.equal(check(), false)
  assert.deepEqual(actions, ['pause', 'pause'])
})
