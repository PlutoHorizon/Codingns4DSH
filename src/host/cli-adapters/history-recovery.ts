import { isHistoryContext } from '../../shared/contracts/history-display.js'
import type { HistoryMessage } from '../../shared/contracts/history-import.js'
import { formatExecutionFailure } from './dsh-message-projector.js'
import { historyMessageId, type HistorySession } from './history-native-projection.js'
import { decodeRecord, digest, readLines, sameHistoryLayout, type HistoryPage, type HistorySnapshot, type NativeHistoryReader, type Transcript } from './native-history-reader.js'

interface Checkpoint {
  key: string
  offset: number
  prefixLength: number
  prefix: string
  identity: string
  bytes: number
}

const EXIT = 'Agent 进程已退出'
const RECOVERY_TEXT_LIMIT = 8 * 1024 * 1024

function interruptedTurn(session: HistorySession): { endedAt: number; userText: string } | undefined {
  const passive = new Set(['agent/inbox/spliced', 'step/start', 'step/end', 'system/message',
    'user/message', 'request/header', 'request/context', 'assistant/attempt', 'model/selection'])
  let endedAt: number | undefined
  let turn: number | undefined
  let userText: string | undefined
  let attempts = 0
  for (let index = session.seq - 1; index >= 0; index--) {
    const event = session.eventAt(index)
    if (event === undefined || event.type.startsWith('plugin:codingns/history-')) continue
    const data = event.data
    if (endedAt === undefined) {
      if (event.type !== 'turn/end') continue
      if (data?.reason?.kind !== 'error' || data.reason.error?.code !== 'PROVIDER_ERROR'
        || data.reason.error?.message !== EXIT || !Number.isFinite(event.time)) return undefined
      endedAt = event.time
      turn = data.turn
      continue
    }
    if (event.type === 'turn/start') {
      return data?.turn === turn && userText !== undefined && attempts === 1 ? { endedAt, userText } : undefined
    }
    if (!passive.has(event.type)) return undefined
    if (event.type === 'user/message' && data?.source?.kind === 'user') {
      if (userText !== undefined || !Array.isArray(data.content) || !data.content.every((part: { type?: string; text?: string }) => part?.type === 'text' && typeof part.text === 'string')) return undefined
      userText = data.content.map((part: { text: string }) => part.text).join('\n\n').trim()
      if (!userText) return undefined
    }
    if (event.type === 'assistant/attempt') {
      if (!Array.isArray(data?.stream) || data.turn !== turn || ++attempts > 1) return undefined
      let diagnostic = ''
      for (const item of data.stream) {
        if (item.type === 'text-chunks' && Array.isArray(item.texts)) diagnostic += item.texts.join('')
        else if (item.type !== 'chunk' || !['block-start','block-end','finish'].includes(item.chunk?.type)
          || (item.chunk.type === 'block-start' && item.chunk.blockType !== 'text')
          || (item.chunk.type === 'block-end' && item.chunk.block?.type !== 'text')) return undefined
      }
      if (diagnostic !== formatExecutionFailure('codex', EXIT)) return undefined
    }
  }
}

export async function planInterruptedCodexSync(
  reader: NativeHistoryReader, previous: Transcript, source: Transcript, snapshot: HistorySnapshot,
  saved: Checkpoint, session: HistorySession, known: ReadonlyMap<string, string>, displayed: ReadonlyMap<string, {text: string; role: string}>,
  signal: AbortSignal,
): Promise<{ page: HistoryPage; skipId?: string }> {
  const refuse = () => new Error('上次原生续接中断，现有记录不足以安全核对；已保留导入进度')
  if (saved.prefixLength === saved.offset && saved.offset > 0 && sameHistoryLayout(previous, source)
    && snapshot.identity === saved.identity && await verifiedQuotaTurn(source, snapshot, saved.offset, session, signal)
    && await reader.prefix(snapshot, saved.offset, signal) === saved.prefix) {
    return { page: { offset: snapshot.size, size: snapshot.size, identity: snapshot.identity, stamp: snapshot.stamp, partial: false, messages: [] } }
  }
  const failure = interruptedTurn(session)
  if (source.agent !== 'codex' || !failure || saved.bytes !== saved.offset || !saved.offset || previous.file !== source.file) throw refuse()
  const old = await reader.snapshot(previous)
  if (old.identity !== saved.identity || await reader.prefix(old, saved.prefixLength, signal) !== saved.prefix) throw refuse()

  // The old single-file import predates chain-wide offsets. Keep those IDs
  // when replaying the retained head prefix, including records without IDs.
  if (!sameHistoryLayout(previous, source)) {
    if (previous.bases?.length || !source.bases?.length) throw refuse()
    source.legacyOffsetsAt = previous.file
  }
  const physicalOffset = saved.offset - old.spans.at(-1)!.start
  const headStart = snapshot.spans.at(-1)!.start
  const open = new Set<string>()
  let skipId: string | undefined, seenUser = false, at = physicalOffset, sawTerminal = false
  let seenNativeDelta = false
  do {
    const raw = await readLines(source.file, at, undefined, signal)
    if (raw.stamp !== snapshot.spans.at(-1)!.stamp || raw.partial && raw.offset === at) throw new Error('Codex 日志仍在写入，请在会话空闲后再同步')
    for (const line of raw.lines) {
      if (!seenNativeDelta) {
        if (!(Date.parse(line.value.timestamp) > failure.endedAt)) throw refuse()
        seenNativeDelta = true
      }
      if (line.value.type === 'event_msg') {
        const { type, turn_id: id } = line.value.payload ?? {}
        if (type === 'task_started') {
          if (typeof id !== 'string') throw refuse()
          open.add(id)
        }
        if (type === 'task_complete' || type === 'turn_aborted') {
          if (typeof id !== 'string') throw refuse()
          open.delete(id)
          sawTerminal = true
        }
      }
      if (!seenUser) for (const message of decodeRecord('codex', line.value, headStart + line.start,
        source.legacyOffsetsAt ? `byte-${line.start}` : undefined)) {
        if (message.role !== 'user' || isHistoryContext(message.text)) continue
        seenUser = true
        if (message.text.trim() === failure.userText) skipId = message.id
      }
    }
    if (raw.partial) throw new Error('Codex 日志末行尚未完成，请稍后再同步')
    if (at === raw.offset) break
    at = raw.offset
  } while (at < snapshot.size - headStart)
  if (open.size || seenNativeDelta && !sawTerminal) throw new Error('Codex 原生回合仍未结束，请在会话空闲后再同步')

  const messages: HistoryMessage[] = []
  const matched = new Set<string>()
  const pending = new Map<string, string>()
  let offset = 0
  let budget = 0
  let final: HistoryPage | undefined
  while (offset < snapshot.size) {
    final = await reader.page(source, offset, signal, snapshot)
    if (final.partial || final.offset <= offset) throw new Error('Codex 历史尚未写完，请稍后再同步')
    for (const message of final.messages) {
      const hash = digest(JSON.stringify(message))
      const previousHash = known.get(message.id)
      if (previousHash !== undefined) {
        if (previousHash !== hash || !displayed.has(historyMessageId(saved.key, message.id))) throw refuse()
        matched.add(message.id)
      } else if (!pending.has(message.id)) {
        budget += Buffer.byteLength(message.text)
        if (budget > RECOVERY_TEXT_LIMIT || messages.length >= 20000) throw new Error('待恢复历史量过大，保留导入进度')
        pending.set(message.id, hash)
        messages.push(message)
      } else if (pending.get(message.id) !== hash) throw refuse()
    }
    offset = final.offset
  }
  if (!final || matched.size !== known.size || (await reader.snapshot(source)).stamp !== snapshot.stamp) throw refuse()
  return { page: { ...final, messages }, ...(skipId !== undefined ? { skipId } : {}) }
}

