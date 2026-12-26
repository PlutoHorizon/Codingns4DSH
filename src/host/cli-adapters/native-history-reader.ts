import { agyIds, agyLog, agyMessage, agyMetadata } from './history-antigravity.js'
import { readCodexThread, type ThreadMetadata } from './history-codex-access.js'
import { CHAIN_LIMIT, openHistoryFile, stampOf } from './history-files.js'
import { historyTitle } from '../../shared/contracts/history-display.js'
import { opendir, realpath, stat } from 'node:fs/promises'
import { basename, join, relative, isAbsolute } from 'node:path'
import { homedir } from 'node:os'
import { createHash, type Hash } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { existsSync } from 'node:fs'
import type { HistoryAgent, HistoryCandidate, HistoryMessage } from '../../shared/contracts/history-import.js'

export const HISTORY_LINE_LIMIT = 32 * 1024 * 1024
export const HISTORY_PAGE_BYTES = 1024 * 1024
const textLimit = 32768
const AGENT_CREATED = 'agent_created_thread'
export function digest(value: string): string { return createHash('sha256').update(value).digest('hex') }
function object(value: unknown): Record<string, any> { return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, any> : {} }
function bounded(value: unknown): string {
  const text = typeof value === 'string' ? value : JSON.stringify(value ?? '')
  return text.length > textLimit ? `${text.slice(0, textLimit)}\n[历史内容过长，展示已截断；原文仍保留在 Agent 中]` : text
}
interface HistoryBase { file: string; end: number }
export interface Transcript extends HistoryCandidate { file: string; root: string; bases?: readonly HistoryBase[]; legacyOffsetsAt?: string }
interface HistorySpan { file: string; start: number; size: number; identity: string; stamp: string }
export interface HistorySnapshot { spans: HistorySpan[]; size: number; identity: string; stamp: string }
const ROLLOUT_UUID = '[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}'
const ROLLOUT_NAME = new RegExp(`^rollout-[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}-[0-9]{2}-[0-9]{2}-(${ROLLOUT_UUID})(?:_(${ROLLOUT_UUID}))?\\.jsonl$`, 'iu')

export function sameHistoryLayout(left: Transcript, right: Transcript): boolean {
  return left.file === right.file && JSON.stringify(left.bases ?? []) === JSON.stringify(right.bases ?? [])
}

function inDirectory(root: string, file: string): boolean {
  const rel = relative(root, file)
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel)
}

function rolloutId(file: string): string | undefined {
  const match = ROLLOUT_NAME.exec(basename(file).replace(/\.zst$/, ''))
  return match?.[2] ?? match?.[1]
}

async function readRolloutHeader(path: string) {
  const first = (await readLines(path, 0, 1)).lines[0]?.value
  if (first?.type !== 'session_meta') throw new Error('Codex 日志缺少会话头')
  return object(first.payload)
}

function codexHead(root: string, id: string): string | undefined {
  const index = join(root, 'state_5.sqlite')
  if (!existsSync(index)) return undefined
  const db = new DatabaseSync(index, { readOnly: true })
  try {
    const row = db.prepare('SELECT rollout_path FROM threads WHERE id=?').get(id)
    return typeof row?.rollout_path === 'string' && row.rollout_path ? row.rollout_path : undefined
  } finally { db.close() }
}
export interface HistoryPage { messages: HistoryMessage[]; offset: number; size: number; partial: boolean; identity: string; stamp: string }

