import { existsSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

export interface HistoryProject { path: string; name: string }

/** Resolve only explicit local membership. A project name or a similar path is not an identity. */
export function codexProjects(home: string, ids: string[]): Map<string, HistoryProject> {
  const result = new Map<string, HistoryProject>()
  const index = join(home, 'state_5.sqlite')
  if (!ids.length || !existsSync(index)) return result
  const db = new DatabaseSync(index, { readOnly: true })
  try {
    const tables = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(r => r.name))
    if (!tables.has('project_roots') || !tables.has('projects') || !tables.has('threads')) return result
    const hasProject = db.prepare('PRAGMA table_info(threads)').all().some(r => r.name === 'project_id')
    const direct = hasProject ? db.prepare('SELECT project_id FROM threads WHERE id=?') : undefined
    const roots = db.prepare('SELECT p.name, r.path FROM projects p JOIN project_roots r ON p.id=r.project_id WHERE p.id=? LIMIT 2')
    const settings = join(home, '.codex-global-state.sqlite')
    const legacy = new Map<string, string>()
    // Codex Desktop migrated project IDs but may still store membership under the old ID.
    if (existsSync(settings)) {
      const state = new DatabaseSync(settings, { readOnly:true })
      try {
        const entries = state.prepare("SELECT key,value FROM settings WHERE scope='global' AND key IN ('thread-project-assignments','thread-project-membership-host-ids','app-server-project-id-by-legacy-project-id-by-host') AND length(value)<=4194304").all()
        const values = new Map(entries.map(row => [row.key, JSON.parse(String(row.value))]))
        const assignments = values.get('thread-project-assignments')
        const hosts = values.get('thread-project-membership-host-ids')
        const projects = values.get('app-server-project-id-by-legacy-project-id-by-host')?.['local:' + home]
        for (const id of ids) {
          const assignment = assignments?.[id]
          if (hosts?.[id] !== 'local' || assignment?.projectKind !== 'local') continue
          const project = projects?.[assignment.projectId]
          if (typeof project === 'string') legacy.set(id, project)
        }
      } finally { state.close() }
    }
    for (const id of ids) {
      const project = direct?.get(id)?.project_id || legacy.get(id)
      if (typeof project !== 'string') continue
      const paths = roots.all(project)
      const root = paths[0]
      // Never choose an arbitrary folder from a multi-root project.
      if (paths.length === 1 && root && typeof root.path === 'string' && isAbsolute(root.path)) {
        result.set(id, {path:root.path, name:typeof root.name === 'string' ? root.name.trim() : ''})
      }
    }
    return result
  } finally { db.close() }
}
