import { CodexReplyBudget, renderCodexReply } from './codex-file-citations.js'
import type { HistorySession } from './history-native-projection.js'
import {
  digest, readLines, sameHistoryLayout,
  type HistoryHashCursor, type HistorySnapshot, type NativeHistoryReader, type Transcript,
} from './native-history-reader.js'

interface CompletedTurn {
  start: number
  end: number
  prompt: string
  replies: string[]
  calls: Set<string>
  compacted: number
}

// Only the caller may commit a cursor. No match leaves other recovery paths intact.
export async function verifiedCompletedBoundary(
  reader: NativeHistoryReader, previous: Transcript, source: Transcript, snapshot: HistorySnapshot,
  saved: { offset: number; prefixLength: number; identity: string; prefix: string },
  session: HistorySession, signal: AbortSignal, cursor?: HistoryHashCursor,
): Promise<number | undefined> {
  if (source.agent !== 'codex' || saved.offset <= 0 || saved.prefixLength !== saved.offset
    || !sameHistoryLayout(previous, source) || snapshot.identity !== saved.identity) return
  const turn = completedTurn(session)
  if (!turn || await reader.prefix(snapshot, saved.offset, signal, cursor) !== saved.prefix) return
  return completedBoundary(source, snapshot, saved.offset, turn, signal)
}

// Only match a single, closed, non-imported text turn. Do not use the rendered
// transcript (it can truncate text) or a matching "continue" prompt alone.
function completedTurn(session: HistorySession): CompletedTurn | undefined {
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

// DSH may store a rendered reply. The terminal event must still match the
// original native item, even if two different items would render identically.
class ReplyVerifier {
  private readonly budget = new CodexReplyBudget()
  private index = 0
  private lastNative?: string

  constructor(private readonly expected: readonly string[]) {}

  accept(text: string): boolean {
    const expected = this.expected[this.index]
    if (expected === undefined) return false
    const native = digest(text.trim())
    if (native !== expected && digest(renderCodexReply(text, this.budget).trim()) !== expected) return false
    this.lastNative = native
    this.index++
    return true
  }

  complete(final: unknown): boolean {
    return this.index === this.expected.length && typeof final === 'string'
      && digest(final.trim()) === this.lastNative
  }
}

async function completedBoundary(
  source: Transcript, snapshot: HistorySnapshot, offset: number,
  turn: CompletedTurn, signal: AbortSignal,
): Promise<number | undefined> {
  const head = snapshot.spans.at(-1)
  if (!head || offset < head.start || offset >= snapshot.size) return
  let at = offset - head.start, user = false, compacted = 0
  const replies = new ReplyVerifier(turn.replies)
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
          || pending.size || compacted !== turn.compacted || !replies.complete(p.last_agent_message)) return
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
        if (!replies.accept(part.text)) return
      }
    }
    at = raw.offset
  }
}
