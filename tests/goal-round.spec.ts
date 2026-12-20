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
