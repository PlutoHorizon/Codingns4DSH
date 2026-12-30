import { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { existsSync } from 'node:fs'
import { createHash } from 'node:crypto'

type Event = { type:string; data:any; time:number }
type Session = { seq:number; eventAt(index:number):Event|undefined }
type Goal = { id:string; revision:number; objective:string; updatedAt:number; phase:string; roundsStarted:number }

// Inspect only consecutive automatic turns of this revision. Never use assistant
// prose as a completion signal. Identical short retries warrant a pause only.
function round(session:Session, goal:Goal) {
  let count=0, completed=0, last='', tools:string[]=[], end=0, answer=''
  const min=Math.max(0,session.seq-512)
  for(let i=session.seq-1;i>=min;i--){
    const e=session.eventAt(i)
    if(!e || e.type==='goal/change') break
    if(e.type==='turn/end'){
      if(e.data.reason?.kind!=='completed') break
      end=e.time
    }
    if(e.type==='tool/call') tools.push(JSON.stringify([e.data.name,e.data.arguments]))
    if(e.type==='assistant/message' && !answer) {
      const content=e.data.message?.content ?? e.data.content
      if (content != null) answer=JSON.stringify(content)
    }
    if(e.type==='user/message'){
      const s=e.data.source
      if(s?.kind==='user') break
      if(s?.kind!=='goal') continue
      if(s.goalId!==goal.id || s.revision!==goal.revision || s.round!==goal.roundsStarted-count) break
      if(count===0 && !end){ count++; continue }
      // Duration limits only the repeat heuristic, never authoritative completion.
      if((!answer && !tools.length) || !end || end<e.time || end-e.time>60000) return 'current'
      const digest=createHash('sha256').update(JSON.stringify([tools,answer])).digest('hex')
      if(last && last!==digest) break
      last=digest
      count++
      if(++completed>=3) return 'repeat'
      tools=[];answer='';end=0
    }
    if(e.type==='turn/start' && count===0) break
  }
  return count ? 'current' : undefined
}

// The current dispatch may follow a completed native goal. Only associate
// that event with this automatic turn or its immediately preceding round.
// A manual input, change of revision or interrupted round breaks the link.
function coversCompletion(session:Session, goal:Goal, created:number, updated:number) {
  let expected = goal.roundsStarted
  let end = Infinity
  let completionSeen = false
  // Scan only for a terminal mismatch. Require both timestamps to fall
  // inside one uninterrupted series of automatic rounds of this revision.
  for(let i=session.seq-1;i>=Math.max(0,session.seq-8192);--i) {
    const event=session.eventAt(i)
    if(!event || event.type==='goal/change') return false
    if(event.type==='turn/end') {
      if(event.data.reason?.kind!=='completed' || !Number.isFinite(event.time)) return false
      end=event.time
    }
    if(event.type!=='user/message') continue
    const src=event.data.source
    if(src?.kind==='user') return false
    if(src?.kind!=='goal') continue
    if(src.goalId!==goal.id || src.revision!==goal.revision || src.round!==expected) return false
    if(!completionSeen && event.time<=updated) {
      if(updated>end || expected<goal.roundsStarted-1) return false
      completionSeen=true
    }
    if(event.time<=created) return completionSeen && created<=end
    if(--expected<1) return false
    end=-Infinity
  }
  return false
}

function nativeStatus(thread:string,goal:Goal,home:string,session:Session) {
  const path=join(home,'goals_1.sqlite')
  const file=existsSync(path)?path:join(home,'state_5.sqlite')
  if(!existsSync(file)) return
  let db:DatabaseSync|undefined
  try {
    db=new DatabaseSync(file,{readOnly:true})
    db.exec('PRAGMA busy_timeout=0')
    const row=db.prepare('SELECT status,created_at_ms,updated_at_ms,objective FROM thread_goals WHERE thread_id=?').get(thread)
    if(!row || typeof row.objective!=='string' || !row.objective.trim()) return
    const created=Number(row.created_at_ms), updated=Number(row.updated_at_ms)
    if(!Number.isSafeInteger(created) || !Number.isSafeInteger(updated)
      || !Number.isSafeInteger(goal.updatedAt) || created<goal.updatedAt || updated<created) return
    if(row.objective.trim()===goal.objective.trim()) return row.status
    // A rewritten native objective may be a subgoal. Never mark the parent
    // complete on that evidence, only disarm automatic continuation.
    if(row.status==='complete' && created>goal.updatedAt && updated<=Date.now()
      && coversCompletion(session,goal,created,updated)) return 'paused'
  } catch { /* No authoritative completion evidence. */ }
  finally { db?.close() }
}

function goalAction(state: 'repeat' | 'current', status: unknown) {
  if (status === 'complete') return 'complete'
  if (state === 'repeat' || ['paused','blocked','usage_limited','budget_limited'].includes(String(status))) return 'pause'
  return undefined
}

// DSH alone schedules the rounds. Never start or resume a Codex goal here.
export function reconcileGoal(ctx:any,sessionId:string,thread:string|undefined,home=process.env.CODEX_HOME ?? join(homedir(),'.codex')) {
  if(!thread || !ctx?.get) return false
  try {
    const agent=ctx.get('agents')?.get(sessionId)
    const goals=ctx.get('goals')
    if(!agent?.session?.eventAt || !goals?.get) return false
    const goal:Goal=goals.get(agent)
    if(goal?.phase!=='active' || !goal.objective?.trim()) return false
    const state=round(agent.session,goal)
    if(!state) return false
    const status=nativeStatus(thread,goal,home,agent.session)
    const ref={id:goal.id,revision:goal.revision}
    const action = goalAction(state, status)
    if (!action) return false
    goals[action](agent,ref)
    return true
  } catch { return false }
}
