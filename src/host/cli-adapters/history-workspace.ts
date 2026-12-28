import { realpath, stat } from 'node:fs/promises'
import { basename, isAbsolute } from 'node:path'
import { randomUUID } from 'node:crypto'

interface Workspace {
  title: string
  defaultEnvironmentId: string
  sessionIds: readonly string[]
  setTitle(title: string): Promise<void>
  attachSession(id: string): Promise<void>
}
type Resource = {kind:'dir', path:string}
export interface HistoryRegistry {
  create(path: string, title?: string): Promise<Workspace>
  findByMainDirectory?(path: string): Promise<Workspace[]>
  environments?: {
    require(id: string): {resources: readonly Resource[]}
    setResources(id: string, resources: Resource[]): Promise<unknown>
  }
}

// Only initialize resources on a workspace minted by this request. DSH create()
// can return a concurrent caller's existing workspace even after an empty lookup.
export async function historyWorkspace(registry: HistoryRegistry | undefined, cwd: string, roots?: string[], create = false) {
  if (!registry?.create) throw new Error('DSH 工作区服务尚未就绪')
  if (!roots) return registry.create(cwd)
  const env = registry.environments
  if (!env || !registry.findByMainDirectory) throw new Error('当前宿主不支持多目录工作区')
  if (roots.length < 2 || roots.length > 32 || roots[0] !== cwd) throw new Error('多目录工作区主目录无效')
  for (const path of roots) {
    if (!isAbsolute(path) || await realpath(path) !== path || !(await stat(path)).isDirectory())
      throw new Error('请确认工作区目录存在并使用真实路径 ' + path)
  }
  const wanted = new Set(roots)
  if (wanted.size !== roots.length) throw new Error('工作区目录重复')
  const matches = (w:Workspace) => {
    const resources = env.require(w.defaultEnvironmentId).resources
    return resources[0]?.path === cwd && resources.length === wanted.size &&
      new Set(resources.map(r=>r.path)).size === wanted.size &&
      resources.every(r=>r.kind === 'dir' && wanted.has(r.path))
  }
  const found = await registry.findByMainDirectory(cwd)
  const match = found.find(matches)
  if (match) return match
  if (!found.length && create) {
    const marker = 'Import ' + randomUUID()
    const workspace = await registry.create(cwd, marker)
    if (workspace.title === marker && workspace.sessionIds.length === 0) {
      try {
        await env.setResources(workspace.defaultEnvironmentId, roots.map(path=>({kind:'dir',path})))
      } finally {
        if (workspace.title === marker) await workspace.setTitle(basename(cwd) || cwd)
      }
    }
    if (matches(workspace)) return workspace
  }
  throw new Error('DSH 工作区目录与 Codex 不一致，请先核对工作区目录。未更改已有工作区')
}
