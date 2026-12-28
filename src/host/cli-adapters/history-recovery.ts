import { isHistoryContext } from '../../shared/contracts/history-display.js'
import type { HistoryMessage } from '../../shared/contracts/history-import.js'
import { CodexFileCitationNormalizer } from './codex-file-citations.js'
import { formatExecutionFailure } from './dsh-message-projector.js'
import { historyMessageId, type HistorySession } from './history-native-projection.js'
import { decodeRecord, digest, readLines, sameHistoryLayout, type HistoryHashCursor, type HistoryPage, type HistorySnapshot, type NativeHistoryReader, type Transcript } from './native-history-reader.js'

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
  let diagnosticText = EXIT
  for (let index = session.seq - 1; index >= 0; index--) {
    const event = session.eventAt(index)
    if (event === undefined || event.type.startsWith('plugin:codingns/history-')) continue
    const data = event.data
    if (endedAt === undefined) {
      if (event.type !== 'turn/end') continue
      if (data?.reason?.kind !== 'error' || data.reason.error?.code !== 'PROVIDER_ERROR'
        || !Number.isFinite(event.time)) return undefined
      const message = data.reason.error.message
      if (message === '请先完成历史导入/同步，再继续原生会话') continue
      if (message !== EXIT && !(typeof message === 'string'
        && /^thread [0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12} already has an active writer$/i.test(message))) return undefined
      diagnosticText = message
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
      if (diagnostic !== formatExecutionFailure('codex', diagnosticText)) return undefined
    }
  }
}

// A cancelled startup can persist settings without opening a native turn.
// Call only after verifying the existing prefix, identity and layout.
export async function onlyThreadSettings(
  source: Transcript, snapshot: HistorySnapshot, offset: number, signal: AbortSignal,
): Promise<boolean> {
  const head = snapshot.spans.at(-1)
  if (source.agent !== 'codex' || !head || offset < head.start || offset >= snapshot.size
    || snapshot.size - offset > 1024 * 1024) return false
  const raw = await readLines(head.file, offset - head.start, undefined, signal)
  return !raw.partial && raw.stamp === head.stamp && raw.offset === head.size && raw.lines.length > 0
    && raw.lines.every(({ value }) => value.type === 'event_msg'
      && value.payload?.type === 'thread_settings_applied' && value.payload.thread_id === source.providerSessionId)
}