/** Bounded byte reader; a partial last line is deliberately left for the next refresh. */
export async function readLines(file: string, start: number, budget = HISTORY_PAGE_BYTES, signal?: AbortSignal, boundary?: number) {
  const {handle,info,size,close} = await openHistoryFile(file, signal, start === 0 && boundary === undefined ? budget : undefined)
  try {
    const limit = boundary ?? size
    // A header probe or a small tail read never needs the entire file in RAM.
    // snapshot() checks total admitted bytes, including referenced segments.
    if (!Number.isSafeInteger(start) || start < 0 || !Number.isSafeInteger(limit)) throw new Error('历史游标无效')
    if (!info.isFile() || start > limit || limit > size) throw new Error('历史文件已替换或截断，请重新检查来源')
    const lines: { start: number; end: number; value: Record<string, any> }[] = []
    let offset = start, position = start, pendingBytes = 0
    let parts: Buffer[] = []
    const buffer = Buffer.alloc(64 * 1024)
    const append = (part: Buffer) => {
      if (pendingBytes + part.length > HISTORY_LINE_LIMIT) throw new Error('历史单条记录超过 32 MiB，已停止读取')
      if (part.length) { parts.push(Buffer.from(part)); pendingBytes += part.length }
    }
    while (position < limit) {
      signal?.throwIfAborted()
      const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, limit - position), position)
      if (!bytesRead) break
      const base = position
      position += bytesRead
      let cursor = 0
      while (cursor < bytesRead) {
        const end = buffer.subarray(0,bytesRead).indexOf(10,cursor)
        if (end < 0) { append(buffer.subarray(cursor,bytesRead)); break }
        append(buffer.subarray(cursor,end))
        // One concatenation per record, rather than recopying the accumulated
        // base64 image/compaction payload on every 64 KiB read.
        const raw = Buffer.concat(parts,pendingBytes).toString('utf8').trim()
        let value: Record<string, any>
        try { value = raw ? object(JSON.parse(raw)) : {} } catch { throw new Error(`历史文件在字节 ${offset} 存在损坏 JSON；未跳过记录`) }
        const next = base + end + 1
        lines.push({ start: offset, end: next, value })
        offset = next; parts = []; pendingBytes = 0; cursor = end + 1
        if (offset - start >= budget || lines.length >= 200) return { lines, offset, size, partial: false, identity: `${info.dev}:${info.ino}`, stamp: stampOf(info) }
      }
    }
    return { lines, offset, size, partial: pendingBytes > 0, identity: `${info.dev}:${info.ino}`, stamp: stampOf(info) }
  } finally { await close() }
}

/** Only primary transcript events are projected. Tool records become inert explanatory text. */
export function decodeRecord(agent: HistoryAgent, record: Record<string, any>, byte: number, anonymousId = `byte-${byte}`): HistoryMessage[] {
  if (agent === 'antigravity') return agyMessage(record,byte).map(m => ({...m,text:bounded(m.text)}))
  if (record.isSidechain === true) return []
  const payload = object(record.payload)
  const message = agent === 'claude-code' ? object(record.message) : payload
  if (agent === 'claude-code' && !['user','assistant'].includes(record.type)) return []
  if (agent === 'codex' && record.type !== 'response_item' && record.type !== 'compacted') return []
  if (agent === 'codex' && ['system','developer'].includes(message.role)) return []
  const timestamp = typeof record.timestamp === 'string' ? record.timestamp : ''
  const key = agent === 'claude-code' ? record.uuid : payload.id
  const id = typeof key === 'string' ? key : anonymousId
  let role: 'user' | 'assistant' = message.role === 'user' ? 'user' : 'assistant'
  const parts: string[] = []
  const tools: string[] = []
  if (record.type === 'compacted') parts.push(`[原生上下文已压缩]\n${bounded(payload.message ?? '')}`)
  if (agent === 'codex' && ['function_call','custom_tool_call','function_call_output','custom_tool_call_output'].includes(payload.type)) {
    parts.push(`[历史工具记录 · 只读，不执行] ${bounded(payload.name ?? payload.call_id ?? '')}\n${bounded(payload.arguments ?? payload.input ?? payload.output)}`)
  } else if (typeof message.content === 'string') parts.push(bounded(message.content))
  else if (Array.isArray(message.content)) {
    for (const part of message.content.slice(0, 64)) {
      const block = object(part)
      if (['text','input_text','output_text'].includes(block.type)) parts.push(bounded(block.text))
      else if (block.type === 'thinking') parts.push(`[历史思考]\n${bounded(block.thinking)}`)
      else if (block.type === 'tool_use' || block.type === 'tool_result') {
        tools.push(`[历史工具记录 · 只读，不执行] ${bounded(block.name ?? block.tool_use_id ?? '')}\n${bounded(block.input ?? block.content)}`)
      } else if (['image','input_image','document'].includes(block.type)) parts.push('[历史附件：本版不复制附件内容]')
    }
  }
  const result: HistoryMessage[] = []
  if (parts.length) result.push({ id, role, text: bounded(parts.join('\n\n')), timestamp })
  if (tools.length) result.push({id:`${id}:tools`,role:'assistant',text:bounded(tools.join('\n\n')),timestamp})
  return result
}

// One resumable SHA-256 state per background job. Never cache transcript bytes
// or trust a checkpoint across restarts, file rewrites or reference changes.
export interface HistoryHashCursor {
  current?: { snapshot: HistorySnapshot; length: number; hash: Hash }
}

