import { open, lstat } from 'node:fs/promises'
import { join } from 'node:path'
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol'
import type { Transcript } from './native-history-reader.js'

export const BUSY = '此会话正由其他 Codex 客户端写入。请先在原客户端结束该会话的运行并释放占用，再重试。'

// Codex keeps zero-byte lock files after release. On Windows an exclusive
// byte-range lock rejects a read at byte zero even on an empty file.
// Never create, truncate, claim or remove a writer lock.
export async function checkWriter(source: Pick<Transcript, 'root' | 'agent' | 'providerSessionId'>) {
  if (source.agent !== 'codex' || process.platform !== 'win32') return
  const id = source.providerSessionId
  if (!/^[a-z0-9_-]{1,128}$/i.test(id)) return
  const file = join(source.root, 'thread-writer-locks', id + '.lock')
  try {
    const info = await lstat(file)
    if (!info.isFile() || info.size !== 0) throw new Error()
    const handle = await open(file, 'r')
    try { await handle.read(Buffer.alloc(1), 0, 1, 0) }
    finally { await handle.close() }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT') return
    if (code === 'EBUSY') throw new Error(BUSY)
    throw new Error('无法确认 Codex 写入锁状态，已停止发送。请检查本机锁文件权限。')
  }
}

type Request = { sessionId: string; requestId: string }
interface Commands {
  prompt(request: Request, ...args: unknown[]): Promise<unknown>
}
const installed = Symbol.for('codingns.history.preflight')

// Run before the host appends user input. During executeTurn the host
// maintenance lock no longer allows importing into that conversation.
export function installHistoryPreflight(controller: unknown, prepare: (id: string) => Promise<void>) {
  const commands = (controller as {commands?: Commands} | undefined)?.commands
  const original = commands?.prompt
  if (!commands || typeof original !== 'function' || installed in original) return
  const prior = Object.getOwnPropertyDescriptor(commands, 'prompt')
  let active = true
  async function prompt(this: Commands, request: Request, ...args: unknown[]) {
    if (active && typeof request?.sessionId === 'string') {
      try { await prepare(request.sessionId) }
      catch (e) {
        const msg = e instanceof Error ? e.message : ''
        const reason = msg === BUSY ? BUSY
          : /^(?:未能确认上次续接，保留同步位置|续聊恢复：未能安全匹配回合) \[[A-Z_]+\]$/.test(msg)
            ? msg + '。未发送消息，请在历史导入中查看增量同步状态。'
            : '发送前同步未完成，请检查历史同步状态并重试。'
        throw new RemoteError('session/agent-busy', reason, { reason })
      }
    }
    return original!.call(this, request, ...args)
  }
  Object.defineProperty(prompt, installed, { value: true })
  try { Object.defineProperty(commands, 'prompt', { configurable: true, writable: true, value: prompt }) }
  catch { return }
  return () => {
    active = false
    if (Object.getOwnPropertyDescriptor(commands, 'prompt')?.value !== prompt) return
    if (prior) Object.defineProperty(commands, 'prompt', prior)
    else Reflect.deleteProperty(commands, 'prompt')
  }
}
