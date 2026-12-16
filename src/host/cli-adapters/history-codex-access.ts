import { detectBinary } from './binary-detection.js'
import { codexCliCandidates } from './desktop-app-runtime.js'
import { JsonRpcProcess } from './json-rpc-process.js'

export interface ThreadMetadata { id: string; cwd: string; path: string }

// Ask the signed-in CLI for metadata only. Never resume a thread or start a turn.
export async function readCodexThread(root: string, threadId: string, abort?: AbortSignal): Promise<ThreadMetadata> {
  abort?.throwIfAborted()
  const { command } = await detectBinary({ adapterId: 'codex', binaries: codexCliCandidates() })
  if (!command) throw new Error('找不到 Codex CLI，无法验证旧历史的访问权限')
  const timeout = AbortSignal.timeout(12000)
  const signal = abort ? AbortSignal.any([abort, timeout]) : timeout
  const rpc = new JsonRpcProcess({
    command, args: ['app-server'], cwd: root, env: { CODEX_HOME: root }, explicitWindowsShell: true,
  })
  try {
    await rpc.request('initialize', { clientInfo: { name: 'codingns_history', version: '1.0.0' } }, { signal })
    rpc.notify('initialized', {})
    const result = await rpc.request('thread/read', { threadId, includeTurns: false }, { signal }) as { thread: ThreadMetadata }
    return result.thread
  } catch {
    abort?.throwIfAborted()
    throw new Error('Codex 无法读取旧父会话，请检查登录状态和原生会话访问权限')
  } finally { await rpc.disposeAndWait() }
}
