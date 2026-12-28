import { codexProjects, projectRoute } from './history-projects.js'
import { compactBlock, createHandoff } from './codex-handoff.js'
import { withHistoryFiles } from './history-files.js'
import {runHistoryImport} from '../../shared/contracts/history-import-runner.js'
import {randomUUID} from 'node:crypto'
import { historyTitle } from '../../shared/contracts/history-display.js'
import { DatabaseSync } from 'node:sqlite'
import { mkdirSync, chmodSync, existsSync } from 'node:fs'
import { stat, realpath } from 'node:fs/promises'
import { join, isAbsolute } from 'node:path'
import { resolveStateDirectory } from '../state-directory.js'
import { NativeHistoryReader, historyIssue, digest, sameHistoryLayout, type Transcript, type HistorySnapshot, type HistoryHashCursor } from './native-history-reader.js'
import { historySession, inspectHistorySession, appendHistoryPage, historyMessageId } from './history-native-projection.js'
import type { CodingNsNativeSessionBridge } from '../native-session-bridge.js'
import type { CodingNsCliAdapterRegistry } from './registry.js'
import type { HistoryAgent, HistoryImportResult, HistorySyncJob } from '../../shared/contracts/history-import.js'
import { onlyThreadSettings, planInterruptedCodexSync, verifiedQuotaTurn } from './history-recovery.js'
import { checkWriter } from './history-preflight.js'

interface Saved { key: string; source: string; target: string | null; offset: number; identity: string; prefix: string; prefixLength: number; complete: number; bytes: number; dirty: number }
// Before the first commit a failed attempt may have left an empty DSH session
// whose immutable cwd belongs to the old Codex project. Never reuse it after a move.
// Keep the native key (and therefore message IDs and cursors) independent of cwd.
function historyTargetId(db: DatabaseSync, key: string, source: Transcript) {
  // A disposed Agent may still occupy its former ID. Rotate only after deletion,
  // keeping failed first-page retries deterministic across host restarts.
  const generation = db.prepare('SELECT nonce FROM generations WHERE source=?').get(key)
  if (generation) key = digest(JSON.stringify([key, generation.nonce]))
  const seed = source.originalCwd ? digest(JSON.stringify([key, source.cwd])) : key
  return `session-${seed.slice(0,8)}-${seed.slice(8,12)}-${seed.slice(12,16)}-${seed.slice(16,20)}-${seed.slice(20,32)}`
}

