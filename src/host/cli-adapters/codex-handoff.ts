import { realpath, stat } from 'node:fs/promises'
import { isAbsolute, relative } from 'node:path'
import { readLines } from './native-history-reader.js'
import { stampOf } from './history-files.js'
import { detectCodexBinary } from './codex-binary.js'
import { JsonRpcProcess } from './json-rpc-process.js'
import type { ThreadMetadata } from './history-codex-access.js'
import type { Transcript } from './native-history-reader.js'

interface Block { type: 'compaction'; encrypted_content: string; id?: string }

// Only inspect bytes written by this operation. Never fall back to an older summary.
export async function compactBlock(path: string, compact: () => Promise<{ compacted: boolean }>, signal: AbortSignal): Promise<Block> {
  signal.throwIfAborted()
  const before = await stat(path)
  if (!(await compact()).compacted) throw new Error('未完成原生压缩')
  const now = await stat(path)
  const length = now.size - before.size
  if (now.ino !== before.ino || now.dev !== before.dev || length <= 0 || length > 64 * 1024 * 1024)
    throw new Error('日志已轮换或增量异常，未创建会话')
  let block: Block | undefined
  let offset = before.size
  while (offset < now.size) {
    const page = await readLines(path, offset, undefined, signal)
    if (page.partial || page.stamp !== stampOf(now) || page.offset <= offset) throw new Error('压缩日志尚未写完')
    offset = page.offset
    for (const { value: row } of page.lines) {
      if (row.type === 'compacted') {
        const items = row.payload?.replacement_history?.filter((x: Block) => x?.type === 'compaction')
        if (block || items?.length !== 1 || typeof items[0].encrypted_content !== 'string')
          throw new Error('无法确定唯一压缩块')
        block = { type: 'compaction', encrypted_content: items[0].encrypted_content }
      } else if ((row.type === 'event_msg' && (row.payload?.type === 'user_message' ||
        (block && row.payload?.type === 'task_started'))) ||
        (row.type === 'response_item' && (block || row.payload?.role === 'user'))) {
        throw new Error('压缩期间有新活动，请等待空闲后再试')
      }
    }
  }
  if (!block?.encrypted_content.trim()) throw new Error('没有找到本次生成的加密压缩块')
  const after = await stat(path)
  if (after.dev !== now.dev || after.ino !== now.ino || stampOf(after) !== stampOf(now)) throw new Error('会话仍在更新')
  return block
}

export async function verifyHandoff(root: string, path: string, id: string, block: Block, signal: AbortSignal) {
  const file = await realpath(path)
  const rel = relative(await realpath(root), file)
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) throw new Error('新会话日志超出 Codex 数据目录')
  const info = await stat(file)
  let found = false
  for (let offset = 0; offset < info.size;) {
    const page = await readLines(file, offset, undefined, signal)
    if (page.stamp !== stampOf(info) || page.partial || page.offset <= offset) throw new Error('新会话日志仍在变化')
    for (const { value, start } of page.lines) {
      if (start === 0 && (value.type !== 'session_meta' || value.payload?.id !== id)) throw new Error('新会话标识不匹配')
      if (value.type !== 'response_item' || value.payload?.type !== 'compaction') continue
      if (found || value.payload.encrypted_content !== block.encrypted_content) throw new Error('新会话压缩块不匹配')
      found = true
    }
    offset = page.offset
  }
  if (!found) throw new Error('新会话未保存压缩块')
}

export async function createHandoff(source: Transcript, block: Block, model: string | undefined, signal: AbortSignal) {
  const { command } = await detectCodexBinary()
  if (!command) throw new Error('未找到 Codex')
  const rpc = new JsonRpcProcess({
    command, args: ['app-server'], cwd: source.root, env: { CODEX_HOME: source.root }, explicitWindowsShell: true,
  })
  const ask = (method: string, params: Record<string, unknown>) => rpc.request(method, params, { signal })
  let id: string | undefined
  try {
    await ask('initialize', { clientInfo: { name: 'codingns_handoff', version: '1' }, capabilities: { experimentalApi: true } })
    rpc.notify('initialized', {})
    const { thread } = await ask('thread/start', { cwd: source.cwd, ephemeral: false, model }) as { thread: ThreadMetadata }
    if (!thread?.id || thread.id === source.providerSessionId || await realpath(thread.cwd) !== await realpath(source.cwd))
      throw new Error('未创建独立的同目录会话')
    id = thread.id
    await ask('thread/inject_items', { threadId: id, items: [block] })
    const title = '接续 · ' + (source.title || source.providerSessionId).slice(0, 64)
    await ask('thread/name/set', { threadId: id, name: title })
    const check = await ask('thread/read', { threadId: id, includeTurns: false }) as { thread: ThreadMetadata }
    if (check.thread.id !== id || !check.thread.path || await realpath(check.thread.cwd) !== await realpath(source.cwd)) throw new Error('新会话标识或目录不匹配')
    await verifyHandoff(source.root, check.thread.path, id, block, signal)
    return { id, path: check.thread.path, title }
  } catch (error) {
    if (!id) throw error
    throw new Error('新会话 ' + id + ' 尚未完成，请先核对历史列表', { cause: error })
  } finally { await rpc.disposeAndWait() }
}