const quotaError = /^(?:you['’]ve hit your usage limit\b|usage_limit_reached\b)/i

// A retry rejected by beforeTurn never reached Codex. Look through only those
// specific errors, never through an unrelated successful or failed turn.
function quotaTurn(session: HistorySession) {
  let end: number | undefined, turn: number | undefined, prompt: string | undefined
  for (let i = session.seq - 1; i >= 0; i--) {
    const event = session.eventAt(i)
    if (!event) continue
    const data = event.data
    if (event.type === 'turn/end') {
      const reason = data?.reason
      if (end !== undefined || reason?.kind !== 'error' || reason.error?.code !== 'PROVIDER_ERROR') return
      const message = reason.error.message
      if (message === '请先完成历史导入/同步，再继续原生会话') continue
      if (!quotaError.test(message) || !Number.isFinite(event.time)) return
      end = event.time
      turn = data.turn
    } else if (end !== undefined && event.type === 'user/message' && data?.source?.kind === 'user') {
      if (prompt || !Array.isArray(data.content) || !data.content.every((p: any) => p?.type === 'text' && typeof p.text === 'string')) return
      prompt = data.content.map((p: {text: string}) => p.text).join('\n\n').trim()
      if (!prompt) return
    } else if (end !== undefined && event.type === 'turn/start') {
      if (!prompt || data?.turn !== turn || typeof event.time !== 'number' || !(event.time <= end)) return
      return { start: event.time, end, prompt }
    }
  }
}

// A quota failure can follow visible assistant text and tools. Acknowledge only
// one verified live turn, never project its output a second time.
export async function verifiedQuotaTurn(
  source: Transcript, snapshot: HistorySnapshot, offset: number, session: HistorySession, signal?: AbortSignal,
): Promise<boolean> {
  if (source.agent !== 'codex' || snapshot.size - offset > 32 * 1024 * 1024) return false
  const failure = quotaTurn(session)
  const head = snapshot.spans.at(-1)
  if (!failure || !head || offset < head.start || offset > snapshot.size) return false
  if (offset === snapshot.size) return true
  let id: string | undefined, matched = false, terminal = false
  let at = offset - head.start
  while (at < head.size) {
    const raw = await readLines(head.file, at, undefined, signal)
    if (raw.partial || raw.offset <= at || raw.stamp !== head.stamp) return false
    for (const {value, start} of raw.lines) {
      const time = Date.parse(value.timestamp)
      if (!(time >= failure.start - 2000 && time <= failure.end + 2000)) return false
      const p = value.payload
      if (value.type === 'event_msg') {
        if (p?.type === 'task_started') {
          if (id || typeof p.turn_id !== 'string' || !p.turn_id) return false
          id = p.turn_id
        }
        if (p?.turn_id && p.turn_id !== id) return false
        if (p?.type === 'task_complete' || p?.type === 'turn_aborted' ||
            (p?.type === 'error' && (quotaError.test(p.message) || p.codex_error_info === 'usage_limit_exceeded'))) {
          if (!id || !matched || (p.type !== 'error' && p.turn_id !== id)) return false
          terminal = true
        }
      }
      for (const message of decodeRecord('codex', value, start)) {
        if (terminal) return false
        if (message.role !== 'user' || isHistoryContext(message.text)) continue
        if (!id || matched || message.text.trim() !== failure.prompt) return false
        matched = true
      }
    }
    at = raw.offset
  }
  return matched && terminal
}