/** Persistent source ledger. Import never calls executeTurn, prompt, or a tool executor. */
export class HistoryImportService {
  private syncJob: HistorySyncJob | undefined
  private pauseSync = false
  private db: DatabaseSync | undefined
  // A separate SQLite writer lease spans the native turn, not a transaction
  // on the ledger. A crashed host releases it without clearing the dirty bit.
  private readonly liveLeases = new Map<string, DatabaseSync>()
  private pending = Promise.resolve()
  private readonly saving = new Map<string, Promise<void>>()
  private acquireLease(key: string) {
    const lease = new DatabaseSync(join(this.root, 'activity-' + digest(key) + '.sqlite'))
    try { lease.exec('BEGIN IMMEDIATE'); return lease }
    catch (error) {
      lease.close()
      if ((error as {errcode?: number}).errcode === 5) throw new Error('其他宿主正在导入或续聊，请稍后重试')
      throw error
    }
  }
  private releaseTurn(target: string) {
    this.finishedTargets.delete(target)
    this.liveTargets.delete(target)
    this.liveLeases.get(target)?.close()
    this.liveLeases.delete(target)
  }
  private disposed = false
  private readonly lifetime = new AbortController()
  private readonly active = new Set<string>()
  private readonly liveTargets = new Set<string>()
  private readonly finishedTargets = new Set<string>()
  constructor(private readonly native: CodingNsNativeSessionBridge | undefined, private readonly registry: CodingNsCliAdapterRegistry,
    readonly reader = new NativeHistoryReader(), private readonly root = join(resolveStateDirectory(), 'history-import')) {}
  private database() {
    if (this.disposed) throw new Error('历史服务已关闭')
    if (this.db) return this.db
    mkdirSync(this.root, { recursive: true, mode: 0o700 })
    this.db = new DatabaseSync(join(this.root, 'index.sqlite'))
    chmodSync(join(this.root, 'index.sqlite'), 0o600)
    this.db.exec(`PRAGMA busy_timeout=1000;
      PRAGMA max_page_count=16384;
      CREATE TABLE IF NOT EXISTS sources(key TEXT PRIMARY KEY,source TEXT NOT NULL,target TEXT UNIQUE,offset INTEGER NOT NULL DEFAULT 0,identity TEXT NOT NULL DEFAULT '',prefix TEXT NOT NULL DEFAULT '',prefixLength INTEGER NOT NULL DEFAULT 0,complete INTEGER NOT NULL DEFAULT 0,bytes INTEGER NOT NULL DEFAULT 0,dirty INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS generations(source TEXT PRIMARY KEY,nonce TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS messages(source TEXT NOT NULL,id TEXT NOT NULL,hash TEXT NOT NULL,PRIMARY KEY(source,id));`)
    return this.db
  }
  close() {
    this.disposed = true
    this.lifetime.abort()
    if (!this.active.size) {
      for (const lease of this.liveLeases.values()) lease.close()
      this.liveLeases.clear()
      this.db?.close()
      this.db = undefined
    }
  }
  private saved(key: string) { const row = this.database().prepare('SELECT * FROM sources WHERE key=?').get(key) as unknown as Saved | undefined; if (!row) throw new Error('请先发现并选择原生会话'); return row }
  // Queue ledger operations only. A native turn never holds the ledger while
  // waiting for a model, tool or user approval.
  private serial<T>(task: () => Promise<T>): Promise<T> {
    const result = this.pending.then(() => {
      this.lifetime.signal.throwIfAborted()
      return task()
    })
    this.pending = result.then(() => {}, () => {})
    return result
  }
  private exclusive<T>(key: string, task: () => Promise<T>, finishing = false): Promise<T> {
    return this.serial(async () => {
      const db = this.database()
      const lease = finishing || key === 'discover' ? undefined : this.acquireLease(key)
      this.active.add(key)
      try {
        db.exec('BEGIN IMMEDIATE')
        try {
          const result = await task()
          db.exec('COMMIT')
          return result
        } catch (error) {
          db.exec('ROLLBACK')
          throw error
        }
      } finally {
        lease?.close()
        this.active.delete(key)
        if (this.disposed) this.close()
      }
    })
  }
  private async deleted(target: string, strict = false) {
    if (!this.native?.historyTargetDeleted || this.liveTargets.has(target)) return false
    try {
      return await this.native.historyTargetDeleted(target)
    } catch (error) {
      if (strict) throw new Error('无法核对 DSH 目标会话，已停止同步', { cause: error })
      // Missing services, I/O failures and unavailable storage are not proof of deletion.
      return false
    }
  }
  async importedPage(cursor = 0) {
    const page = this.imported(cursor)
    const sessions = []
    for (const row of page.sessions) if (!await this.deleted(row.targetSessionId)) sessions.push(row)
    return { ...page, sessions }
  }
  async discover(agent: HistoryAgent, cursor = 0, signal?: AbortSignal, primary = false) {
    if (!['claude-code','codex','antigravity'].includes(agent)) throw new Error('不支持该历史来源')
    signal = signal ? AbortSignal.any([signal,this.lifetime.signal]) : this.lifetime.signal
    return this.exclusive('discover', async () => {
      const result = await this.reader.discover(agent, cursor, signal, primary)
      const projects = agent === 'codex' && result.candidates[0] ? codexProjects(result.candidates[0].root, result.candidates.map(c => c.providerSessionId)) : undefined
      const db = this.database()
      let sourceCount = (db.prepare('SELECT COUNT(*) AS n FROM sources').get() as {n:number}).n
      const rows = []
      const seen = new Set<string>()
      for (const candidate of result.candidates) {
        if (seen.has(candidate.key)) continue
        const {preview, ...metadata} = candidate
        const stored = db.prepare('SELECT * FROM sources WHERE key=?').get(candidate.key) as unknown as Saved | undefined
        const old = stored?.target && await this.deleted(stored.target) ? undefined : stored
        const previous = old ? JSON.parse(old.source) as Transcript : metadata
        const project = projects?.get(candidate.providerSessionId)
        // Keep the original log path separate from the workspace chosen for DSH.
        // Only unbound entries may follow a change in Codex project membership.
        const route = { ...previous }
        const unavailable = (reason:string) => {
          const {agent,key,title,providerSessionId,modifiedAt} = candidate
          const {cwd,projectName,originalCwd} = route
          rows.push({agent,key,cwd,projectName,originalCwd,title,providerSessionId,modifiedAt,preview,unavailable:reason,
            ...(old?.target ? {targetSessionId:old.target,complete:!!old.complete} : {})})
        }
        if (candidate.unavailable) { unavailable(candidate.unavailable); continue }
        let source: Transcript
        try {
          if (!old?.target && agent === 'codex') Object.assign(route, projectRoute(previous.originalCwd ?? previous.cwd, project))
          source = await this.reader.resolve(route, signal, result)
          if (route.originalCwd && !old?.target && !(await stat(route.cwd).catch(() => null))?.isDirectory()) throw new Error('Codex 当前项目目录不可用')
        } catch (error) {
          signal.throwIfAborted()
          if (primary) unavailable(historyIssue(error))
          else if (result.errors.length < 10) result.errors.push((error as Error).message)
          continue
        }
        if (old && source.file !== candidate.file && (candidate.agent !== 'codex' || !source.bases)) {
          result.errors.push('检测到同一原生 ID 的不同文件，保留原映射，未自动合并')
          continue
        }
        // A canonical Codex head can appear again in another discovery page.
        // Keep its durable cursor until the sync transaction validates the transition.
        seen.add(candidate.key)
        if (stored?.target && !old) {
          if (this.syncJob?.state === 'running' && this.syncJob.key === stored.key) throw new Error('历史导入正在运行，请稍后刷新')
          const prior = JSON.parse(stored.source) as Transcript
          this.native?.assertHistoryWritable?.()
          await this.registry.forgetDeletedHistoryTarget?.(stored.target, prior.agent, prior.providerSessionId)
          // Only retire the cursor and hashes after resolving a valid replacement.
          // Discovery and replacement share the same SQLite transaction.
          db.prepare('INSERT OR REPLACE INTO generations(source,nonce) VALUES(?,?)').run(stored.key, randomUUID())
          db.prepare('DELETE FROM messages WHERE source=?').run(stored.key)
          db.prepare('DELETE FROM sources WHERE key=? AND target=?').run(stored.key, stored.target)
          sourceCount--
        }
        if (!old && ++sourceCount > 10000) throw new Error('历史索引达到 10000 个会话上限')
        if (!old) db.prepare('INSERT INTO sources(key,source) VALUES(?,?)').run(source.key, JSON.stringify(source))
        else if (!old.target && (route.cwd !== previous.cwd || route.projectName !== previous.projectName || JSON.stringify(route.workspaceRoots) !== JSON.stringify(previous.workspaceRoots))) {
          db.prepare('UPDATE sources SET source=? WHERE key=? AND target IS NULL').run(JSON.stringify(route), candidate.key)
        }
        const { file: _file, root: _root, bases: _bases, legacyOffsetsAt: _legacyOffsetsAt, ...row } = source
        const complete = old?.complete && sameHistoryLayout(JSON.parse(old.source) as Transcript, source)
        rows.push({ ...row, ...(candidate.agentCreated ? {agentCreated:true} : {}), ...(candidate.subagent ? {subagent:true} : {}), ...(preview ? {preview} : {}),
          ...(candidate.title !== candidate.providerSessionId ? {title:candidate.title} : {}),
          ...(primary ? {modifiedAt:candidate.modifiedAt} : {}), ...(old?.target ? { targetSessionId: old.target, complete: !!complete } : {}) })
      }
      return { sessions: rows, next: result.next, errors: result.errors }
    })
  }
  /** User-triggered, unlike discovery and normal read-only history import. */
  async compactNew(key: string, target: string, abort?: AbortSignal) {
    const signal = AbortSignal.any([this.lifetime.signal, AbortSignal.timeout(120000), ...(abort ? [abort] : [])])
    const saved = this.saved(key)
    if (!this.native || saved.target !== target || !saved.complete || saved.dirty || this.liveTargets.has(target))
      throw new Error('请先同步已绑定的空闲会话')
    this.native.assertHistoryWritable?.()
    const config = this.registry.getSession(target)
    const prior = JSON.parse(saved.source) as Transcript
    if (config.adapterId !== 'codex' || prior.agent !== 'codex' || !config.providerSessionId ||
        prior.providerSessionId !== config.providerSessionId || prior.archived || prior.originalCwd || prior.subagent)
      throw new Error('请选择已导入且未移动的 Codex 主会话')

    // Hold the source writer lease, but no ledger transaction, across the model call.
    const lease = this.acquireLease(key)
    try {
      const source = await this.reader.resolve(prior, signal)
      await checkWriter(source)
      const snapshot = await this.reader.snapshot(source)
      if (!sameHistoryLayout(prior, source) || saved.identity !== snapshot.identity ||
          saved.offset !== snapshot.size || saved.prefixLength !== saved.offset ||
          saved.prefix !== await this.reader.prefix(snapshot, saved.offset, signal) ||
          (await this.reader.snapshot(source)).stamp !== snapshot.stamp || await this.deleted(target, true))
        throw new Error('原会话有变化，请先增量同步后再压缩')
      const block = await compactBlock(source.file, async () => {
        const result = await this.registry.compact(target, source.cwd, signal)
        await this.registry.releaseHistorySession(target)
        return result
      }, signal)
      if (this.registry.getSession(target).providerSessionId !== source.providerSessionId)
        throw new Error('原会话绑定已变化，请刷新')
      const child = await createHandoff(source, block, config.modelId, signal)
      try {
        // Inspect the exact new rollout. A paginated discovery can miss a thread without a first turn.
        const row = await this.reader.inspect('codex', child.path)
        if (!row || row.providerSessionId !== child.id || await realpath(row.cwd) !== await realpath(source.cwd) || row.key === key)
          throw new Error('新会话目录或标识不匹配')
        await this.exclusive(row.key, async () => {
          this.database().prepare('INSERT OR IGNORE INTO sources(key,source) VALUES(?,?)')
            .run(row.key, JSON.stringify({ ...row, title: child.title }))
        })
        const result = await this.sync(row.key, undefined, signal)
        const bound = this.registry.getSession(result.sessionId)
        if (result.sessionId === target || bound.providerSessionId !== child.id)
          throw new Error('新会话绑定失败')
        this.registry.setSession(result.sessionId, {
          ...bound,
          ...(config.modelId ? { modelId: config.modelId } : {}),
          ...(config.effortId ? { effortId: config.effortId } : {}),
        }, { rememberPreference: false, inheritSelection: false, historyImport: true })
        await this.registry.flushSessionBindings()
        return result
      } catch (error) {
        throw new Error('Codex 已创建 ' + child.id + '，请先核对历史列表，避免重复创建', { cause: error })
      }
    } finally { lease.close() }
  }

