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