export function historyIssue(error:unknown) {
  if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return '原始工作目录或历史文件缺失'
  return error instanceof Error ? error.message.slice(0,160) : '无法验证历史'
}

export class NativeHistoryReader {
  constructor(readonly homes: Record<HistoryAgent, string> = {
    'claude-code': process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'),
    antigravity: join(homedir(), '.gemini', 'antigravity-cli'),
    codex: process.env.CODEX_HOME || join(homedir(), '.codex'),
  }, private readonly readThread = readCodexThread) {}
  async *files(directory: string, depth = 0): AsyncGenerator<string> {
    if (depth > 6) return
    let dir
    try { dir = await opendir(directory) } catch (e) { if ((e as NodeJS.ErrnoException).code === 'ENOENT') return; throw e }
    for await (const entry of dir) {
      if (entry.isSymbolicLink()) continue
      const path = join(directory, entry.name)
      if (entry.isDirectory() && entry.name !== 'subagents') yield* this.files(path, depth + 1)
      else if (entry.isFile() && (entry.name.endsWith('.jsonl') || entry.name.endsWith('.jsonl.zst'))) yield path
    }
  }
  async inspect(agent: HistoryAgent, file: string): Promise<Transcript | null> {
    const root = await realpath(this.homes[agent]), path = await realpath(file)
    const rel = relative(root, path)
    if (rel.startsWith('..') || isAbsolute(rel)) throw new Error('历史来源超出 Agent 数据目录')
    if (agent === 'antigravity') {
      const id = rel.split(/[\\/]/)[1] ?? ''
      const meta = await agyMetadata(root,id,file)
      return {agent, root, file, ...meta, providerSessionId:id, title:historyTitle(meta.title) || id,
        key:digest([agent,root,id].join('\0')), modifiedAt:(await stat(path)).mtimeMs}
    }
    const page = await readLines(path, 0, HISTORY_PAGE_BYTES)
    let id = '', cwd = '', title = '', preview = '', subagent = false, agentCreated = false
    for (const line of page.lines) {
      const r = line.value
      if (agent === 'codex' && r.type === 'session_meta') { id = r.payload?.id; cwd = r.payload?.cwd; subagent = !!r.payload?.source?.subagent; agentCreated = r.payload?.thread_source === AGENT_CREATED }
      if (agent === 'claude-code' && typeof r.sessionId === 'string' && !r.isSidechain) { id ||= r.sessionId; cwd ||= r.cwd }
      if (agent === 'claude-code' && typeof r.customTitle === 'string') title = historyTitle(r.customTitle)
      if (preview.length < 600) for (const m of decodeRecord(agent,r,line.start)) {
        if (m.role !== 'user' || m.text.startsWith('[历史工具记录') || !historyTitle(m.text)) continue
        title ||= historyTitle(m.text)
        preview = [preview,m.text.replace(/\s+/g,' ').trim()].filter(Boolean).join(' … ').slice(0,600)
      }
    }
    if (typeof id !== 'string' || !id || typeof cwd !== 'string' || !isAbsolute(cwd)) return null
    return { key: digest(`${agent}\0${root}\0${id}`), agent, providerSessionId: id, cwd, title: title || id, preview, subagent, ...(agentCreated ? { agentCreated } : {}), archived: rel.startsWith('archived_sessions/'), modifiedAt: (await stat(path)).mtimeMs, file: path, root }
  }
  /** Use the native catalog for ranking only. Import still validates each rollout. */
  private catalog(skip: number) {
    const file = join(this.homes.codex, 'state_5.sqlite')
    if (!existsSync(file)) return
    const db = new DatabaseSync(file,{readOnly:true})
    try {
      const columns = new Set(db.prepare('PRAGMA table_info(threads)').all().map(r=>r.name))
      if (!['id','rollout_path','source','updated_at','archived','title'].every(k=>columns.has(k))) return
      const field = (k:string) => columns.has(k) ? k : "''"
      return db.prepare(`SELECT id,rollout_path,updated_at,${field('cwd')} cwd,substr(title,1,160) title,
        substr(${field('name')},1,160) name,substr(${field('first_user_message')},1,600) prompt,
        substr(${field('preview')},1,320) preview FROM threads
        WHERE archived=0 AND coalesce(source,'') NOT LIKE '%"subagent"%'
          AND coalesce(${field('thread_source')},'') <> ?
        ORDER BY updated_at DESC,id LIMIT 41 OFFSET ?`).all(AGENT_CREATED, skip)
    } finally { db.close() }
  }