  async search(query:string, signal?:AbortSignal) {
    if (!query.trim() || query.length > 512 || !this.native?.searchHistory) return []
    const ids = new Set(this.database().prepare('SELECT DISTINCT target FROM sources WHERE target IS NOT NULL LIMIT 10000').all().map(r=>String(r.target)))
    if (!ids.size) return []
    const hits = await this.native.searchHistory(query.trim(), [...ids], signal)
    return [...new Set(hits.filter(id=>ids.has(id)))]
  }

  async sync(key: string, requestedTarget: string | undefined, signal?: AbortSignal, cursor: HistoryHashCursor = {}, confirmedRoots?: unknown): Promise<HistoryImportResult> {
    signal = signal ? AbortSignal.any([signal,this.lifetime.signal]) : this.lifetime.signal
    if (this.liveTargets.has(this.saved(key).target ?? '')) throw new Error('导入会话正在续接或保存，请稍后同步')
    return withHistoryFiles(() => this.exclusive(key, async () => {
      signal?.throwIfAborted()
      this.native?.assertHistoryWritable?.()
      const saved = this.saved(key)
      if (saved.target && await this.deleted(saved.target, true)) throw new Error('目标 DSH 会话已删除，请刷新外部历史列表后重新导入')
      if (saved.dirty && !saved.target) throw new Error('上次原生续接中断，历史游标需要人工核对')
      const previous = JSON.parse(saved.source) as Transcript
      const source = await this.reader.resolve(previous, signal, cursor)
      if (!saved.target && source.agent === 'codex') {
        const current = codexProjects(source.root, [source.providerSessionId]).get(source.providerSessionId)
        const route = projectRoute(source.originalCwd ?? source.cwd, current)
        if (JSON.stringify(confirmedRoots) !== JSON.stringify(route.workspaceRoots) ||
          JSON.stringify(source.workspaceRoots) !== JSON.stringify(route.workspaceRoots) || route.cwd !== source.cwd) throw new Error('Codex 项目目录已改变，请刷新列表后确认导入路径')
      }
      const snapshot = await this.reader.snapshot(source)
      const offset = saved.dirty ? saved.offset : await this.syncOffset(saved, previous, source, snapshot, signal, cursor)
      const automatic = requestedTarget === undefined
      const target = requestedTarget ?? saved.target ?? historyTargetId(this.database(), key, source)
      if (automatic) {
        if (!this.native?.attachHistoryWorkspace) throw new Error('DSH 缺少自动创建历史工作区的能力')
        if (!isAbsolute(source.cwd)) throw new Error('原生历史缺少有效的绝对工作目录，无法自动导入')
        try { if (!(await stat(await realpath(source.cwd))).isDirectory()) throw new Error('not directory') } catch { throw new Error(source.originalCwd ? 'Codex 项目目录不存在或不可访问，请刷新列表并核对路径' : '原始工作目录不存在或不可访问，请恢复该目录后重试；未使用当前工作区替代') }
        if (!saved.target) {
          const other = this.registry.providerHistoryOwner(source.agent, source.providerSessionId, target)
          if (other) throw new Error(`原生会话已绑定 ${other}，拒绝重复创建`)
          await this.reader.page(source,0,signal)
        }
      }
      if (saved.target && saved.target !== target) throw new Error(`该历史已导入 DSH 会话 ${saved.target}，请打开原会话刷新`)
      return this.registry.withHistoryImport(target, async () => {
        if (automatic && !saved.target) await this.native?.ensureHistoryWorkspace?.(source.cwd,source.workspaceRoots)
        if (!this.native || await this.native.ensure(target, source.cwd, !saved.target) !== target) throw new Error('无法加载 DSH 目标会话')
        if (!this.native.maintainHistory) throw new Error('DSH 缺少历史维护能力')
        return this.native.maintainHistory(target, async () => {
        const activeSession = this.native!.get(target)
        if (!activeSession) throw new Error('DSH 未加载目标会话，已停止导入。请刷新历史列表后重试')
        const format = this.native!.formatVersion?.(target)
        if (format !== 4) throw new Error(`历史导入仅支持 DSH v4 会话格式，当前为 ${format ?? '未知'}`)
        const session = historySession(activeSession), state = inspectHistorySession(session)
        const header = (this.native!.get(target) as {header?:{cwd?:string}})?.header
        if (header?.cwd && await realpath(header.cwd) !== await realpath(source.cwd)) throw new Error(`DSH 会话目录与导入目录不一致，已停止写入。会话目录为 ${header.cwd}，导入目录为 ${source.cwd}`)
        if (saved.target && !state.imported.size && this.database().prepare('SELECT 1 FROM messages WHERE source=? LIMIT 1').get(key)) {
          throw new Error('DSH 会话缺少已导入的历史，拒绝从旧游标继续')
        }
        const bound = this.registry.getSession(target)
        const owned = state.imported.size > 0 && bound.providerSessionId === source.providerSessionId && bound.adapterId === source.agent
        if (!saved.target && state.hasContent && !owned) throw new Error('请在空白 DSH 会话导入，避免混入其他上下文')
        if (saved.target && (bound.adapterId !== source.agent || bound.providerSessionId !== source.providerSessionId)) throw new Error('DSH 会话已切换原生绑定，拒绝同步旧来源')
        const other = this.registry.providerHistoryOwner(source.agent, source.providerSessionId, target)
        if (other) throw new Error(`原生会话已绑定 ${other}，拒绝重复导入`)
        const db = this.database()
        const unchanged = saved.dirty && saved.complete && saved.prefixLength === saved.offset
          && sameHistoryLayout(previous, source) && snapshot.identity === saved.identity && snapshot.size === saved.offset
          && await this.reader.prefix(snapshot, saved.offset, signal, cursor) === saved.prefix
        const oldMessages = saved.dirty && !unchanged
          ? new Map(db.prepare('SELECT id,hash FROM messages WHERE source=?').all(key)
            .map(row => [String(row.id), String(row.hash)]))
          : undefined
        const recovery = oldMessages === undefined ? undefined
          : await planInterruptedCodexSync(this.reader, previous, source, snapshot, saved, session, oldMessages, state.imported, signal, cursor)
        const page = recovery?.page ?? await this.reader.page(source, offset, signal, snapshot)
        const lookup = db.prepare('SELECT hash FROM messages WHERE source=? AND id=?')
        const insert = db.prepare('INSERT OR IGNORE INTO messages VALUES(?,?,?)')
        const unique = [], pageHashes = new Map<string, string>()
        for (const message of page.messages) {
          const hash = digest(JSON.stringify(message))
          const old = pageHashes.get(message.id) ?? lookup.get(key, message.id)?.hash
          if (old && old !== hash) throw new Error('原生消息内容发生改写；未覆盖已有历史')
          if (!old) unique.push(message)
          pageHashes.set(message.id, hash)
        }
        let displayBytes = 0
        for (const message of state.imported.values()) displayBytes += Buffer.byteLength(message.text)
        for (const message of unique) if (!state.imported.has(historyMessageId(key,message.id))) displayBytes += Buffer.byteLength(message.text)
        const displayMiB = source.agent === 'codex' && source.bases?.length ? 48 : 32
        if (displayBytes > displayMiB * 1024 * 1024) throw new Error(`历史展示文本达到 ${displayMiB} MiB 上限，已保留已导入部分；原始日志未修改`)
        const hash = await this.reader.prefix(snapshot, page.offset, signal, cursor)
        const assertStable = async () => {
          signal.throwIfAborted()
          const stable = await this.reader.snapshot(source)
          if (stable.stamp !== page.stamp || stable.identity !== page.identity) throw new Error('原生历史仍在写入，请停止其他客户端后重试')
        }
        await assertStable()
        // Persist binding before publishing historical events. A retry recovers via stable message IDs.
        if (bound.adapterId !== source.agent || bound.providerSessionId !== source.providerSessionId || bound.rawStoreRef !== source.file) {
          const sameBinding = bound.adapterId === source.agent && bound.providerSessionId === source.providerSessionId
          this.registry.setSession(target, {
            ...(sameBinding ? bound : {}),
            adapterId: source.agent,
            providerSessionId: source.providerSessionId,
            rawStoreRef: source.file,
          }, { rememberPreference: false, inheritSelection: false, historyImport: true })
        }
        await this.registry.flushSessionBindings()
        const imported = appendHistoryPage(session, key, source.agent, unique.filter(message => message.id !== recovery?.skipId))
        let resolvedTitle = source.title === source.providerSessionId ? '' : historyTitle(source.title)
        if (!resolvedTitle) {
          for (const messages of [state.imported.values(), page.messages]) {
            for (const message of messages) {
              if (message.role === 'user') resolvedTitle = historyTitle(message.text)
              if (resolvedTitle) break
            }
            if (resolvedTitle) break
          }
        }
        if (resolvedTitle && (!saved.target || this.native!.historyTitle?.(target) === source.providerSessionId)) this.native!.renameHistoryTitle?.(target,resolvedTitle)
        if (resolvedTitle && source.title === source.providerSessionId) source.title = resolvedTitle
        await this.native!.flush(target)
        if (automatic) await this.native!.attachHistoryWorkspace!(target,source.cwd,source.workspaceRoots)
        // Host flush/attachment can yield to external writers. Stable message
        // IDs make retries idempotent even if the host already persisted a page.
        await assertStable()
        for (const message of unique) insert.run(key, message.id, pageHashes.get(message.id)!)
        const complete = page.offset === page.size && !page.partial
        const importedBytes = recovery?.live ? saved.bytes : saved.bytes + page.offset - offset
        db.prepare('UPDATE sources SET source=?,target=?,offset=?,identity=?,prefix=?,prefixLength=?,complete=?,bytes=?,dirty=0 WHERE key=?')
          .run(JSON.stringify(source), target, page.offset, page.identity, hash, page.offset, Number(complete), importedBytes, key)
        return {sessionId:target,imported,complete,offset:page.offset,sourceBytes:page.size}
        })
      })
    }))
  }
  private async syncOffset(saved: Saved, previous: Transcript, source: Transcript, snapshot: HistorySnapshot, signal: AbortSignal, cursor: HistoryHashCursor): Promise<number> {
    if (!saved.offset) return 0
    const sameLayout = sameHistoryLayout(previous, source)
    if (sameLayout && saved.identity !== snapshot.identity) {
      throw new Error('原生历史文件已替换；未自动重置导入游标')
    }
    if (snapshot.size >= saved.prefixLength && await this.reader.prefix(snapshot, saved.prefixLength, signal, cursor) === saved.prefix) {
      return saved.offset
    }
    // A legacy build could bind the superseded initial rollout when no head
    // lookup existed. Recover only a verified import-only cursor on that file.
    if (!sameLayout && source.bases?.length && !previous.bases?.length
      && !source.bases.some(part => part.file === previous.file)
      && saved.bytes === saved.offset) {
      const old = await this.reader.snapshot(previous)
      if (old.identity !== saved.identity || await this.reader.prefix(old, saved.prefixLength, signal) !== saved.prefix) {
        throw new Error('旧导入来源已改写，无法安全补齐 Codex 历史')
      }
      const ambiguous = this.database().prepare("SELECT 1 FROM messages WHERE source=? AND id GLOB 'byte-*' LIMIT 1").get(saved.key)
      if (ambiguous) throw new Error('旧导入包含没有原生 ID 的记录，需核对后才能重绑定')
      return 0
    }
    throw new Error('原生历史前缀已改变；请人工核对')
  }

