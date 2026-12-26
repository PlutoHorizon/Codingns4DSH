import { AsyncLocalStorage } from 'node:async_hooks'
import { randomUUID } from 'node:crypto'
import { createReadStream, type Stats } from 'node:fs'
import { open, stat, unlink, type FileHandle } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { constants, createZstdDecompress } from 'node:zlib'

// Logical bytes across the entire chain, not a limit on an absolute seek position.
// Compressed inputs are streamed to anonymous files with a shared disk budget.
export const CHAIN_LIMIT = 1024 * 1024 * 1024
export const stampOf = (info: Stats) => `${info.size}:${info.mtimeMs}:${info.ctimeMs}`
type Entry = { handle: FileHandle; size: number; stamp: string }
const files = new AsyncLocalStorage<Map<string, Entry>>()

/** A job owns only anonymous, seekable scratch files. Never unpack into CODEX_HOME. */
export async function withHistoryFiles<T>(task: () => Promise<T>): Promise<T> {
  if (files.getStore()) return task()
  const cache = new Map<string, Entry>()
  try { return await files.run(cache, task) }
  finally {
    const closing = Array.from(cache.values(), entry => entry.handle.close())
    cache.clear()
    await Promise.all(closing)
  }
}

export async function openHistoryFile(path: string, signal?: AbortSignal, preview?: number) {
  signal?.throwIfAborted()
  if (!path.endsWith('.jsonl.zst')) {
    const handle = await open(path, 'r')
    try {
      const info = await handle.stat()
      return { handle, info, size: info.size, close: () => handle.close() }
    } catch (error) { await handle.close(); throw error }
  }
  const info = await stat(path)
  if (!info.isFile() || info.size > CHAIN_LIMIT) throw Error('压缩历史不是有效文件或超过 1 GiB')
  const stamp = `${info.dev}:${info.ino}:${stampOf(info)}`
  const cache = files.getStore()
  const cached = cache?.get(path)
  if (cached) {
    if (cached.stamp !== stamp) throw Error('压缩历史正在变化，请稍后重试')
    return { handle: cached.handle, info, size: cached.size, close: async () => {} }
  }
  const temp = join(tmpdir(), 'codingns-' + randomUUID())
  const handle = await open(temp, 'wx+', 0o600)
  try {
    await unlink(temp)
    let size = 0
    const remaining = CHAIN_LIMIT - Array.from(cache?.values() ?? []).reduce((total, item) => total + item.size, 0)
    const input = createReadStream(path, { signal })
    const stream = createZstdDecompress({ params: { [constants.ZSTD_d_windowLogMax]: 26 } })
    input.on('error', error => stream.destroy(error))
    try {
      for await (const chunk of input.pipe(stream)) {
        signal?.throwIfAborted()
        size += chunk.length
        if (size > remaining) throw Error('解压历史超过 1 GiB，已停止读取')
        await handle.writeFile(chunk)
        // Discovery/probe only need the header or first page. A committed
        // import always validates the complete compressed frame.
        if (!cache && preview && size >= preview && chunk.includes(10)) break
      }
    } finally { input.destroy(); stream.destroy() }
    if (cache) cache.set(path, { handle, size, stamp })
    return { handle, info, size, close: cache ? async () => {} : () => handle.close() }
  } catch (error) { await handle.close(); throw error }
}
