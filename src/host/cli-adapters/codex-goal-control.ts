import type { JsonRpcProcess } from './json-rpc-process.js'

export type Goal = {id:string;revision:number;phase:string;objective:string;activation?:string}
type Session = {threadId:string;turnId:string|null;rpc:Pick<JsonRpcProcess,'request'|'dispose'>}
type Native = {threadId:string;objective:string;status:string;createdAt?:number}

/** One controller per app-server, independent of the short-lived stream listeners.
 * Only DSH may schedule another round. Never create or reactivate a native Goal. */
export class CodexGoalControl {
  private managed=false
  private stopped=false
  private nativeActive=false
  private pending:Set<string>|undefined
  private owned:string|undefined
  private stopping:Promise<void>|undefined
  private interrupts=new Map<string,Promise<void>>()
  private terminal:string|undefined
  private generation=0
  private lastEnded:string|undefined
  private objective=''
  constructor(private readonly session:Session,private readonly current:()=>boolean,private readonly disarm?:()=>void) {}

  get tracking(){return this.managed || this.nativeActive}
  refresh(goal:Goal|undefined) {
    if(!goal) return
    this.managed=true
    this.stopped=goal.phase!=='active' || goal.activation==='disarmed'
    this.objective=goal.objective.trim()
    this.terminal=goal.phase==='complete'?'complete':undefined
  }
  change(goal:Goal|undefined,clear=false) {
    if(!goal && !clear) return
    if(goal) this.refresh(goal)
    else {this.managed=true;this.stopped=true;this.terminal=undefined}
    if(this.stopped) {
      this.generation++
      void this.stop(goal?.phase!=='complete')
    }
  }

  private call(method:string,params:unknown) {
    return this.session.rpc.request(method,params,{signal:AbortSignal.timeout(2500),killOnAbort:false})
  }
  private interrupt(id:string) {
    if(id===this.lastEnded) return Promise.resolve()
    const previous=this.interrupts.get(id)
    if(previous) return previous
    const threadId=this.session.threadId
    const job=this.call('turn/interrupt',{threadId,turnId:id}).then(()=>{},()=>{
      // A terminal notification may have won the race. Otherwise do not
      // leave this dedicated writer running after a failed interrupt.
      if(this.current() && this.interrupts.has(id)) this.session.rpc.dispose()
    })
    this.interrupts.set(id,job)
    // The acknowledgement only means the interrupt was accepted.
    setTimeout(()=>{
      if(this.interrupts.get(id)===job && this.current()) this.session.rpc.dispose()
      this.interrupts.delete(id)
    },5000).unref()
    return job
  }
  private async settle(threadId:string) {
    const read=async()=> (await this.call('thread/goal/get',{threadId}) as {goal:Native|null}).goal
    const before=await read()
    if(!this.current() || before===null) return
    if(before?.threadId!==threadId || !before.status) throw Error('invalid goal response')
    if(before.status!=='active') return
    const status=this.terminal==='complete' && before.objective.trim()===this.objective?'complete':'paused'
    await this.call('thread/goal/set',{threadId,status,origin:'automatic'})
    const after=await read()
    if(after!==null && (after?.threadId!==threadId || !['complete','paused','blocked','usageLimited','budgetLimited'].includes(after.status))) throw Error('native goal still active')
    this.nativeActive=false
  }
  async stop(cancel=true) {
    const {threadId,turnId}=this.session
    if(!threadId || !this.current() || (!this.managed && !this.nativeActive)) return
    const id=this.owned ?? turnId
    const interrupt=cancel && id ? this.interrupt(id) : undefined
    this.stopping??=this.settle(threadId).catch(()=>{
      if(!this.current()) return
      console.warn('[codingns4dsh] Codex goal stop unconfirmed; retiring dedicated writer',threadId)
      this.session.rpc.dispose()
    }).finally(()=>{this.stopping=undefined})
    await Promise.all([this.stopping,interrupt])
  }
  async start(send:()=>Promise<unknown>,readId:(result:unknown)=>string|null,automatic:boolean) {
    if(automatic) this.managed=true
    const generation=this.generation
    if(this.stopping) await this.stopping
    if(automatic && (this.stopped || generation!==this.generation)) throw Error('DSH 目标已暂停')
    const early=this.pending=new Set<string>()
    try {
      const response=await send()
      const id=readId(response)
      if(id) {
        early.delete(id)
        if(id!==this.lastEnded) this.owned=id
        if(generation!==this.generation) void this.interrupt(id)
      }
      return response
    } finally {
      this.pending=undefined
      for(const id of early) this.unowned(id)
    }
  }
  private unowned(id:string) {
    if(!this.tracking || id===this.lastEnded) return
    if(this.managed && !this.stopped) this.disarm?.()
    void this.interrupt(id)
    void this.stop(false)
  }
  observe(method:unknown,params:any,id:string|null,compacting:boolean) {
    if(!this.current() || !this.session.threadId || params?.threadId!==this.session.threadId) return
    if(method==='thread/goal/cleared') {
      if(this.nativeActive && this.managed && !this.stopped) this.disarm?.()
      this.nativeActive=false
    }
    if(method==='thread/goal/updated' && params.goal?.threadId===params.threadId) {
      const status=params.goal.status
      if(this.nativeActive && this.managed && !this.stopped && ['paused','blocked','usageLimited','budgetLimited'].includes(status)) this.disarm?.()
      this.nativeActive=status==='active'
      if(this.nativeActive && this.stopped) void this.stop(false)
    }
    if(!id) return
    if(method==='turn/started' && !compacting && id!==this.owned) {
      if(this.pending) this.pending.add(id)
      else this.unowned(id)
    }
    if(method==='turn/completed' || method==='turn/interrupted' || method==='turn/aborted' || method==='turn/cancelled') {
      this.lastEnded=id
      this.pending?.delete(id)
      this.interrupts.delete(id)
      if(this.owned===id) this.owned=undefined
    }
  }
}