  async discover(agent: HistoryAgent, skip = 0, signal?: AbortSignal, primary = false) {
    if (!Number.isSafeInteger(skip) || skip < 0 || skip > 100000) throw new Error('无效发现游标')
    const roots = agent === 'codex' ? ['sessions','archived_sessions'] : ['projects']
    const candidates: Transcript[] = []; const errors: string[] = []
    if (agent === 'antigravity') {
      const root = await realpath(this.homes.antigravity)
      const ids = await agyIds(root,skip,primary)
      for (const id of ids.slice(0,40)) {
        signal?.throwIfAborted()
        try {
          const row = await this.inspect(agent,agyLog(root,id))
          if (!row || (primary && row.subagent)) continue
          const page = await readLines(row.file,0,64*1024,signal)
          const preview = page.lines.flatMap(line=>agyMessage(line.value,line.start))
            .filter(m=>m.role==='user').map(m=>m.text.slice(0,300)).join(' … ').slice(0,600)
          if (!page.lines.length) throw Error('agy 历史日志为空或尚未写入完整消息')
          candidates.push({...row,preview,title:row.title===id ? historyTitle(preview)||id : row.title})
        } catch (error) { if (errors.length < 10) errors.push(historyIssue(error)) }
      }
      return {candidates,next:ids.length>40 ? skip+40 : null,errors}
    }
    if (primary && agent === 'codex') {
      const catalog = this.catalog(skip)
      if (catalog) {
        const root = await realpath(this.homes.codex)
        for (const item of catalog.slice(0,40)) {
          signal?.throwIfAborted()
          const id = String(item.id)
          const text = (v:unknown) => typeof v === 'string' && historyTitle(v) ? v.replace(/\s+/g,' ').trim() : ''
          const title = text(item.name) || text(item.title) || historyTitle(text(item.prompt)) || id
          const preview = [...new Set([text(item.prompt),text(item.preview)])].filter(s=>s && s!==title).join(' … ')
          const common = {agent,root,providerSessionId:id,title,preview,modifiedAt:Number(item.updated_at)*1000,key:digest([agent,root,id].join('\0'))}
          try {
            const file = await this.checkedCodexPath(root,String(item.rollout_path))
            const header = await readRolloutHeader(file)
            if (header.id !== id || typeof header.cwd !== 'string' || !isAbsolute(header.cwd)) throw Error('Codex 索引与日志不一致')
            if (header.thread_source === AGENT_CREATED || header.source?.subagent) continue
            candidates.push({...common,file,cwd:header.cwd})
          } catch (e) {
            candidates.push({...common,file:'',cwd:String(item.cwd)||'—',unavailable:historyIssue(e)})
          }
        }
        return { candidates, next: catalog.length>40 ? skip+40 : null, errors }
      }
    }
    // Full scans and old schemas may only have the origin in one of the two sources.
    // Join just this batch, never materialize the full Codex index.
    const finish = (next: number | null) => {
      const index = join(this.homes.codex, 'state_5.sqlite')
      if (agent === 'codex' && candidates.length && existsSync(index)) {
        const db = new DatabaseSync(index, { readOnly: true })
        try {
          const columns = new Set(db.prepare('PRAGMA table_info(threads)').all().map(r => r.name))
          if (columns.has('thread_source') && columns.has('id')) {
            const ids = candidates.map(row => row.providerSessionId)
            const query = db.prepare(`SELECT id FROM threads WHERE thread_source=? AND id IN (${ids.map(() => '?').join(',')})`)
            const created = new Set(query.all(AGENT_CREATED, ...ids).map(row => row.id))
            for (const row of candidates) if (created.has(row.providerSessionId)) row.agentCreated = true
          }
        } finally { db.close() }
      }
      return { candidates: primary ? candidates.filter(row => !row.archived && !row.subagent && !row.agentCreated) : candidates, next, errors }
    }
    let seen = 0, processed = 0
    for (const sub of roots) for await (const file of this.files(join(this.homes[agent], sub))) {
      signal?.throwIfAborted()
      if (agent !== 'codex' && file.endsWith('.zst')) continue
      if (seen++ < skip) continue
      try { const row = await this.inspect(agent, file); if (row) candidates.push(row) } catch(e) { if (errors.length < 10) errors.push((e as Error).message) }
      if (++processed >= 100) return finish(seen)
    }
    return finish(null)
  }
  /** Find the current Codex head and follow its explicit byte-bounded history references. */
  async resolve(source: Transcript, signal?: AbortSignal, operation: object = {}): Promise<Transcript> {
    if (source.agent !== 'codex') {
      if (source.agent === 'antigravity' && source.file !== agyLog(source.root,source.providerSessionId)) throw Error('agy 绑定异常')
      const current = await this.inspect(source.agent, source.file)
      if (!current || current.key !== source.key || current.cwd !== source.cwd) {
        throw new Error('原生历史会话或工作目录已改变，请刷新后核对')
      }
      return source
    }
    if (!existsSync(source.file) && rolloutId(source.file)) {
      source = { ...source, file: await this.checkedCodexPath(source.root, source.file) }
    }
    const indexPath = codexHead(source.root, source.providerSessionId)
    if (!indexPath) {
      const header = await readRolloutHeader(source.file)
      if (header.id !== source.providerSessionId || header.cwd !== (source.originalCwd ?? source.cwd)) {
        throw new Error('Codex 日志与原会话或工作区不一致')
      }
      if (source.bases?.length || header.history_base) {
        throw new Error('Codex 分段历史缺少可核对的当前日志索引')
      }
      return source
    }
    const root = await realpath(this.homes.codex)
    if (root !== source.root) throw new Error('Codex 数据目录已改变')
    const head = await this.checkedCodexPath(root, indexPath)
    const header = await readRolloutHeader(head)
    const origin = source.originalCwd ?? source.cwd
    // Exact historical paths stay comparable after the old directory has been removed.
    const matchesOrigin = async (path: unknown) => typeof path === 'string' && isAbsolute(path)
      && ((source.originalCwd !== undefined && path === origin) || await realpath(path) === await realpath(origin))
    if (header.id !== source.providerSessionId || !await matchesOrigin(header.cwd)) {
      throw new Error('Codex 日志索引与原会话或工作区不一致')
    }
    if (head !== source.file && header.history_mode !== 'paginated' && !header.history_base && !source.bases?.length) {
      // Keep the original identity guard for ordinary logs moved or replaced.
      throw new Error('Codex 当前日志与已绑定的普通日志不同；请核对原生会话来源')
    }
    const bases: HistoryBase[] = []
    const seen = new Set<string>([head])
    const owners = new Map<string,string>()
    const checkOwner = (meta: Record<string,unknown>) => {
      for (const key of ['creator_user_id', 'creator_account_id']) {
        const value = meta[key]
        if (value == null) continue
        if (typeof value !== 'string' || !value.trim()) throw new Error('Codex 历史账号字段无效')
        if (owners.has(key) && owners.get(key) !== value) throw new Error('Codex 历史引用的账号或用户 ID 不一致')
        owners.set(key, value)
      }
    }
    if (header.history_base) checkOwner(header)
    let child = header
    let reference = header.history_base
    while (reference != null) {
      signal?.throwIfAborted()
      const { thread_id: id, end_byte_offset: end } = object(reference)
      if (typeof id !== 'string' || !new RegExp(`^${ROLLOUT_UUID}$`, 'iu').test(id)
        || !Number.isSafeInteger(end) || end <= 0 || end > CHAIN_LIMIT || bases.length >= 32) {
        throw new Error('Codex 历史引用无效或超过链长上限')
      }
      const file = await this.findRollout(root, id, signal)
      if (seen.has(file)) throw new Error('Codex 历史引用成环')
      seen.add(file)
      const base = await readRolloutHeader(file)
      if (typeof base.id !== 'string' || !base.id || !await matchesOrigin(base.cwd)) {
        throw new Error('Codex 历史引用的会话 ID 无效或工作区不一致')
      }
      checkOwner(base)
      const scoped = header.account_scoped === true || base.account_scoped === true
      const full = (m: typeof header) => !!m.creator_user_id && !!m.creator_account_id
      const sameScopedThread = header.id === base.id && header.account_scoped === true && base.account_scoped === true
        && header.creator_user_id === base.creator_user_id && header.creator_account_id === base.creator_account_id
      if (scoped && !sameScopedThread && !(full(header) && full(base))) {
        // Only legacy, unmarked parents may be verified through the native index.
        if (base.account_scoped != null || !full(header) || header.account_scoped !== true) {
          throw new Error('Codex 受账号限制的历史缺少完整归属信息')
        }
        if (child.id !== base.id && child.forked_from_id !== base.id) {
          throw new Error('Codex 旧历史与原生分支关系不一致')
        }
        if (child.id !== base.id || child.account_scoped === true || full(child)) {
          await this.verifyLegacy(root, base.id, file, matchesOrigin, checkOwner, operation, signal)
        }
      }
      child = base
      const { handle, close } = await openHistoryFile(file,signal,end)
      try {
        const boundary = Buffer.alloc(1)
        if ((await handle.read(boundary, 0, 1, end - 1)).bytesRead !== 1 || boundary[0] !== 10) {
          throw new Error('Codex 历史引用没有落在完整的 JSONL 记录边界')
        }
      } finally { await close() }
      bases.unshift({ file, end })
      reference = base.history_base
    }
    return { ...source, file: head, bases, modifiedAt: (await stat(head)).mtimeMs }
  }

