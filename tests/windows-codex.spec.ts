import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, toNamespacedPath } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { detectCodexBinary } from '../data/build/dist/host/cli-adapters/codex-binary.js'
import { CodexAppServerDriver } from '../data/build/dist/host/cli-adapters/codex-driver.js'
import { NativeHistoryReader } from '../data/build/dist/host/cli-adapters/native-history-reader.js'

test('Windows Codex catalog accepts verbatim drive paths only in native session directories', {
  skip: process.platform !== 'win32',
}, async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'codex-win-')))
  t.after(() => rm(root, { recursive: true, force: true }))
  const reader = new NativeHistoryReader({ codex: root, 'claude-code': root })
  const db = new DatabaseSync(join(root, 'state_5.sqlite'))
  try {
    db.exec('CREATE TABLE threads(id TEXT, rollout_path TEXT, source TEXT, updated_at INTEGER, archived INTEGER, title TEXT)')
    for (const [i, dir] of ['sessions', 'archived_sessions', 'outside'].entries()) {
      const id = '01234567-1234-1234-1234-12345678900' + i
      await mkdir(join(root, dir))
      const file = join(root, dir, 'rollout-2026-01-01T00-00-00-' + id + '.jsonl')
      await writeFile(file, JSON.stringify({ type: 'session_meta', payload: { id, cwd: root } }) + '\n')
      db.prepare("INSERT INTO threads VALUES (?, ?, 'cli', ?, 0, 'test')").run(id, toNamespacedPath(file), 3 - i)
    }
  } finally {
    db.close()
  }
  const { candidates } = await reader.discover('codex', 0, undefined, true)
  assert.equal(candidates.length, 3)
  assert.deepEqual(candidates.map(row => !!row.unavailable), [false, false, true])
  assert.equal(candidates[0]?.file, await realpath(candidates[0]!.file))
})

test('Codex chat and legacy history probes respect an explicit missing CLI override', async t => {
  const key = 'CODINGNS_AGENT_CODEX_PATH'
  const previous = process.env[key]
  const root = await mkdtemp(join(tmpdir(), 'codex-override-'))
  t.after(async () => {
    if (previous === undefined) delete process.env[key]
    else process.env[key] = previous
    await rm(root, { recursive: true, force: true })
  })
  process.env[key] = join(root, 'missing.exe')
  assert.equal((await new CodexAppServerDriver().detect()).installed, false)
  assert.equal((await detectCodexBinary()).command, null)
})
