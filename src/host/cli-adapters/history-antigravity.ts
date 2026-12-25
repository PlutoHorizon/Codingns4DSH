import { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'
import { realpath, stat } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { readAntigravitySessionDb } from './antigravity-session-db.js'
import type { HistoryMessage } from '../../shared/contracts/history-import.js'

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i
export function agyLog(root: string, id: string) {
  if (!uuid.test(id)) throw Error('agy 会话 ID 无效')
  return join(root, 'brain', id, '.system_generated', 'logs', 'transcript_full.jsonl')
}

async function catalog<T>(root: string, query: (db: DatabaseSync) => T) {
  const index = join(root, 'conversation_summaries.db')
  if (await realpath(index) !== index) throw Error('agy 会话索引路径异常')
  const db = new DatabaseSync(index, {readOnly: true})
  try { return query(db) } finally { db.close() }
}

export function agyIds(root: string, skip: number, primary: boolean) {
  return catalog(root, db => db.prepare(`SELECT conversation_id FROM conversation_summaries
    WHERE step_count > 0 AND (?=0 OR (parent_conversation_id='' AND nesting_depth=0))
    ORDER BY last_modified_time DESC, conversation_id LIMIT 41 OFFSET ?`)
    .all(Number(primary),skip).map(row => String(row.conversation_id)))
}

export async function agyMetadata(root: string, id: string, file: string) {
  if (agyLog(root,id) !== file || await realpath(file) !== file) throw Error('agy 日志路径不匹配')
  const row = await catalog(root, db => db.prepare(`SELECT title, workspace_uris, status, not_fully_idle,
    nesting_depth, parent_conversation_id FROM conversation_summaries WHERE conversation_id=?`).get(id))
  if (!row) throw Error('agy 原生会话不存在')
  if (row.not_fully_idle || (row.status && row.status !== 'CASCADE_RUN_STATUS_IDLE')) throw Error('agy 会话尚未空闲')
  const uris = JSON.parse(String(row.workspace_uris))
  if (!Array.isArray(uris) || uris.length !== 1 || typeof uris[0] !== 'string' || !uris[0].startsWith('file:///'))
    throw Error('agy 导入仅支持单个本地工作目录')
  const cwd = fileURLToPath(uris[0])
  if (!(await stat(cwd)).isDirectory()) throw Error('agy 工作目录不可用')
  const dir = join(root,'conversations'), dbFile = join(dir,id+'.db')
  if (await realpath(dbFile) !== dbFile || !readAntigravitySessionDb(id, dir, db =>
    db.prepare('SELECT 1 FROM trajectory_meta WHERE cascade_id=? LIMIT 1').get(id)))
    throw Error('agy 原生会话库与日志不匹配')
  return {cwd, title:String(row.title), subagent:Boolean(row.parent_conversation_id || row.nesting_depth)}
}

// Step indices can restart inside a single transcript. Use the verified append offset.
export function agyMessage(record: Record<string, unknown>, byte: number): HistoryMessage[] {
  if (record.status !== 'DONE' || typeof record.content !== 'string') return []
  const user = record.type === 'USER_INPUT' && record.source === 'USER_EXPLICIT'
  if (!user && !(record.type === 'PLANNER_RESPONSE' && record.source === 'MODEL')) return []
  let text = record.content.trim()
  if (user) {
    const match = /^<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/.exec(text)
    if (!match) return []
    text = match[1]!.trim()
  }
  if (!text) return []
  return [{id:'agy-'+byte,role:user?'user':'assistant',text,
    timestamp:typeof record.created_at === 'string' ? record.created_at : ''}]
}