  /** The UI observes this job; closing its panel does not cancel committed work. */
  startSync(key: string, afterPage: (result: HistoryImportResult) => Promise<void> = async()=>{}, confirmedRoots?:unknown) {
    this.saved(key)
    if(this.syncJob?.state==='running') {
      if(this.syncJob.key!==key)throw new Error('另一历史同步任务正在运行，请等待或暂停')
      return this.jobStatus()!
    }
    this.pauseSync=false
    const job: HistorySyncJob={id:randomUUID(),key,state:'running',imported:0}
    const cursor: HistoryHashCursor = {}
    this.syncJob=job
    void (async()=>{
      try {
        const final=await withHistoryFiles(() => runHistoryImport({signal:this.lifetime.signal,paused:()=>this.pauseSync,
          page:async()=>{const result=await this.sync(key,undefined,this.lifetime.signal,cursor,confirmedRoots);await afterPage(result);return result},
          progress:(result,imported)=>{job.result=result;job.imported=imported}}))
        job.state=final.state
      }catch(error){job.state='failed';job.error=error instanceof Error?error.message:String(error)}
    })()
    return this.jobStatus()!
  }
  jobStatus(): HistorySyncJob | null { return this.syncJob ? {...this.syncJob,...(this.syncJob.result?{result:{...this.syncJob.result}}:{})} : null }
  pauseJob(id: string) { if(this.syncJob?.id===id&&this.syncJob.state==='running')this.pauseSync=true;return this.jobStatus() }
  imported(cursor=0) {
    if(!Number.isSafeInteger(cursor)||cursor<0||cursor>10000)throw new Error('无效分页游标')
    const saved=this.database().prepare('SELECT * FROM sources WHERE target IS NOT NULL ORDER BY key LIMIT 101 OFFSET ?').all(cursor) as unknown as Saved[]
    const sessions=saved.slice(0,100).map(row=>{const {file:_file,root:_root,bases:_bases,legacyOffsetsAt:_legacyOffsetsAt,...source}=JSON.parse(row.source) as Transcript;return {...source,targetSessionId:row.target!,complete:!!row.complete}})
    return {sessions,next:saved.length>100?cursor+100:null,errors:[]}
  }
  status(target: string) { const row = this.database().prepare('SELECT key,offset,complete,dirty FROM sources WHERE target=?').get(target); return row ?? null }
  binding(target: string) {
    if (this.disposed || !this.db && !existsSync(join(this.root,'index.sqlite'))) return undefined
    const saved = this.database().prepare('SELECT source FROM sources WHERE target=?').get(target) as {source:string;target?:string;complete?:number} | undefined
    if (!saved) return undefined
    const source = JSON.parse(saved.source) as Transcript
    return {adapterId:source.agent,providerSessionId:source.providerSessionId,rawStoreRef:source.file}
  }
  private readonly preparing = new Set<string>()
  // Share the same full-prefix and stable snapshot check at both admission points.
  // Always recheck under the lease: another client may append after preflight.
  private async matchesCursor(saved: Saved, source: Transcript, view: HistorySnapshot, signal: AbortSignal) {
    return saved.complete === 1 && saved.dirty === 0 && saved.prefixLength === saved.offset
      && view.identity === saved.identity && view.size === saved.offset
      && await this.reader.prefix(view, saved.offset, signal) === saved.prefix
      && (await this.reader.snapshot(source)).stamp === view.stamp
  }
  async preparePrompt(target: string) {
    return withHistoryFiles(() => this.preflight(target))
  }
  private async preflight(target: string) {
    if (this.saving.has(target)) await this.saving.get(target)
    if (this.disposed || this.liveTargets.has(target) || (!this.db && !existsSync(join(this.root,'index.sqlite')))) return
    const saved = this.database().prepare('SELECT * FROM sources WHERE target=?').get(target) as unknown as Saved | undefined
    if (!saved) return
    const previous = JSON.parse(saved.source) as Transcript
    if (previous.agent !== 'codex' && previous.agent !== 'antigravity') return
    if (this.preparing.has(target) || (this.syncJob?.state === 'running' && this.syncJob.key === saved.key)) throw new Error('正在同步历史')
    this.preparing.add(target)
    try {
      const bound = this.registry.getSession(target)
      if (bound.adapterId !== previous.agent || bound.providerSessionId !== previous.providerSessionId) throw new Error('导入绑定已改变')
      await checkWriter(previous)
      const signal = this.lifetime.signal
      const source = await this.reader.resolve(previous, signal)
      const snapshot = await this.reader.snapshot(source)
      if (saved.dirty || !saved.complete || !sameHistoryLayout(previous, source)
        || snapshot.size !== saved.offset || snapshot.identity !== saved.identity) {
        const cursor: HistoryHashCursor = {}
        const result = await runHistoryImport({
          signal, paused: () => false, progress: () => {},
          page: async () => {
            await checkWriter(previous)
            if (this.saved(saved.key).target !== target) throw new Error('导入目标已改变')
            return this.sync(saved.key, target, signal, cursor)
          },
        })
        if (result.state !== 'complete') throw new Error('原生历史仍在写入')
      }
      const current = this.saved(saved.key)
      const after = JSON.parse(current.source) as Transcript
      const view = await this.reader.snapshot(after)
      if (current.target !== target || !await this.matchesCursor(current, after, view, signal)) throw new Error('原生历史有变化')
      await checkWriter(after)
      signal.throwIfAborted()
    } finally { this.preparing.delete(target) }
  }
  async beforeTurn(target: string) {
    if (!this.binding(target)) return
    if (this.saving.has(target)) await this.saving.get(target)
    return this.serial(() => withHistoryFiles(() => this.claimTurn(target)))
  }
  private async claimTurn(target: string) {
    if (this.disposed) return
    if (!this.db && !existsSync(join(this.root, 'index.sqlite'))) return
    const saved = this.database().prepare('SELECT * FROM sources WHERE target=?').get(target) as unknown as Saved | undefined
    if (!saved) return
    if (this.liveTargets.has(target)) throw new Error('该导入会话正在续接或保存')
    this.liveLeases.set(target, this.acquireLease(saved.key))
    this.liveTargets.add(target)
    try {
      const bound = this.registry.getSession(target), expected = JSON.parse(saved.source) as Transcript
      if (bound.adapterId !== expected.agent || bound.providerSessionId !== expected.providerSessionId) throw new Error('导入会话绑定已改变，拒绝续接')
      if (!saved.complete || saved.dirty) throw new Error('请先完成历史导入/同步，再继续原生会话')
      await checkWriter(expected)
      const source = await this.reader.resolve(expected)
      const snapshot = await this.reader.snapshot(source)
      if (!sameHistoryLayout(expected, source) || !await this.matchesCursor(saved, source, snapshot, this.lifetime.signal)) throw new Error('原生历史有变化，请先手动同步，再发送消息')
      await checkWriter(source)
      const claimed = this.database().prepare('UPDATE sources SET dirty=1 WHERE key=? AND target=? AND complete=1 AND dirty=0 AND offset=? AND prefix=? AND identity=?').run(saved.key,target,saved.offset,saved.prefix,saved.identity)
      if (claimed.changes !== 1) throw new Error('原生会话已被其他进程修改，请重新同步')
    } catch (error) { this.releaseTurn(target); throw error }
  }
  driverFinished(target: string, succeeded: boolean) {
    if (this.liveTargets.has(target) && succeeded) this.finishedTargets.add(target)
  }
  async afterTurn(target: string) {
    // Only a turn admitted by this process may advance the live cursor. Failed
    // beforeTurn calls and imported historical turn/end events must never do so.
    if (this.disposed || !this.liveTargets.has(target)) return
    const pending = this.saving.get(target)
    if (pending) return pending
    const saving = withHistoryFiles(() => this.finishTurn(target)).finally(() => this.saving.delete(target))
    this.saving.set(target, saving)
    return saving
  }
  private async finishTurn(target: string) {
    try {
      if (!this.db && !existsSync(join(this.root, 'index.sqlite'))) return
      const saved = this.database().prepare('SELECT * FROM sources WHERE target=? AND dirty=1').get(target) as unknown as Saved | undefined
      if (!saved) return
      const succeeded = this.finishedTargets.delete(target)
      // DSH can emit turn/end before cancellation releases the driver and
      // before Codex flushes turn_aborted. Keep only the per-source lease while waiting.
      const session = this.native?.get(target) as {seq?:number;eventAt?(n:number):any} | undefined
      const last = session?.eventAt?.((session.seq ?? 0)-1)
      const stopped = !succeeded && last?.type === 'turn/end' && last.data?.reason?.kind === 'aborted'
        && last.data.reason.reason?.kind === 'user' && JSON.parse(saved.source).agent === 'codex'
      const persist = () => this.exclusive(saved.key, async () => {
        await this.native?.flush(target)
        await this.registry.releaseHistorySession(target)
        const previous = JSON.parse(saved.source) as Transcript
        const source = await this.reader.resolve(previous)
        const snapshot = await this.reader.snapshot(source)
        const cursor: HistoryHashCursor = {}
        if (await this.reader.prefix(snapshot, saved.prefixLength, this.lifetime.signal, cursor) !== saved.prefix) {
          throw new Error('原生历史前缀已改变，保留恢复标记')
        }
        if (sameHistoryLayout(previous, source) && snapshot.identity !== saved.identity) {
          throw new Error('原生日志已替换，保留恢复标记')
        }
        if (!succeeded) {
          if (!sameHistoryLayout(previous, source)) return
          if (snapshot.size !== saved.offset && !await onlyThreadSettings(source, snapshot, saved.offset, this.lifetime.signal)
            && (source.agent !== 'codex' ||
            !await verifiedQuotaTurn(source, snapshot, saved.offset, historySession(this.native?.get(target)), this.lifetime.signal))) return
        }
        // A failed startup that left the complete transcript untouched is safe
        // to retry. A changed file after failure still needs reconciliation.
        if (snapshot.size - saved.offset > 32 * 1024 * 1024) throw new Error('原生回合日志过大，保留恢复标记')
        let offset = saved.offset
        while (offset < snapshot.size) {
          const page = await this.reader.page(source, offset, undefined, snapshot)
          if (page.offset <= offset) throw new Error('原生回合结束后日志尚未完整；保留恢复标记')
          offset = page.offset
        }
        const hash = await this.reader.prefix(snapshot, offset, this.lifetime.signal, cursor)
        if ((await this.reader.snapshot(source)).stamp !== snapshot.stamp) throw new Error('续聊期间日志仍在写入')
        const updated = this.database().prepare('UPDATE sources SET source=?,offset=?,identity=?,prefix=?,prefixLength=?,complete=1,dirty=0 WHERE key=? AND target=? AND dirty=1 AND offset=? AND identity=? AND prefix=?')
          .run(JSON.stringify(source), offset, snapshot.identity, hash, offset, saved.key, target, saved.offset, saved.identity, saved.prefix)
        if (updated.changes !== 1) throw new Error('保存期间历史绑定或进度已改变')
        return true
      }, true)
      if (!stopped) { await persist(); return }
      for (const delay of [100, 350, 1000]) {
        await new Promise(resolve => setTimeout(resolve, delay))
        if (this.disposed) return
        try { if (await persist()) return }
        catch (error) { if (delay === 1000) throw error }
      }
    } finally { this.releaseTurn(target) }
  }
}