  // Never persist access decisions. Share successful probes only across one scan or sync.
  private readonly probes = new WeakMap<object, Map<string, ThreadMetadata>>()
  private async verifyLegacy(root: string, id: string, file: string, matchesOrigin: (cwd: unknown) => Promise<boolean>,
    checkOwner: (meta: Record<string, unknown>) => void, operation: object, signal?: AbortSignal) {
    const indexed = codexHead(root, id)
    if (!indexed) throw new Error('Codex 旧父会话缺少原生索引')
    let current = await this.checkedCodexPath(root, indexed)
    const cache = this.probes.get(operation) ?? new Map<string,ThreadMetadata>()
    this.probes.set(operation, cache)
    const thread = cache.get(id) ?? await this.readThread(root, id, signal)
    if (thread?.id !== id || typeof thread.path !== 'string' || !await matchesOrigin(thread.cwd)
      || await this.checkedCodexPath(root, thread.path) !== current) {
      throw new Error('Codex 原生父会话与本地索引或工作区不一致')
    }
    cache.set(id, thread)
    // A fork can point at a previous segment after the parent has advanced.
    for (let depth = 0; depth <= 32; depth++) {
      signal?.throwIfAborted()
      if (current === file) return
      const meta = await readRolloutHeader(current)
      checkOwner(meta)
      const next = meta.history_base?.thread_id
      if (meta.id !== id || !await matchesOrigin(meta.cwd) || typeof next !== 'string'
        || !new RegExp('^' + ROLLOUT_UUID + '$', 'iu').test(next)) break
      current = await this.findRollout(root, next, signal)
    }
    throw new Error('Codex 旧分段不在原生父会话的历史链中')
  }

