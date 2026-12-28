import { historySession, inspectHistorySession } from './history-native-projection.js'

const verifiedHosts = ['0.3.0-rc.1', '0.3.0-rc.2', '0.3.0-rc.3', '0.3.0-rc.4', '0.3.0-rc.5', '0.4.0-rc.1']

export function assertHistoryHost(version: string | undefined): void {
  if (!version || !verifiedHosts.includes(version)) {
    throw new Error(`当前 DSH ${version || '版本未知'} 未通过历史写入验证，禁止写入。已验证版本为 ${verifiedHosts.join('、')}`)
  }
}

/**
 * DSH 0.3.0-rc.1 through 0.3.0-rc.5 and 0.4.0-rc.1 have no public transcript-admission API. runMaintenance owns
 * idle admission, but its cached lastTurn does not follow externally appended
 * turn events. This deliberately version-pinned compatibility seam is the ONLY
 * internal-field access: reconcile the reserved maintenance object's counter
 * before its public runMaintenance finally restores idle and releases prompts.
 * Never apply this shim to another Host version without reviewing its loop.
 */
export async function maintainNativeHistory<T>(agentValue: unknown, version: string | undefined, task: () => Promise<T>): Promise<T> {
  assertHistoryHost(version)
  const agent = agentValue as {session?:unknown;phase?:{kind:string;lastTurn?:number};runMaintenance?:<R>(job:(signal:AbortSignal)=>Promise<R>)=>Promise<R>} | null
  const session = historySession(agent?.session)
  const before = inspectHistorySession(session)
  if (!agent || typeof agent.runMaintenance !== 'function' || agent.phase?.kind !== 'idle' || agent.phase.lastTurn !== before.turn || before.open) throw new Error('DSH 运行状态不支持安全历史导入或会话正在执行')
  return agent.runMaintenance(async signal => {
    const phase = agent.phase
    const property = phase && Object.getOwnPropertyDescriptor(phase,'lastTurn')
    if (phase?.kind !== 'maintenance' || phase.lastTurn !== before.turn || property?.writable !== true) throw new Error('DSH 维护状态结构已改变，拒绝历史导入')
    signal.throwIfAborted()
    try { return await task() }
    finally {
      // A failed flush may still leave an admitted batch in memory. Reconcile
      // that batch too; stable message IDs make the next import retry safe.
      phase.lastTurn = inspectHistorySession(session).turn
    }
  })
}
