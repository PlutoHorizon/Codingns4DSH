import { isHistoryContext } from '../../shared/contracts/history-display.js'
import { appendPluginRecord, type Session } from '@deepseek-ai/dsh-session-store'
import type { HistoryMessage } from '../../shared/contracts/history-import.js'
import { digest } from './native-history-reader.js'

export const HISTORY_RECORD = 'plugin:codingns/history-message' as const
export interface HistoryRecord { key: string; id: string; group: string; agent: string; message: HistoryMessage }
declare module '@deepseek-ai/dsh-session/types' {
  interface PluginRecordMap { 'plugin:codingns/history-message': HistoryRecord; 'plugin:codingns/history-admission': {turn:number} }
}
interface Event { type: string; seq?: number; time?: number; data?: any }
/** Session v4 batch admission validates the entire historical page before publishing it. */
export interface HistorySession {
  header: { version?: number; generation?: number }
  seq: number
  eventAt(seq: number): Event | undefined
  append(events: readonly unknown[]): unknown
}
export function historySession(value: unknown): HistorySession {
  const session = value as HistorySession | undefined
  if (!session || typeof session.eventAt !== 'function' || typeof session.append !== 'function' || !Number.isSafeInteger(session.seq)) throw new Error('DSH 不支持原生历史批量导入')
  if (session.seq > 100000) throw new Error('DSH 会话超过 100000 条事件，停止导入以限制资源占用')
  return session
}
export function inspectHistorySession(session: HistorySession) {
  let turn = 0, open = false, hasContent = false, hasSystem = false
  const imported = new Map<string, {text:string;role:string}>()
  let historyGroup = '', historyKey = '', groupSize = 0, hasAdmission = false, hasStep = false
  for (let i = 0; i < session.seq; i++) {
    const event = session.eventAt(i)
    if (event?.type === 'plugin:codingns/history-admission') hasAdmission = true
    if (event?.type === 'step/start') hasStep = true
    if (event?.type === HISTORY_RECORD) {
      const data = event.data as HistoryRecord
      hasContent = true
      imported.set(data.id, {text:data.message.text,role:data.message.role})
      groupSize = historyGroup === data.group ? groupSize + 1 : 1
      historyGroup = data.group; historyKey = data.key
    }
    if (event?.type === 'turn/start') { open = true; turn = Math.max(turn, event.data?.turn ?? 0) }
    if (event?.type === 'turn/end') open = false
    if (event?.type === 'system/message') hasSystem = true
    if (event?.type === 'user/message' || event?.type === 'assistant/message') {
      hasContent = true
      const id = event.type === 'user/message' ? event.data?.id : event.data?.message?.id
      if (typeof id === 'string' && id.startsWith('codingns-history-')) imported.set(id,{text:(event.type === 'user/message' ? event.data?.content : event.data?.message?.content)?.[0]?.text ?? '',role:event.type === 'user/message' ? 'user' : 'assistant'})
    }
  }
  return { turn, open, hasContent, hasSystem, imported, historyGroup, historyKey, groupSize, hasAdmission, hasStep }
}
export function historyMessageId(key: string, id: string): string { return `codingns-history-${digest(`${key}\0${id}`)}` }
/** History is presentation-only. The provider's bound native session owns continuation context. */
export function appendHistoryPage(session: HistorySession, key: string, agent: string, messages: readonly HistoryMessage[]): number {
  if (typeof appendPluginRecord !== 'function') throw new Error('DSH 当前版本不支持导入历史记录')
  const state = inspectHistorySession(session)
  if (state.open) throw new Error('DSH 会话正在运行，不能导入历史')
  const pending: HistoryRecord[] = []
  let group = state.historyKey === key ? state.historyGroup : '', size = state.historyKey === key ? state.groupSize : 0
  for (const m of messages) {
    const id = historyMessageId(key, m.id), old = state.imported.get(id)
    if (old) {
      const legacy = `${m.timestamp ? `[历史 · ${m.timestamp}]\n` : ''}${m.text}`
      if ((old.text !== m.text && old.text !== legacy) || old.role !== m.role) throw new Error('DSH 已导入消息与来源不一致，停止去重恢复')
      continue
    }
    // Retain a bounded display fragment; later pages continue the same group.
    if (!group || (m.role === 'user' && !isHistoryContext(m.text)) || size >= 100) { group = id; size = 0 }
    pending.push({key,id,group,agent,message:m}); size++
    state.imported.set(id,{text:m.text,role:m.role})
  }
  if (session.seq + pending.length + 3 > 100000) throw new Error('DSH 会话达到历史事件上限')
  // The host treats lastTurn=0 as a reusable blank draft and hides its title.
  // Reserve one CLOSED, step-free boundary. No model/tool step or elapsed-time
  // record is fabricated; actual historical turns live in the display records.
  if (pending.length && state.turn === 0) session.append([
    ['turn/start',{turn:1}],['turn/end',{turn:1,reason:{kind:'completed'}}],
  ])
  if (!state.hasAdmission && !state.hasStep && (pending.length || state.imported.size)) appendPluginRecord(session as Session,'plugin:codingns/history-admission',{turn:1})
  for (const record of pending) appendPluginRecord(session as Session, HISTORY_RECORD, record)
  return pending.length
}