  private async checkedCodexPath(root: string, file: string): Promise<string> {
    if (!isAbsolute(file)) throw new Error('Codex 日志路径无效')
    if (!existsSync(file)) file = file.endsWith('.zst') ? file.slice(0,-4) : file+'.zst'
    const path = await realpath(file)
    // Windows Codex may store a verbatim drive path while realpath returns a DOS path.
    // Compare only this exact alias. Never normalize away traversal or junctions.
    const samePath = path === file || (process.platform === 'win32'
      && /^[A-Za-z]:\\/.test(path) && file === '\\\\?\\' + path)
    if (!samePath || !['sessions', 'archived_sessions'].some(dir => inDirectory(join(root, dir), path))
      || !rolloutId(path)) throw new Error('Codex 日志引用不在受支持的原生目录中')
    return path
  }

  private async findRollout(root: string, id: string, signal?: AbortSignal): Promise<string> {
    let found: string | undefined
    let scanned = 0
    for (const dir of ['sessions', 'archived_sessions']) {
      for await (const path of this.files(join(root, dir))) {
        signal?.throwIfAborted()
        if (++scanned > 100000) throw new Error('Codex 历史引用扫描超过文件数上限')
        if (rolloutId(path) !== id) continue
        if (found) throw new Error('Codex 历史引用匹配多个原生文件')
        found = await this.checkedCodexPath(root, path)
      }
    }
    if (!found) throw new Error('未找到 Codex 引用的历史文件（仅支持本机 JSONL）')
    return found
  }

