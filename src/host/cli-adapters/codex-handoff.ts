import { open, readFile, stat } from 'node:fs/promises'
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
  const file = await open(path, 'r')
  try {
    const now = await file.stat()
    const length = now.size - before.size
    if (now.ino !== before.ino || now.dev !== before.dev || length <= 0 || length > 64 * 1024 * 1024)
      throw new Error('日志已轮换或增量异常，未创建会话')
    const buf = Buffer.alloc(length)
    for (let pos = 0; pos < length;) {
      signal.throwIfAborted()
      const { bytesRead } = await file.read(buf, pos, length - pos, before.size + pos)
      if (!bytesRead) throw new Error('日志读取中断')
      pos += bytesRead
    }
    let block: Block | undefined
    for (const line of buf.toString().split('\n')) {
      if (!line.trim()) continue
      const row = JSON.parse(line)
      if (row.type === 'compacted') {
        const items = row.payload.replacement_history?.filter((x: Block) => x.type === 'compaction')
        if (block || items?.length !== 1 || typeof items[0].encrypted_content !== 'string')
          throw new Error('无法确定唯一压缩块')
        block = items[0]
      } else if (block && (row.type === 'response_item' ||
        (row.type === 'event_msg' && ['user_message', 'task_started'].includes(row.payload.type)))) {
        throw new Error('压缩后有新活动，请等待空闲后再试')
      }
    }
    if (!block?.encrypted_content) throw new Error('没有找到本次生成的加密压缩块')
    if ((await file.stat()).size !== now.size) throw new Error('会话仍在更新')
    return block
  } finally { await file.close() }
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
    if (!thread?.id || thread.id === source.providerSessionId || thread.cwd !== source.cwd)
      throw new Error('未创建独立的同目录会话')
    id = thread.id
    await ask('thread/inject_items', { threadId: id, items: [block] })
    const title = '接续 · ' + (source.title || source.providerSessionId).slice(0, 64)
    await ask('thread/name/set', { threadId: id, name: title })
    const check = await ask('thread/read', { threadId: id, includeTurns: false }) as { thread: ThreadMetadata }
    if (check.thread.id !== id || !check.thread.path ||
      !(await readFile(check.thread.path, 'utf8')).includes(block.encrypted_content))
      throw new Error('新会话未保存压缩块')
    return { id, path: check.thread.path, title }
  } catch (error) {
    if (!id) throw error
    throw new Error('新会话 ' + id + ' 尚未完成，请先核对历史列表', { cause: error })
  } finally { await rpc.disposeAndWait() }
}
