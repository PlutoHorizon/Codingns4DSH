import { existsSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

export interface HistoryProject { paths: string[]; name: string; ordered: boolean }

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
    const ordered = db.prepare('PRAGMA table_info(project_roots)').all().some(r => r.name === 'position')
    const roots = db.prepare(`SELECT p.name, r.path FROM projects p JOIN project_roots r ON p.id=r.project_id WHERE p.id=? ORDER BY ${ordered ? 'r.position,' : ''}r.path LIMIT 33`)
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
      if (root) result.set(id, {paths:paths.map(r=>typeof r.path === 'string' ? r.path : ''), ordered, name:typeof root.name === 'string' ? root.name.trim() : ''})
    }
    return result
  } finally { db.close() }
}

export function projectRoute(original: string, project?: HistoryProject) {
  const paths = project?.paths ?? [original]
  const cwd = paths.includes(original) ? original : paths[0]!
  if (project && (paths.length > 32 || paths.some(p=>!isAbsolute(p)) || new Set(paths).size !== paths.length ||
    (paths.length > 1 && cwd !== original && !project.ordered))) throw new Error('Codex 项目目录无效或无法确定主目录，请核对后刷新列表')
  return {cwd, workspaceRoots:paths.length > 1 ? [cwd,...paths.filter(p=>p !== cwd)] : undefined,
    originalCwd:cwd === original ? undefined : original, projectName:project?.name || undefined}
}