  async snapshot(source: Transcript): Promise<HistorySnapshot> {
    const root = await realpath(this.homes[source.agent])
    if (root !== source.root) throw new Error('历史来源已改变')
    const spans: HistorySpan[] = []
    let size = 0
    for (const part of [...(source.bases ?? []), { file: source.file, end: undefined }]) {
      const path = await realpath(part.file)
      if (path !== part.file || !inDirectory(root, path)) throw new Error('历史来源已改变')
      const {info, size: logicalSize, close} = await openHistoryFile(path)
      await close()
      const end = part.end ?? logicalSize
      if (!info.isFile() || !Number.isSafeInteger(end) || end < 0 || end > logicalSize) throw new Error('原生日志已截断或无法读取')
      const identity = `${info.dev}:${info.ino}`
      spans.push({ file: path, start: size, size: end, identity, stamp: stampOf(info) })
      size += end
      if (size > CHAIN_LIMIT) throw new Error('原生历史引用链总大小超过 1 GiB')
    }
    const identity = spans.length === 1 ? spans[0]!.identity : digest(JSON.stringify(spans.map(part => [part.file, part.start, part.identity])))
    return { spans, size, identity, stamp: JSON.stringify(spans.map(part => [part.identity, part.stamp])) }
  }

  async prefix(snapshot: HistorySnapshot, length: number, signal?: AbortSignal, cursor?: HistoryHashCursor): Promise<string> {
    signal?.throwIfAborted()
    if (!Number.isSafeInteger(length) || length < 0 || length > snapshot.size) throw new Error('历史文件已截断')
    const previous = cursor?.current
    const reuse = previous && length >= previous.length && snapshot.identity === previous.snapshot.identity
      && snapshot.stamp === previous.snapshot.stamp
      && snapshot.spans.every((part,i) => part.file === previous.snapshot.spans[i]?.file
        && part.start === previous.snapshot.spans[i]?.start && part.size === previous.snapshot.spans[i]?.size)
    const start = reuse ? previous.length : 0
    const hash = reuse ? previous.hash.copy() : createHash('sha256')
    const buffer = Buffer.alloc(65536)
    for (const part of snapshot.spans) {
      const end = Math.min(length - part.start, part.size)
      if (end <= 0) break
      const from = Math.max(0, start - part.start)
      if (from >= end) continue
      const {handle: file, close} = await openHistoryFile(part.file,signal)
      try {
        for (let offset = from; offset < end;) {
          signal?.throwIfAborted()
          const { bytesRead } = await file.read(buffer, 0, Math.min(buffer.length, end - offset), offset)
          if (!bytesRead) throw new Error('历史文件已截断')
          hash.update(buffer.subarray(0, bytesRead))
          offset += bytesRead
        }
      } finally { await close() }
    }
    if (cursor) cursor.current = { snapshot, length, hash: hash.copy() }
    return hash.digest('hex')
  }

  async page(source: Transcript, offset: number, signal?: AbortSignal, snapshot?: HistorySnapshot): Promise<HistoryPage> {
    const view = snapshot ?? await this.snapshot(source)
    if (offset > view.size) throw new Error('历史文件已替换或截断，请重新检查来源')
    const part = view.spans.find(span => offset < span.start + span.size) ?? view.spans.at(-1)!
    const isHead = part === view.spans.at(-1)
    const raw = await readLines(part.file, offset - part.start, HISTORY_PAGE_BYTES, signal, isHead ? undefined : part.size)
    if (raw.stamp !== part.stamp) throw new Error('原生历史仍在写入，请停止其他客户端后重试')
    if (raw.partial && !isHead) throw new Error('历史引用切断了原生记录')
    const messages: HistoryMessage[] = []
    let size = 0, end = offset
    for (const line of raw.lines) {
      // Preserve pre-chain IDs on the original physical rollout. Other
      // segments get their own namespace so local offsets cannot collide.
      const anonymousId = source.legacyOffsetsAt === undefined ? undefined
        : source.legacyOffsetsAt.replace(/\.zst$/, '') === part.file.replace(/\.zst$/, '') ? `byte-${line.start}`
        : `rollout-${rolloutId(part.file)}-byte-${line.start}`
      const decoded = decodeRecord(source.agent, line.value, line.start + part.start, anonymousId)
      const bytes = Buffer.byteLength(JSON.stringify(decoded))
      if (size + bytes > HISTORY_PAGE_BYTES && messages.length) break
      messages.push(...decoded); size += bytes; end = line.end + part.start
    }
    return { messages, offset: end, size: view.size, partial: raw.partial, identity: view.identity, stamp: view.stamp }
  }
}
