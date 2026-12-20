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
    if(e.type==='assistant/message' && !answer) answer=JSON.stringify(e.data.content ?? [])
    if(e.type==='user/message'){
      const s=e.data.source
      if(s?.kind==='user') break
      if(s?.kind!=='goal') continue
      if(s.goalId!==goal.id || s.revision!==goal.revision || s.round!==goal.roundsStarted-count) break
      if(count===0 && !end){ count++; continue }
      // Duration limits only the repeat heuristic, never authoritative completion.
      if(!end || end<e.time || end-e.time>60000) return 'current'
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

function nativeStatus(thread:string,goal:Goal,home:string) {
  const path=join(home,'goals_1.sqlite')
  const file=existsSync(path)?path:join(home,'state_5.sqlite')
  if(!existsSync(file)) return
  let db:DatabaseSync|undefined
  try {
    db=new DatabaseSync(file,{readOnly:true})
    db.exec('PRAGMA busy_timeout=0')
    const row=db.prepare('SELECT status,created_at_ms,updated_at_ms,objective FROM thread_goals WHERE thread_id=?').get(thread)
    if(row && typeof row.objective==='string' && row.objective.trim()===goal.objective.trim()
      && Number(row.updated_at_ms)>=goal.updatedAt && Number(row.created_at_ms)>=goal.updatedAt) return row.status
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
    const status=nativeStatus(thread,goal,home)
    const ref={id:goal.id,revision:goal.revision}
    const action = goalAction(state, status)
    if (!action) return false
    goals[action](agent,ref)
    return true
  } catch { return false }
}
