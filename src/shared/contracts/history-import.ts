/** Read-only native transcript import; no executable tool payload crosses this API. */
export type HistoryAgent = 'claude-code' | 'codex' | 'antigravity'
export interface HistoryCandidate {
  key: string
  agent: HistoryAgent
  providerSessionId: string
  cwd: string
  originalCwd?: string
  projectName?: string
  workspaceRoots?: string[]
  title: string
  modifiedAt: number
  unavailable?: string
  preview?: string
  archived?: boolean
  subagent?: boolean
  agentCreated?: boolean
  targetSessionId?: string
  complete?: boolean
}
export interface HistoryMessage {
  id: string
  role: 'user' | 'assistant'
  text: string
  timestamp: string
}
export interface HistoryImportResult {
  sessionId: string
  imported: number
  complete: boolean
  offset: number
  sourceBytes: number
}

export interface HistorySyncJob {
  id: string
  key: string
  state: 'running' | 'complete' | 'paused' | 'waiting' | 'failed'
  imported: number
  result?: HistoryImportResult
  error?: string
}