export async function planInterruptedCodexSync(
  reader: NativeHistoryReader, previous: Transcript, source: Transcript, snapshot: HistorySnapshot,
  saved: Checkpoint, session: HistorySession, known: ReadonlyMap<string, string>, displayed: ReadonlyMap<string, {text: string; role: string}>,
  signal: AbortSignal, cursor?: HistoryHashCursor,
): Promise<{ page: HistoryPage; skipId?: string; live?: boolean }> {
  const refuse = () => new Error('上次原生续接中断，现有记录不足以安全核对；已保留导入进度')
  if (saved.offset > 0 && saved.prefixLength === saved.offset && snapshot.identity === saved.identity
    && sameHistoryLayout(previous, source) && await onlyThreadSettings(source, snapshot, saved.offset, signal)
    && await reader.prefix(snapshot, saved.offset, signal) === saved.prefix) {
    return { page: { offset: snapshot.size, size: snapshot.size, identity: snapshot.identity, stamp: snapshot.stamp, partial: false, messages: [] } }
  }
  // A completed provider turn can outlive its cursor commit (e.g. a large rollout).
  // Confirm the original binding and immutable prefix before acknowledging any bytes.
  const completed = source.agent === 'codex' && completedTurn(session)
  if (completed && saved.offset > 0 && saved.prefixLength === saved.offset
    && sameHistoryLayout(previous, source) && snapshot.identity === saved.identity
    && await reader.prefix(snapshot, saved.offset, signal, cursor) === saved.prefix) {
    const offset = await completedBoundary(source, snapshot, saved.offset, completed, signal)
    if (offset !== undefined) return {
      live: true,
      page: { offset, size: snapshot.size, identity: snapshot.identity, stamp: snapshot.stamp, partial: false, messages: [] },
    }
  }
  const failureTurn = recoverableTurn(session)
  if (failureTurn && source.agent === 'codex') {
    if (!sameHistoryLayout(previous, source) || snapshot.identity !== saved.identity) throw new Error('续聊恢复：日志布局已改变 [Q_LAYOUT]')
    if (saved.prefixLength !== saved.offset || saved.offset <= 0 || await reader.prefix(snapshot, saved.offset, signal) !== saved.prefix) throw new Error('续聊恢复：历史前缀不匹配 [Q_PREFIX]')
    const boundary = await verifiedBoundary(source,snapshot,saved.offset,session,signal)
    if (typeof boundary !== 'number') throw new Error('续聊恢复：未能安全匹配回合 ['+boundary+']')
    // A later independent turn is not part of the failed live request.
    // Return a verified cut; the standard sync loop imports the rest.
    return {page:{offset:boundary,size:snapshot.size,identity:snapshot.identity,stamp:snapshot.stamp,partial:false,messages:[]}}
  }
  const failure = interruptedTurn(session)
  if (source.agent !== 'codex' || !saved.offset || previous.file !== source.file) throw refuse()

  if (!failure) {
    let code = 'NO_END'
    for (let i=session.seq-1;i>=0;i--) {
      const e=session.eventAt(i)
      if(e?.type!=='turn/end')continue
      const reason=e.data?.reason
      const msg=reason?.error?.message
      if(msg==='请先完成历史导入/同步，再继续原生会话')continue
      const categories=['completed','interrupted','blocked','max-tokens']
      code=categories.includes(reason?.kind)?reason.kind:'OTHER_END'
      if(reason?.kind==='error')code=reason.error?.code!=='PROVIDER_ERROR'?'NON_PROVIDER':
        msg===EXIT?'EXIT_FORMAT':/already has an active writer/.test(msg)?'WRITER_FORMAT':
        quotaError.test(msg)?'QUOTA_FORMAT':/历史|同步/.test(msg)?'SYNC_ERROR':
        /timeout|timed out|超时/i.test(msg)?'TIMEOUT':/interrupt|中断|取消|cancel/i.test(msg)?'CANCEL':
        /退出|exit/i.test(msg)?'EXIT_OTHER':'OTHER_PROVIDER'
      break
    }
    throw new Error('未能确认上次续接，保留同步位置 ['+code+']')
  }
  // Live turns advance offset without increasing the imported byte counter.
  // Never replay the already projected live turns as imported messages.
  const mixed = saved.bytes !== saved.offset
  if (mixed && (!Number.isSafeInteger(saved.bytes) || saved.bytes < 0 || saved.bytes > saved.offset
    || saved.prefixLength !== saved.offset || !sameHistoryLayout(previous, source)
    || snapshot.identity !== saved.identity || saved.offset < snapshot.spans.at(-1)!.start
    || saved.offset >= snapshot.size)) throw refuse()
  const old = await reader.snapshot(previous)
  if (old.identity !== saved.identity || (mixed && old.stamp !== snapshot.stamp)
    || await reader.prefix(old, saved.prefixLength, signal) !== saved.prefix) throw refuse()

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
        if (!(Date.parse(line.value.timestamp) > failure.endedAt)) throw new Error('原生日志在上次续接结束前已有写入；无法排除重复，已保留同步位置')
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
  let offset = mixed ? saved.offset : 0
  if (mixed) {
    // Prefix hash protects the exact previously committed bytes. Check that
    // the corresponding projections still exist before accepting the tail.
    for (const id of known.keys()) {
      if (!displayed.has(historyMessageId(saved.key, id))) throw refuse()
      matched.add(id)
    }
  }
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
function recoverableTurn(session: HistorySession) {
  let aborted = false
  let providerError: string | undefined
  let goal = false
  let end: number | undefined, turn: number | undefined, prompt: string | undefined
  for (let i = session.seq - 1; i >= 0; i--) {
    const event = session.eventAt(i)
    if (!event) continue
    const data = event.data
    if (event.type === 'turn/end') {
      const reason = data?.reason
      if (end !== undefined || !Number.isFinite(event.time)) return
      aborted = reason?.kind === 'aborted' && reason.reason?.kind === 'user'
      if (!aborted) {
        if (reason?.kind !== 'error' || reason.error?.code !== 'PROVIDER_ERROR') return
        const message = reason.error.message
        if (message === '请先完成历史导入/同步，再继续原生会话' || message === '另一导入会话正在续接或保存，请稍后发送') continue
        if (!quotaError.test(message)) {
          if (typeof message !== 'string' || !/^unexpected status 5\d\d\b/i.test(message)) return
          providerError = message
        }
      }
      end = event.time
      turn = data.turn
    } else if (end !== undefined && event.type === 'user/message' && ['user','goal'].includes(data?.source?.kind)) {
      goal = data.source.kind === 'goal'
      if (prompt || !Array.isArray(data.content) || !data.content.every((p: any) => p?.type === 'text' && typeof p.text === 'string')) return
      prompt = data.content.map((p: {text: string}) => p.text).join('\n\n').trim()
      if (!prompt) return
    } else if (end !== undefined && event.type === 'turn/start') {
      if (!prompt || data?.turn !== turn || typeof event.time !== 'number' || !(event.time <= end)) return
      // Legacy adapters skipped goal input and reused the previous injected step.
      // Only allow that exact control message for a proven failed native request.
      let legacyStep: string | undefined
      if (goal && providerError) {
        for (let j=i-1; j>=0; j--) {
          const prev=session.eventAt(j)
          if (prev?.type === 'turn/start') break
          if (prev?.type !== 'user/message') continue
          const m=prev.data
          if (m?.source?.kind === 'user' || m?.source?.kind === 'goal') break
          if (m?.source?.kind !== 'model-selection' || m.source.form !== 'notice' ||
              !m.id?.startsWith('codingns-external-step-')) continue
          if (Array.isArray(m.content) && m.content.every((part:any)=>part.type==='text' && typeof part.text==='string'))
            legacyStep=m.content.map((part:{text:string})=>part.text).join('\n').trim()
          break
        }
      }
      return { start: event.time, end, prompt, aborted, providerError, legacyStep }
    }
  }
}

// A quota failure can follow visible assistant text and tools. Acknowledge only
// one verified live turn, never project its output a second time.
export async function verifiedQuotaTurn(
  source: Transcript, snapshot: HistorySnapshot, offset: number, session: HistorySession, signal?: AbortSignal,
): Promise<boolean> {
  return await verifiedBoundary(source,snapshot,offset,session,signal) === snapshot.size
}

async function verifiedBoundary(
  source: Transcript, snapshot: HistorySnapshot, offset: number, session: HistorySession, signal?: AbortSignal,
): Promise<number|string> {
  if (source.agent !== 'codex' || snapshot.size - offset > 32 * 1024 * 1024) return 'Q_HEAD'
  const failure = recoverableTurn(session)
  const head = snapshot.spans.at(-1)
  if (!failure || !head || offset < head.start || offset > snapshot.size) return 'Q_HEAD'
  if (offset === snapshot.size) return snapshot.size
  let id: string | undefined, matched = false, terminal = false
  let at = offset - head.start
  while (at < head.size) {
    const raw = await readLines(head.file, at, undefined, signal)
    if (raw.partial || raw.offset <= at || raw.stamp !== head.stamp) return 'Q_PARTIAL'
    for (const {value, start} of raw.lines) {
      const time = Date.parse(value.timestamp)
      // Codex may append a bookkeeping event well after a terminal quota
      // error, even before the next task_started. Commit only the verified
      // prefix. The ordinary importer owns this event and all later records.
      if (matched && terminal && time > failure.end && value.type === 'event_msg') {
        const p = value.payload
        const nextTurn = p?.type === 'task_started' && typeof p.turn_id === 'string' && p.turn_id && p.turn_id !== id
        if (nextTurn || (time > failure.end + 2000 && typeof p?.type === 'string' && p.type !== 'task_started')) {
          return head.start + start
        }
      }
      if (!(time >= failure.start - 2000 && time <= failure.end + 2000)) return 'Q_TIME'
      const p = value.payload
      if (value.type === 'event_msg') {
        if (p?.type === 'task_started') {
          if (id || typeof p.turn_id !== 'string' || !p.turn_id) return 'Q_DUP'
          id = p.turn_id
        }
        if (p?.turn_id && p.turn_id !== id) return 'Q_ID'
        if (p?.type === 'task_complete' || p?.type === 'turn_aborted' ||
            (p?.type === 'error' && (quotaError.test(p.message) || p.codex_error_info === 'usage_limit_exceeded'))) {
          if (!id || !matched || (p.type !== 'error' && p.turn_id !== id)) return 'Q_TERM'
          if (failure.providerError && (p.type !== 'task_complete' || p.error?.message !== failure.providerError ||
            p.last_agent_message || Math.abs(time - failure.end) > 2000)) return 'Q_ERROR'
          if (failure.aborted && (p.type !== 'turn_aborted' || Math.abs(time - failure.end) > 2000)) return 'Q_TERM'
          terminal = true
        }
      }
      for (const message of decodeRecord('codex', value, start)) {
        if (terminal) return 'Q_AFTER'
        if (failure.providerError && message.role !== 'user') return 'Q_OUTPUT'
        if (message.role !== 'user' || isHistoryContext(message.text)) continue
        if (!id || matched || (message.text.trim() !== failure.prompt && message.text.trim() !== failure.legacyStep)) return 'Q_USER'
        matched = true
      }
    }
    at = raw.offset
  }
  return matched && terminal ? snapshot.size : matched ? 'Q_OPEN' : 'Q_MISSING'
}

// Only match a single, closed, non-imported text turn. Do not use the rendered
// transcript (it can truncate text) or a matching "continue" prompt alone.
function completedTurn(session: HistorySession) {
  let end: number | undefined, turn: number | undefined, prompt: string | undefined
  const replies: string[] = []
  const calls = new Set<string>()
  const results = new Map<string, number>()
  let compacted = 0
  for (let i = session.seq - 1; i >= 0; --i) {
    const e = session.eventAt(i)
    if (!e) return
    const data = e.data
    if (end === undefined) {
      if (e.type === 'session/end-seed') continue
      if (e.type !== 'turn/end' || data?.reason?.kind !== 'completed'
        || !Number.isSafeInteger(data.turn) || typeof e.time !== 'number') return
      end = e.time
      turn = data.turn
      continue
    }
    if (e.type === 'turn/start') {
      if (data?.turn !== turn || typeof e.time !== 'number' || !(e.time <= end) || !prompt || !replies.length
        || results.size) return
      return { start: e.time, end, prompt, replies: replies.reverse(), calls, compacted }
    }
    if (e.type === 'turn/end' || e.type.startsWith('plugin:codingns/history-')) return
    if (e.type === 'user/message' && ['user','goal'].includes(data?.source?.kind)) {
      if (prompt || !Array.isArray(data.content) || data.content.length !== 1
        || data.content[0]?.type !== 'text' || typeof data.content[0].text !== 'string') return
      prompt = data.content[0].text.trim()
      if (!prompt) return
    }
    if (e.type === 'assistant/message') {
      if (data?.turn !== turn || !Array.isArray(data.message?.content)) return
      for (const block of [...data.message.content].reverse()) {
        if (block.type === 'text' && typeof block.text === 'string' && block.text.trim()) replies.push(digest(block.text.trim()))
      }
    }
    if (e.type === 'compaction/end') compacted++
    if (e.type === 'tool/call' || e.type === 'tool/result') {
      const call = e.type === 'tool/call'
      const id = call ? data?.callId : data?.message?.toolCallId
      if (typeof id !== 'string' || !id || data?.turn !== turn) return
      // A streamed command may produce multiple call/result pairs with the
      // same ID. Walking backwards, consume one result per call, in its step.
      const key = JSON.stringify([data.step, id])
      const count = results.get(key) ?? 0
      if (!call) results.set(key, count + 1)
      else {
        if (!count) return
        if (count === 1) results.delete(key)
        else results.set(key, count - 1)
        calls.add(id)
      }
    }
  }
}

// DSH persists the driver's Markdown projection. Replay one native item at a
// time so a partial citation cannot cross a message boundary.
function renderedReplyDigest(text: string): string {
  const normalizer = new CodexFileCitationNormalizer()
  const chunks = [...normalizer.push({ type: 'text-delta', text }), ...normalizer.flush()]
  return digest(chunks.map(chunk => chunk.type === 'text-delta' ? chunk.text : '').join('').trim())
}

async function completedBoundary(
  source: Transcript, snapshot: HistorySnapshot, offset: number,
  turn: NonNullable<ReturnType<typeof completedTurn>>, signal: AbortSignal,
): Promise<number | undefined> {
  const head = snapshot.spans.at(-1)
  if (!head || offset < head.start || offset >= snapshot.size) return
  let at = offset - head.start, user = false, replies = 0, compacted = 0
  let lastNativeReply: string | undefined
  let id: string | undefined
  const pending = new Set<string>()
  const commands = new Set([...turn.calls].map(call => call.replace(/^codingns-history-\d+-\d+-/, '')))
  while (at < head.size) {
    const raw = await readLines(head.file, at, undefined, signal, head.size)
    if (raw.stamp !== head.stamp || raw.offset <= at || raw.partial) return
    for (const {value, end} of raw.lines) {
      const p = value.payload, time = Date.parse(value.timestamp)
      if (!p || !(time >= turn.start - 2000 && time <= turn.end + 2000)
        || (p.thread_id != null && p.thread_id !== source.providerSessionId)) return
      if (value.type === 'event_msg' && p.type === 'task_started') {
        if (id || typeof p.turn_id !== 'string' || !p.turn_id) return
        id = p.turn_id
        continue
      }
      if (p.turn_id != null && p.turn_id !== id) return
      if (!id) {
        if (value.type !== 'event_msg' || p.type !== 'thread_settings_applied' || p.thread_id !== source.providerSessionId) return
        continue
      }
      if (value.type === 'event_msg') {
        if (p.type === 'turn_aborted' || p.type === 'error') return
        if (p.type === 'item_completed' && p.item?.type === 'CommandExecution' && !commands.has(p.item.id)) return
        if (p.type !== 'task_complete') continue
        if (!user || p.turn_id !== id || p.error || Math.abs(time - turn.end) > 2000
          || pending.size || replies !== turn.replies.length || compacted !== turn.compacted
          || typeof p.last_agent_message !== 'string' || digest(p.last_agent_message.trim()) !== lastNativeReply) return
        // Anything appended by a later client belongs to the ordinary sync loop.
        return head.start + end
      }
      if (value.type === 'compacted') compacted++
      if (value.type !== 'response_item') continue
      if (['function_call','custom_tool_call','function_call_output','custom_tool_call_output'].includes(p.type)) {
        if (!user || !turn.calls.size || typeof p.call_id !== 'string' || !p.call_id) return
        if (p.type.endsWith('_output')) {
          if (!pending.delete(p.call_id)) return
        } else {
          if (pending.has(p.call_id)) return
          pending.add(p.call_id)
        }
        continue
      }
      if (p.type !== 'message' || p.role === 'system' || p.role === 'developer') continue
      if (!Array.isArray(p.content) || p.content.length !== 1) return
      const part = p.content[0]
      if (typeof part?.text !== 'string') return
      if (p.role === 'user') {
        if (user || part.type !== 'input_text' || part.text.trim() !== turn.prompt) return
        user = true
      } else {
        if (!user || p.role !== 'assistant' || part.type !== 'output_text') return
        // Keep task_complete tied to the raw response, even when DSH rendered a link.
        lastNativeReply = digest(part.text.trim())
        const expected = turn.replies[replies++]
        if (!expected || (lastNativeReply !== expected && renderedReplyDigest(part.text) !== expected)) return
      }
    }
    at = raw.offset
  }
}
